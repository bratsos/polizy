---
title: Writing a Custom Adapter
sidebar_position: 3
---

# Writing a Custom Adapter

If you want to store polizy's relationship tuples in a store other than memory or a SQL database via Prisma—such as Redis, DynamoDB, MongoDB, or an external API—you can build a custom adapter. 

A custom adapter is simply an object or class that implements the `StorageAdapter` interface.

---

## The Adapter Interface

A storage adapter must implement five core methods and can optionally implement a sixth for snapshot consistency. 

Here is a skeleton implementation:

```ts
import type { 
  StorageAdapter, 
  InputTuple, 
  StoredTuple, 
  Subject, 
  AnyObject, 
  Relation, 
  ReadOnlyStorage 
} from "polizy";

export class MyCustomStorageAdapter implements StorageAdapter {
  /**
   * Writes tuples to storage, idempotently.
   * If a tuple with the same (subject, relation, object) already exists,
   * its condition should be updated rather than creating a duplicate.
   */
  async write(tuples: InputTuple[]): Promise<StoredTuple[]> {
    // 1. Write the input tuples to your store
    // 2. Ensure idempotency based on (subject, relation, object)
    // 3. Return the stored tuples with their unique string IDs in the same order as input
  }

  /**
   * Deletes tuples matching the specified filter criteria.
   * Multiple filter criteria must be combined with logical AND.
   */
  async delete(filter: {
    who?: Subject | AnyObject;
    was?: Relation;
    onWhat?: AnyObject;
  }): Promise<number> {
    // Delete matching tuples and return the count of deleted items.
    // See the delete matching contract below for logic specifics.
  }

  /**
   * Finds stored tuples matching the exact filter.
   */
  async findTuples(
    filter: Partial<InputTuple>,
    options?: { limit?: number; offset?: number }
  ): Promise<StoredTuple[]> {
    // Query tuples matching the provided filter keys (subject, relation, object, condition).
    // Implement pagination with limit and offset if provided.
  }

  /**
   * Finds all subjects that have a specific relation to a given object.
   * Useful for finding e.g., "all members of the group 'admin'".
   */
  async findSubjects(
    object: AnyObject,
    relation: Relation,
    options?: { subjectType?: string }
  ): Promise<Subject[]> {
    // Return a list of unique subjects matching the relation and object.
  }

  /**
   * Finds all objects a subject has a specific relation to.
   * Useful for finding e.g., "all groups a user belongs to".
   */
  async findObjects(
    subject: Subject,
    relation: Relation,
    options?: { objectType?: string }
  ): Promise<AnyObject[]> {
    // Return a list of unique objects matching the relation and subject.
  }

  /**
   * Optional: Run queries inside a consistent, point-in-time snapshot.
   * If omitted, strong-consistency checks fall back to live reads.
   */
  async withSnapshot?<T>(
    fn: (reader: ReadOnlyStorage) => Promise<T>
  ): Promise<T> {
    // Wrap execution of fn inside a read-only snapshot or repeatable-read transaction
  }
}
```

:::note
`ReadOnlyStorage` and `Relation` are exported as types from `"polizy"` alongside `StorageAdapter`, `InputTuple`, `StoredTuple`, `Subject`, and `AnyObject`.

The `StorageAdapter` interface also carries an optional `@internal` phantom `_types` marker as a compile-time variance device. Custom adapters do not need to implement or define this property.
:::

---

## How the Engine Calls Your Adapter

The polizy execution engine reads storage **only through `findTuples`**. It never calls `findSubjects` or `findObjects` on your adapter (both methods remain part of the `StorageAdapter` interface and are verified by the shared test suite).

Writes call `write` and `delete`. Strong-consistency reads call `withSnapshot` when present.

The engine sends `findTuples` only these five filter shapes:

* `{ object }`
* `{ subject, relation }`
* `{ subject }`
* `{ relation }`
* `{}` (used by `preload: true`)

`listTuples` passes the caller's filter plus `limit` and `offset`.

---

## Core Contracts & Rules

When implementing these methods, your adapter must adhere to the following contracts to prevent security leaks or corrupted states.

### 1. Write Idempotency
When writing a tuple, it is identified by its unique `(subject, relation, object)` triple. If you call `write()` with a tuple that already exists in the database:
- **Do not** insert a duplicate row.
- **Do** update its `condition` (if provided). If the new tuple does not specify a condition, leave the existing condition untouched.
- Return the resulting tuples with their database-generated unique `id` strings in the same order as they were input.

### 2. Delete Filtering
The `delete` method receives an object with optional parameters `who`, `was`, and `onWhat`. You must evaluate the filter using a logical **AND**:
- `who`: If provided, matches the tuple's subject (`subjectType` and `subjectId`).
- `was`: If provided, matches the tuple's relation (`relation`).
- `onWhat`: Matches the object. When `who` is absent, it can also match the subject.

Therefore, your deletion filter criteria should map to:
```
(who == null OR subject == who) AND
(was == null OR relation == was) AND
(onWhat == null OR object == onWhat OR (who == null AND subject == onWhat))
```
If the entire filter object is empty (all fields are undefined), return `0` and do not perform a deletion (to guard against accidental database clears).

### 3. Consistency Snapshots (Optional)
If your database supports repeatable reads or snapshot isolation (like PostgreSQL, MySQL, or Spanner), you should implement `withSnapshot`.
- It receives a callback function `fn`.
- It must initialize a read-only transaction or snapshot.
- It must execute the callback `fn`, passing it a `reader` object which implements `findTuples`, `findSubjects`, and `findObjects` resolved against that snapshot.
- If you do not implement this, polizy will automatically fall back to live reads when users ask for `consistency: "strong"`.
- If your adapter wraps a caller's active transaction, omit `withSnapshot` so `consistency: "strong"` reads stay on that transaction instead of starting a separate one.

### 4. Find Tuples Condition Filtering
When filtering tuples via `findTuples()`, if the `condition` key is explicitly present in the query object but its value is `undefined` (e.g., `{ subject: ..., condition: undefined }`), the adapter must apply **no** condition constraint. This means it must return matching tuples both with and without conditions, rather than filtering to only tuples where the condition is null.

### 5. Index both hot read paths (required for performance)

polizy reads tuples through `findTuples` with subject-anchored (`{ subject, relation }`, `{ subject }`) and object-anchored (`{ object }`) filters. **Both paths must be indexed** or checks and list operations degrade to full table scans at scale:

- **Subject-anchored:** `(subjectType, subjectId, relation)` serves `{ subject, relation }` and `{ subject }` lookups (group membership, hierarchy hops, and `listAccessibleObjects`).
- **Object-anchored:** `(objectType, objectId, relation)` serves `{ object }` lookups (direct grants, reverse expansion, `listSubjects`, and `listAccessibleObjects` gather).

A common mistake is to rely on a single `UNIQUE (subjectType, subjectId, relation, objectType, objectId)` constraint: its left prefix serves subject-anchored reads, but object-anchored reads are **not** a prefix of it, so they fall back to a full scan. Add both indexes explicitly (the bundled Prisma adapter ships both):

```sql
CREATE INDEX polizy_tuple_subject_idx ON polizy_tuple (subject_type, subject_id, relation);
CREATE INDEX polizy_tuple_object_idx  ON polizy_tuple (object_type, object_id, relation);
```

:::tip[Measured impact]

On a ~35k-tuple dataset, adding the object index alone took direct `listSubjects`
from ~9.7s to ~1.2s (~8×) and `listAccessibleObjects` from ~4.3s to ~0.4s (~10×) —
before any other optimization. See [Performance](../performance/overview.md).

:::

---

## Testing Your Adapter

polizy publishes its shared cross-adapter test suite so that custom adapters can be validated against the exact same contracts.

The test suite is exported via the `polizy/storage-tests` subpath. It registers standard `node:test` cases directly.

The test suite exports:
- `defineStorageAdapterTestSuite`: The test suite registration function.
- Types: `TestSubject`, `TestObject`, and `StorageAdapterTestContext`.

The context shape is:
```ts
export interface StorageAdapterTestContext {
  getAdapter: () => Promise<StorageAdapter>;
  cleanup?: () => Promise<void>;
}
```

To run the suite, create a test file using `node:test`:

```ts
import { MyCustomStorageAdapter } from "./my-adapter";
import { defineStorageAdapterTestSuite } from "polizy/storage-tests";

defineStorageAdapterTestSuite("MyCustomStorageAdapter", {
  getAdapter: async () => {
    return new MyCustomStorageAdapter();
  },
  cleanup: async () => {
    // Clean up database tables or clear collections between test runs
  }
});
```

The 0.8 suite checks that deleting a self-link leaves other outgoing links intact. For example, removing `g → g` must preserve `g → other`, even if both links use the same relation. Repeating the removal should return zero.

If you decode conditions from JSON, preserve invalid restrictions so the engine denies the tuple. Dropping malformed `attributes` or an invalid time limit can turn a restricted grant into an unconditional one.

The suite also checks the contracts added in 0.7.0.

* Full `condition` round-trip (`validSince`, `validUntil`, and `attributes`).
* Re-writing an existing tuple without a `condition` preserves its existing condition.
* Stable and complete `limit` and `offset` pagination.
* `findTuples({})` returns every stored tuple.
* `findSubjects` and `findObjects` both with and without a type filter.
* `withSnapshot` (run only if implemented on the adapter) sees written tuples.
