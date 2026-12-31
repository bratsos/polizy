---
title: Writing a Custom Adapter
sidebar_position: 3
---

# Writing a Custom Adapter

If you want to store polizy's relationship tuples in a store other than memory or a SQL database via Prisma—such as Redis, DynamoDB, MongoDB, or an external API—you can build a custom adapter. 

A custom adapter is simply an object or class that implements the `StorageAdapter` interface.

---

## The Adapter Interface

A storage adapter must implement five core methods and can optionally support batch reads and snapshots.

Here is a skeleton implementation:

```ts
import type { 
  StorageAdapter, 
  InputTuple, 
  StoredTuple, 
  Subject, 
  AnyObject, 
  Relation, 
  TupleBatch,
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

  // Optional. Use the same transaction and row decoder as findTuples.
  async findTuplesBatch(query: TupleBatch): Promise<StoredTuple[]> {
    if (!query.ids.length || query.relations?.length === 0) return [];
    // Fetch matching rows for all distinct IDs in one bounded query.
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
  async withSnapshot<T>(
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

Authorization reads use `findTuples` and, where available, `findTuplesBatch`. The engine derives subjects and objects from these tuples. Your adapter must still implement `findSubjects` and `findObjects` for callers of the storage interface. Writes use `write` and `delete`. Strong reads use `withSnapshot` when available.

Common `findTuples` filters include

* `{ object }`
* `{ subject, relation }`
* `{ subject }`
* `{ relation }`
* `{}` (used by `preload: true`)

For non-array relations, `listTuples` passes filters and pagination to `findTuples`. [Relation arrays](./adapter-reference.md) use batch reads or local filtering. Apply all predicates before pagination. Order deterministically by a unique tie-breaker such as tuple ID.

### Batch lookups

When wrapping an adapter, check which methods the wrapper inherits. Spreading
the base adapter and overriding only `findTuples` can bypass tenant restrictions
or logging on batch reads. Apply the same rules to `findTuplesBatch` and snapshot
readers, or omit the optional batch method until it is safe to expose.

Implement `findTuplesBatch(query: TupleBatch)` to consolidate compatible reads, including `checkMany` on a page. The engine can request up to 256 bare IDs of a single type and side. For example, a batch with `by: "object"`, `type: "document"`, `ids: ["a", "b"]` and `relations: ["viewer", "owner"]` matches both documents and either relation. This is the corresponding PostgreSQL query shape.

```sql
SELECT "id", "subjectType", "subjectId", "relation", "objectType", "objectId", "condition"
FROM "PolizyTuple"
WHERE "objectType" = $1 AND "objectId" = ANY($2::text[])
  AND "relation" = ANY($3::text[])
ORDER BY "id";
```

- Bind values and keep the same tenant restrictions as `findTuples`. For `by: "subject"`, select by subject type and IDs. Return all matching tuples, including wildcard subjects.
- Omit the relation clause when `relations` is undefined. Return `[]` for an empty ID or relation array. Repeated keys must not duplicate rows.
- Match the equivalent individual reads, including IDs, conditions and stable order within each ID. Avoid per-ID limits or an overall page limit. Split oversized parameter lists to fit the backend.
- Expose the method on the snapshot reader using its transaction too. Adapters without it keep working through `findTuples`. Test a mix of repeated, missing and cross-type IDs against the fallback.


---

## Core Contracts & Rules

When implementing these methods, your adapter must adhere to the following contracts to prevent security leaks or corrupted states.

### 1. Write Idempotency
When writing a tuple, it is identified by its unique `(subject, relation, object)` triple. If you call `write()` with a tuple that already exists in the database:
- **Do not** insert a duplicate row.
- **Do** update its `condition` (if provided). If the new tuple does not specify a condition, preserve the stored condition.
- Return stored tuples with stable IDs in input order. Use a transaction for the batch. If the backend returns rows in arbitrary order, match them by the full identity. Preserve sequential update semantics for repeated keys and omitted conditions.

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

### 5. Index both directions

The compound unique key beginning with `(subjectType, subjectId, relation)` supports membership and parent lookups. Also provide `(objectType, objectId, relation)` for grants and reverse expansion. For relation-only lookups and ordered pages, the Prisma models include `(relation, id)`. Verify plans on the actual backend. Each additional index adds write and storage cost. See [index design](./adapter-reference.md#key-specifications).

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
  getAdapter: () => Promise<StorageAdapter<TestSubject, TestObject>>;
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

The suite covers these adapter behaviors.

* Writes return tuples in input order, including intermediate results for repeated keys.
* Conditions round-trip with `validSince`, `validUntil` and `attributes`. Rewriting a tuple without a condition preserves the stored condition.
* Removing a self-link such as `g → g` preserves `g → other`, even with the same relation. Repeating the removal returns zero.
* `findTuples({})` returns every stored tuple. Pagination with `limit` and `offset` is stable and complete.
* `findSubjects` and `findObjects` work with and without type filters.
* When implemented, `withSnapshot` sees written tuples and `findTuplesBatch` agrees with ordered single-key reads on live and snapshot readers.

If you decode conditions from JSON, preserve invalid restrictions so the engine denies the tuple. Dropping malformed `attributes` or an invalid time limit can turn a restricted grant into an unconditional one.
