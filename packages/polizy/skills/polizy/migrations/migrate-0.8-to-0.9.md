# Migrating from 0.8 to 0.9

## Summary

Polizy 0.9 batches graph reads, filters object grants, groups supported Prisma
writes and reduces repeated work in listings and role queries. **The upgrade
requires no tuple conversion, catalog rewrite or new index.** Applications using
the standard adapters get batching through the library. Review decorators,
Prisma extensions and transaction boundaries before enabling the new paths.

If the source is 0.8.0, check the [tenant ownership review](./migrate-0.7-to-0.8.md#review-stored-roles-for-affected-tenant-types)
first. That guide shipped in 0.8.1. Skip any work already completed.

## Required actions

Apply the checks relevant to the application. Identify the adapters used by
request handlers, background jobs and transaction callbacks. Include wrappers
created by spreading another adapter, class inheritance, proxies and test doubles.

### Protect every read path

A wrapper that overrides only `findTuples` can inherit `findTuplesBatch` from
a wrapped adapter. The engine can then reach the underlying storage without
the wrapper's tenant filter, logging or other checks. Inspect the readers
supplied by `withSnapshot` as well as live and transaction-bound adapters.

- Apply identical scope and transaction rules to both methods. If the wrapper
  cannot provide that guarantee, omit the batch method on **each** exposed
  reader. Forwarding through a single-key adapter remains supported.
- If a custom adapter already has a method named `findTuplesBatch`, check its
  signature and behavior against the [batch contract](../../polizy-storage/references/CUSTOM-ADAPTERS.md#batch-lookups).
  Rename incompatible helpers or adapt them.
- Verify a denial across two tenants sharing an object ID, including inside a
  snapshot and the caller's transaction. Check that repeated and missing IDs,
  wildcard rows, conditions and per-ID order match individual lookups.

### Verify Prisma writes

Prisma 6/7 PostgreSQL and SQLite clients with bulk returning support and the
Prisma 8 PostgreSQL adapter can group writes in chunks of up to 128 inputs.
Inspect Prisma extensions, audit hooks and metrics that intercept only
`upsert`. Cover bulk creation, conflict reads and individual replacements.
Keep tenant restrictions and other required behavior on every operation.

Root-client bulk operations can use interactive transactions. Check timeout
and pool settings with a representative import. Use Prisma's own transaction
client for caller-owned work. Test a failure in a later chunk and verify that
the caller's rollback removes all writes. A re-grant without a condition must
preserve the stored restriction. Explicit replacements can still issue one
upsert per key. Repeated keys must return one result per input in order, with
the same ID and the condition in effect at that point.

## New features

- `TupleBatch` is exported from `polizy`. A custom adapter can implement
  `findTuplesBatch({ by, type, ids, relations })` on live and snapshot readers.
  Batch compatible lookups in the database. The engine sends up to 256 bare
  IDs per request. Use the same connection and decoder as ordinary reads.
- `authz.listTuples({ object: doc, relation: ["owner", "editor"] })` matches
  either relation. An empty list returns no rows. One distinct relation
  delegates pagination to storage. Multiple distinct relations paginate in
  memory and may fetch a broad set without a selective endpoint.
- Use `checkMany` for bounded pages and `withReadScope` for mixed reads in
  one request. Replace per-row authorization loops and reuse listing actions.
  Start a fresh scope after writes. See the [performance playbook](../../polizy-storage/references/PERFORMANCE.md).

### Optional index review

Inspect actual database indexes in the workspace that owns the schema.
For the Prisma 6/7 tuple model, use these keys as a starting point for plan
comparisons. Retain the role catalog's `@@unique([tenant, key])` when applicable.

```prisma
@@unique([subjectType, subjectId, relation, objectType, objectId])
@@index([objectType, objectId, relation])
@@index([relation, id])
```

| Access path | Recommendation |
|---|---|
| Subject and relation lookups | Keep the unique key on `(subjectType, subjectId, relation, objectType, objectId)`. Its prefix also serves subject lookups. Measure whether the separate `(subjectType, subjectId, relation)` index earns its write cost. |
| Object grants and reverse traversal | Keep `(objectType, objectId, relation)`. |
| Relation-wide discovery and ordered pages | Evaluate `(relation, id)` for Prisma. If the adapter orders by creation time and ID, evaluate `(relation, created_at, id)`. |
| Role catalog | Keep unique `(tenant, key)`. Check whether a tenant-only index adds value for the application's other queries. |

Capture representative plans, buffer counts, write throughput and disk usage.
Separate index creation from removal. Verify the new plan under load before
retiring a prefix index. Use the application's reviewed schema deployment
process and retain a rollback plan. Installing the package runs no database DDL.

## Behavior / bug fixes

- The engine coalesces compatible reads within a scope. Expect query logs to
  show sets of IDs and relation predicates. Verify decisions and row counts
  independently of the number or order of SQL statements.
- Listings batch graph expansion, keep deterministic page membership and
  fetch display parents only for the returned page. Counts skip display work.
  Effective-access pagination still requires discovery. Test depth limits,
  field-enabled parents and nested wildcard groups.
- Role matrix reads target tenant capabilities and skip unchanged catalog
  summary writes. Resource-specific capabilities still belong in
  `getRolePermissions`. Test empty roles and tenant isolation.
- In-memory snapshots share the store until a write needs a copy. Treat
  returned objects and nested values as immutable.

### Measuring this upgrade

Compare equivalent operations on the same dataset. Count statements and rows
returned separately from timing. A local PGlite run comparing 0.8.1 with the
0.9 changes on 82,992 tuples using live
reads and `maxDepthBehavior: "deny"` produced these results. Setup and transaction
control are excluded. Use the same metrics on your own graph. Its counts may differ.

| Operation | 0.8 SQL | 0.9 SQL | 0.8 rows | 0.9 rows |
|---|---:|---:|---:|---:|
| Allowed check or explanation | 7 | 5 | 2,003 | 3 |
| Denied check | 5 | 3 | 1 | 1 |
| 300 checks | 1,207 | 17 | 3,223 | 1,193 |
| List 2,902 subjects | 2,908 | 21 | 5,134 | 3,104 |
| List 2,000 documents | 4,010 | 20 | 6,005 | 4,002 |

On PostgreSQL, Prisma 6.5 issued 384 statements for 128 new grants in 0.8 and
one in 0.9. Replaying those keys without conditions took 384 and two respectively.
On SQLite the corresponding counts were 384 and two for inserts, then 384 and one
for replays. Check your provider and client extensions directly.

## Deprecations

None. The five required storage methods remain sufficient.

## Quick checklist

- [ ] Identify reader wrappers and write extensions. Verify scope, isolation and rollback.
- [ ] Run the updated `defineStorageAdapterTestSuite` from `polizy/storage-tests`
      against a disposable database. Include live and snapshot paths.
- [ ] Compare ordered results, denials and errors for representative checks,
      graph listings and role queries. Test duplicate grants and late failure.
- [ ] Report query counts, returned rows and latency for a full page. Record
      which optional index changes are justified and which were deferred.
