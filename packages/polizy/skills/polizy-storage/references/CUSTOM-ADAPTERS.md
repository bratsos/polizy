# Building Custom Storage Adapters

Implement the `StorageAdapter` interface for custom backends.

## When to Build Custom

- Using a database without Prisma support
- Need Redis, MongoDB, or other NoSQL
- Custom caching layer
- Specialized audit requirements
- Integration with existing systems

## StorageAdapter Interface

```typescript
interface StorageAdapter<
  S extends string = string,
  O extends string = string,
> {
  /**
   * Write tuples, idempotently, in input order.
   * @returns The stored tuples, each with an `id`, in the same order as input.
   */
  write(tuples: InputTuple<S, O>[]): Promise<StoredTuple<S, O>[]>;

  /**
   * Delete tuples matching the filter.
   * @returns Number of deleted tuples.
   */
  delete(filter: {
    who?: Subject<S> | AnyObject<O>;
    was?: Relation;
    onWhat?: AnyObject<O>;
  }): Promise<number>;

  /**
   * Find tuples matching the filter, with optional pagination.
   */
  findTuples(
    filter: Partial<InputTuple<S, O>>,
    options?: { limit?: number; offset?: number },
  ): Promise<StoredTuple<S, O>[]>;

  /** Optional set lookup. Include on the snapshot reader too. */
  findTuplesBatch?(query: TupleBatch): Promise<StoredTuple<S, O>[]>;

  /**
   * Find DISTINCT subjects that have `relation` TO `object`.
   * Optionally narrow to one subject type.
   */
  findSubjects(
    object: AnyObject<O>,
    relation: Relation,
    options?: { subjectType?: S },
  ): Promise<Subject<S>[]>;

  /**
   * Find DISTINCT objects a `subject` has `relation` TO.
   * Optionally narrow to one object type.
   */
  findObjects(
    subject: Subject<S>,
    relation: Relation,
    options?: { objectType?: O },
  ): Promise<AnyObject<O>[]>;

  /**
   * Optional: run `fn` against a read-only snapshot pinned to a single point in time.
   */
  withSnapshot?<T>(
    fn: (reader: ReadOnlyStorage<S, O>) => Promise<T>,
  ): Promise<T>;
}
```

> The generics are `SubjectType`/`ObjectType` (string unions of your type
> names), not the schema object. `Relation` is a string (`Relation` and `ReadOnlyStorage` are exported as types from `"polizy"`). There is no `distinct`
> option — `findSubjects`/`findObjects` must **always** return de-duplicated
> results.
>
> [!NOTE]
> `StorageAdapter` has an optional `@internal` phantom `_types` marker (used as a compile-time variance device). Custom adapters never implement it.

## How the Engine Reads Storage

Use `findTuples` for the baseline implementation. For stores with network or query overhead, also expose `findTuplesBatch` on both the adapter and its snapshot reader. The engine derives subjects and objects from tuple reads. Keep `findSubjects` and `findObjects` for direct callers and the shared contract suite. Writes use `write` and `delete`. Strong reads use `withSnapshot` when present.

Common `findTuples` filters include

- `{ object }` — direct grants on the checked object
- `{ subject, relation }` — group memberships and parent links
- `{ subject }` — reverse / subject-side lookups
- `{ relation }` — relation-wide lookups
- `{}` — full read for `preload: true`

For raw `authz.listTuples`, a string `relation` or no relation delegates pagination to `findTuples`. A relation array matches **any** listed relation. An empty array matches nothing and a single distinct relation uses the ordinary storage path. With multiple relations, exactly one bare endpoint, no condition filter and a batch-capable adapter, the engine can send the relation set to `findTuplesBatch`. Otherwise it loads rows matching the remaining filters and filters multiple relations locally. This can load the entire table without an endpoint. Multiple distinct relations always paginate in memory.

Keep the compound unique key starting with `(subjectType, subjectId, relation)`, an object index on `(objectType, objectId, relation)` and a relation path such as `(relation, id)` for selective reverse expansion and ordered pages. Review [query plans](PERFORMANCE.md) before adding redundant prefixes.

## Storage contract

Test each method against the shared contract suite. Include your own tenant isolation and performance tests for storage-specific behavior.

### `write()` — idempotent on the triple

- A tuple's identity is its `(subject, relation, object)` triple. Store only one row per identity.
- On a repeated grant, replace the stored condition only when the input supplies one. An omitted condition preserves any existing restrictions.
- Return the stored tuples **in the same order as the input**, each carrying its
  `id`.
- Use a transaction and bounded multi-row upserts when available. If the backend reorders output, map rows back by full identity. Handle repeated identities in input order and preserve the condition after each write. Avoid one existence read per tuple.

### `delete(filter)` — exact match semantics

Delete every tuple matching, with all present clauses AND-ed:

```
(who?    subject == who) AND
(was?    relation == was) AND
(onWhat? object == onWhat OR (!who AND subject == onWhat))
```

- When `who` is absent, match `onWhat` on either endpoint. This removes links where a resource is the subject or object. When `who` is present, match `onWhat` only against the object, even for self-links. Keep this predicate grouped so `removeParent` cannot remove the parent's own parent link.
- An empty filter (no `who`, `was`, or `onWhat`) must delete **nothing** and
  return `0` — guard against accidental table wipes.

### `findTuples(filter, { limit, offset })` — pagination

- Apply supplied `subject`, `relation`, `object` and `condition` filters in storage before paging. An explicit `condition: undefined` leaves the condition unrestricted.
- Apply `offset` then `limit` in a **stable order** (e.g. by `id`) so repeated
  pages are deterministic on unchanged data. A zero limit returns no rows. Omitting `options` returns all matches.

## Tuple types

Use `InputTuple<S, O>`, `StoredTuple<S, O>`, `TupleSubject<S, O>`, `Condition` and `AttributePredicate` from `polizy`. An object can act as a subject, for example a team or child folder. The stored row adds a stable string `id`. A condition can include dates and multiple attribute predicates. The operator determines whether the value is a scalar, an array or a number.

> **Round-trip the entire condition.** Restore valid timestamps as `Date` values and keep `attributes` intact. A missing condition means an unconditional grant. A malformed restriction must still deny access after decoding. For example, converting a stored `validUntil: null` to an absent field would remove a restriction. The bundled Prisma adapter returns an invalid date for malformed restrictions so the engine rejects the tuple.

## Choosing storage keys

Keep each identity component separate. For string keys, encode an array of the fields that define the tuple. For relational stores, use a composite unique constraint. Test identifiers that contain separators, and include the tenant in every key for a tenant-scoped store.

## Batch lookups

When wrapping an adapter, check which methods the wrapper inherits. Spreading
the base adapter and overriding only `findTuples` can bypass tenant restrictions
or logging on batch reads. Apply the same rules to `findTuplesBatch` and snapshot
readers, or omit the optional batch method until it is safe to expose.

Import the `TupleBatch` type from `polizy` for `findTuplesBatch`. Keep `findTuples` available for other queries.

- One batch targets either subject or object IDs of a single type. The engine coalesces compatible lookups in chunks of up to 256 IDs. Some batches have only one ID. Use the provided relation set to avoid unrelated transfers, such as child links when checking grants on a parent.
- Match the union of the corresponding bare-identity `findTuples` reads. Preserve unique tuple IDs, order within each ID, wildcard rows, conditions and missing-ID behavior. Bind all parameters and apply the same tenant isolation on all paths.
- Return no rows for an empty `ids` array or empty `relations` array. An omitted `relations` means all relations. Neither duplicate IDs nor repeated relations should repeat rows.
- Keep all chunks on the snapshot's connection inside `withSnapshot`. Never fall back to a root client from a snapshot or transaction. If a backend lacks batch reads, omit the method so the engine can use its ordinary read path.

### PostgreSQL example

The application supplies a query function bound to the current tenant and transaction and a shared decoder for stored rows. This example assumes Prisma-style table names and text IDs.

```ts
import type { StoredTuple, TupleBatch } from "polizy";

type ReadRows<Row> = (sql: string, values: unknown[]) => Promise<readonly Row[]>;

function batchReader<Row>(read: ReadRows<Row>, decode: (row: Row) => StoredTuple) {
  return async ({ by, type, ids, relations }: TupleBatch): Promise<StoredTuple[]> => {
    if (!ids.length || relations?.length === 0) return [];
    const endpoint = by === "subject"
      ? '"subjectType" = $1 AND "subjectId" = ANY($2::text[])'
      : '"objectType" = $1 AND "objectId" = ANY($2::text[])';
    const args: unknown[] = [type, ids];
    const filter = relations === undefined ? "" : ' AND "relation" = ANY($3::text[])';
    if (relations !== undefined) args.push(relations);

    const rows = await read(
      `SELECT "id", "subjectType", "subjectId", "relation", "objectType", "objectId", "condition"
       FROM "PolizyTuple" WHERE ${endpoint}${filter} ORDER BY "id"`,
      args,
    );
    return rows.map(decode);
  };
}
```

Bind `findTuplesBatch: batchReader(read, decode)` on each reader with its own query function. If you use a tenant column, add the tenant predicate to both ordinary and batched queries and include it in identity and indexes. For embedded stores, maintain indexes on writes and deletes. A full scan in every lookup makes even a small page expensive.

### MongoDB

Use a compound unique index on all five tuple identity columns and a separate reverse index. A batch query should filter on endpoint type, use `$in` for its IDs, include the optional relation set and sort by a stable ID. Include `condition` in the projection. Apply a raw condition filter before pagination and handle a zero limit explicitly. For writes, use ordered bulk operations in one session and return stored values, including preserved conditions on re-grants. Returning the input unchanged would lose existing restrictions in the response.

### Redis

Design the primary tuple key and subject, object and relation indexes together. A pipeline alone does not atomically maintain a tuple and its secondary indexes. Use a transaction or server-side operation that preserves any omitted condition on updates, removes both indexes on deletion and counts self-links once. Fetch matching keys in bounded groups and load their values together. Include the tenant in every key and test partial failures. If consistent snapshots across reads are unavailable, omit `withSnapshot` and document that strong reads fall back to live data.

## Testing Your Adapter

polizy publishes its shared cross-adapter test suite via the **`polizy/storage-tests`** subpath. This is the source of truth for adapter behavior and is the recommended way to validate any custom storage adapter.

The contract suite registers `node:test` cases automatically and exports `TestSubject`, `TestObject`, and `StorageAdapterTestContext` types.

To run the suite against your custom adapter:

```typescript
import { defineStorageAdapterTestSuite } from "polizy/storage-tests";
import { MyStorageAdapter } from "./my-adapter";

defineStorageAdapterTestSuite("MyStorageAdapter", {
  getAdapter: async () => new MyStorageAdapter(),
  cleanup: async () => {
    // optional cleanup/teardown logic (e.g. flushing DB tables)
  },
});
```

Provide a fresh adapter using the test subject and object types for each test. Use an isolated test database. For batch readers, compare each ID's tuples with separate `findTuples` calls. Include missing IDs, repeated keys, multiple relations, both directions, different types sharing an ID and reads inside the snapshot. Count backend calls to catch implementations that still issue one query per key.

Verify these cases against your adapter.

- With `g → other` stored, removing `g → g` deletes zero rows. After adding `g → g`, the same removal deletes one row and preserves `g → other`.
- Time windows and attribute predicates survive a write and read. A re-grant with no condition preserves the existing restrictions.
- Consecutive pages in a stable dataset cover all matching tuples exactly once. `findTuples({})` returns all visible tuples.
- `findSubjects` and `findObjects` return distinct results with and without a type filter.
- If implemented, `withSnapshot` sees committed tuples and isolates the reader from concurrent writes. Compare ordinary and batch lookups inside the same snapshot.
