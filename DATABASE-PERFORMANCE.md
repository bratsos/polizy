# Database performance reference

Use this guide to choose the right authorization operation, inspect the SQL
behind it and measure costs on a representative graph. Start with the
[performance playbook](packages/polizy/skills/polizy-storage/references/PERFORMANCE.md)
for application patterns and the [query inventory](#query-inventory) for the
implementation behind each call.

## Common problems and best practices

| Problem | Recommended practice |
|---|---|
| Per-row checks, per-member traversal and per-role loading | Use `checkMany`, combine compatible IDs and read graph frontiers in bounded windows. Measure SQL as the number of distinct IDs grows. |
| Few queries transferring too many rows | Filter grants by relation on the object. Project only the required endpoint for raw adjacency. Scope matrix reads to a tenant. Compare returned rows and buffers alongside statement counts. |
| Repeating work after authorization | Reuse the actions returned by listings. Hydrate parents only for the page. Skip sorting and display metadata for counts. Share check and explanation reads in one scope. |
| Bulk API calls hiding per-item work | Insert distinct keys in bounded chunks. Preserve input order, conditions and rollback. Measure new grants, unchanged re-grants and explicit replacements separately. |
| Redundant indexes or slow reverse lookups | Use the subject-first unique key and a reverse object key. Measure a relation-first ordered index. Use catalog uniqueness for both lookups and ordered tenant lists. |
| Full scans and broad caches | Pick the smallest candidate bucket. Restrict preload to bounded stores. Keep scopes short and discard them after writes. |
| Authorization or pagination errors under concurrency | Preserve full identity, condition context, shortest paths, depth errors and discovery order. Exercise reverse I/O completion and transaction rollback. |

## Measurements

### Reads

[The scale fixture](examples/scale-benchmark/src/authz/db.ts) uses a branching
folder tree, direct grants, nested teams and a department containing 2,000
documents at large scale. The [query counter](examples/scale-benchmark/scripts/queries.ts)
wraps the PGlite connection. Each operation starts a fresh live reader. Setup,
fixture generation and transaction control are excluded. The table uses Node
24, PGlite 0.4.6, 82,992 tuples and `maxDepthBehavior: "deny"`. Counts include repeated
transfers and exclude rows examined only inside the database.

| Operation | Result | SQL statements | Rows returned |
|---|---:|---:|---:|
| Allowed check | true | 5 | 3 |
| Denied check | false | 3 | 1 |
| Explain allow | true | 5 | 3 |
| Check 300 documents | 300 allowed | 17 | 1,193 |
| List subjects | 2,902 | 21 | 3,104 |
| List accessible documents | 2,000 | 20 | 4,002 |

The same listing took 8 statements for 300 documents and 12 for 1,000.
More levels, endpoint types, relations or chunks can cost more queries.
A long chain can require reads at every depth. These counts describe this
fixture, and the public API makes no fixed statement-count guarantee.

The SQLite suite independently asserts that 257 direct checks on distinct
documents use two SELECTs with both live and snapshot readers. A separate
PostgreSQL smoke test with Prisma 7.4.2 and 7.10.1 used one SELECT for 128
distinct direct checks. [Engine tests](packages/polizy/src/scenarios/polizy.range-reads.test.ts)
cover sibling expansion, partitions, row budgets, identity, pagination and depth.

### Writes

For 128 distinct keys on one document, generated Prisma 6.5.0 query events
showed the following statement counts, excluding BEGIN and COMMIT. A replay
here omits the condition. Each provider used one transaction per call.

| Provider | New grants | Unchanged replay |
|---|---:|---:|
| PostgreSQL 18 | 1 | 2 |
| SQLite | 2 | 1 |

Prisma 7.4.2 and 7.10.1 on PostgreSQL also issued one insert for new grants
and an insert plus a read for unchanged re-grants. Explicit conditions on
stored keys, including resubmitting equal conditions, can still cost an
upsert per item after the bulk attempt. Measure this workload separately
for applications refreshing restrictions frequently.

### PostgreSQL index plans

[plans.sql](packages/polizy/bench/plans.sql) compares index choices on the
same 100,000 grants and 10,000 catalog records in temporary tables. PostgreSQL
18.7 produced the following observations with `EXPLAIN (ANALYZE, BUFFERS,
TIMING OFF)`. Buffer counts sum local hits and reads for the execution node.

| Shape | Observation and decision |
|---|---|
| 1% membership relation, ordered by ID, first 25 | The primary-key walk rejected 3,252 rows and touched 3,304 buffers. The `(relation, id)` scan touched 28. |
| All 1,000 membership rows | A sequential scan and sort used 1,135 buffers. The relation bitmap plan used 1,010. Returning the full relation can still be expensive. |
| Two subject IDs plus relation | Same 20 rows, 24 buffers on the shorter index and 26 on the five-column unique key. The narrower index can help read-heavy deployments. The examples avoid maintaining both by default. |
| Object ID set plus grant relations | The reverse index handled the lookup. The subject-first unique key alone cannot supply this access path efficiently. |
| Opposite endpoint projections | The forward query used an index-only plan. The reverse query used the object index. Consider including subject columns only after measuring heap fetches and write amplification. |
| Remove all incoming and outgoing edges | A bitmap OR used both endpoint indexes. One delete preserves self-link counts. |
| Catalog point and ordered list | The unique `(tenant, key)` index served both. A separate tenant-only index adds maintenance overhead. |

The shared PGlite adapter orders by creation time and ID, so its relation
index ends in those two columns. Its [plan notes](examples/pglite-storage/README.md)
cover a different page and fixture. Ordering a large proportion of a table
can still favor a scan. Including JSON conditions in covering indexes by
default would increase index size on every write.

## Query inventory

The inventory groups parameter variations by the code path that emits them.
Public helpers, aliases and test callers are listed with the operation they
reach. A logical call can emit multiple provider statements.

### Engine and reader

Sources include [AuthSystem](packages/polizy/src/polizy.ts),
[ReadCache](packages/polizy/src/read-layer.ts) and the
[storage contract](packages/polizy/src/polizy.storage.ts).

| Caller or path | Work performed and limits |
|---|---|
| `check`, `checkOrThrow`, `explain` | Look for concrete and wildcard holders on each target or field base. Batch adapters fetch only the schema's granting relations on that object. A miss can read concrete and wildcard memberships together, then follow parent links by subject and relation. Preserve depth-first decision and explanation order. After a failed first branch, warm up to 128 sibling ranges at a time. A successful first branch avoids this speculative work. |
| `checkMany` and scoped methods | Use one reader per operation, windows of 256 and per-check traversal state. Reuse stable negatives only where depth behavior and context allow. Distinct context references get separate negative memos. The cache stores data for later condition evaluation. |
| Range cache and optional `findTuplesBatch` | Group same-direction, same-type, compatible relation misses within a microtask, including concurrent empty lookups. Partition rows back into ordered ID buckets. Limit to 256 IDs per group and 16 active adapter calls per reader. These bounds do not cap total process concurrency. Metadata-bearing endpoints use ordinary filters. Readers without the batch method use single-key requests. |
| `withReadScope`, `preload`, contextual facts | Reuse in-flight and completed ranges. A known complete range can answer narrower queries. Large ranges and contextual additions use indexes. Full preload reads every visible tuple once. Contextual grants are additive. Default reads can see writes on later misses. Strong mode uses the adapter's snapshot when supplied. |
| `listAccessibleObjects` | Traverse subjects, activated wildcards and groups at shortest distance. Share the subject read between grants and memberships. Derive action depths once, expand child links per parent and depth, and retain the combined depth cap. Sort, slice and fetch first valid display parents only for the page. |
| `listSubjects` | Walk ancestors with remapped actions, load granting holders, then expand membership in combined depth order. Use condition-bearing tuples. Gather the shortest path and preserve wildcard results. Order equally keyed variants by deterministic discovery. |
| `countAccessibleObjects`, `countSubjects`, `someoneCan` | Counts still resolve the matching graph but skip sorting and display metadata. Field-free existence checks can stop at a qualifying direct holder before reading ancestors, or on a qualifying expansion result. |
| Fields and wildcard groups | Field-enabled schemas gather a candidate superset and confirm candidates with forward checks. Parent fields can require reading a whole hierarchy relation. An `everyone(groupType)` holder can require a membership relation scan. Reuse each relation range. Type declarations cannot safely bound all stored endpoints at runtime. |
| `listTuples` | Raw, unrestricted-by-time inspection. Scalar filters and a single distinct relation delegate pagination to storage. Empty relation arrays return immediately. Multiple relations on one bare endpoint without a condition can use one batch lookup. Otherwise filter the remaining rows locally, potentially the entire table. Multiple distinct relations paginate after filtering in memory. |
| `writeTuple`, `allow`, `allowMany`, `addMember`, `setParent` | Validate schema and field IDs, then use the adapter write path. Prefer one batch for related grants. Repeated keys keep their tuple IDs and omitted restrictions. |
| `disallowAllMatching`, `removeMember`, `removeParent` | Combine supplied predicates. With a subject, pin it and any supplied target. For resource cleanup without a subject, match either endpoint. Empty deletion is a no-op. A relation-only delete can affect many tenants. |

### Storage and catalog statements

Sources include the [Prisma adapters](packages/polizy/src/polizy.prisma.storage.ts),
[in-memory store](packages/polizy/src/polizy.in-memory.storage.ts),
[role registry](packages/polizy/src/role-registry.ts) and
[shared PGlite adapter](examples/pglite-storage/pglite-adapter.ts).

| Path | Query strategy |
|---|---|
| Prisma 6/7 and 8 tuple reads | Project the five key columns, ID and condition. Apply supplied endpoint, relation and JSON equality predicates before ID-ordered offset/limit. Zero limit avoids SQL. Batch typed ID sets and optional relations with IN. Above 512 relations the adapter filters relations locally to bound bind counts and preserve order. |
| Prisma and PGlite `findObjects` / `findSubjects` | Filter the known endpoint and relation plus optional opposite type in SQL. Project two columns. The five-column unique key already gives a unique opposite endpoint. These methods omit restrictions and cannot establish authorization. |
| Prisma 6/7 writes | On recognized PostgreSQL and SQLite clients with bulk returning support, group by all five columns in chunks of 128. PostgreSQL skips conflicts and looks up unchanged conflicts together. SQLite probes unique keys inside the transaction before inserting missing rows. Changed conditions and unresolved conflicts use ordered upserts. Single writes, unknown providers and delegates lacking support retain upserts. |
| Prisma 8 writes | Use bulk create with conflict skipping where available. Read multiple unchanged conflicts under ordered row locks when supported. Preserve per-key upserts as a fallback. Both generations bind writes to the caller's transaction or open one for the operation. |
| PGlite reads, writes and deletes | Use typed array parameters, stable creation time and ID ordering and bound filters. Use JSON recordsets for up to 1,000 distinct grants per write statement. Separate repeated replacements and reconstruct intermediate results in input order. Use one transaction for multi-statement writes. All SQL adapters use a single filtered delete. |
| Snapshots | Root Prisma adapters run the callback against a transaction reader. Configure repeatable-read isolation on PostgreSQL when a stable snapshot is required. A supplied transaction owns isolation and rollback. PGlite pins its single connection for read-only work. In-memory snapshots pin a store version and copy on the first overlapping mutation. |
| In-memory operations | Candidate selection uses the smallest subject, object or relation bucket for equality and idempotency checks. Apply full identity and condition filters and stop when a raw page fills. Deletes use applicable endpoint indexes. A snapshot overlapping a mutation can still require a full store copy. |
| `defineRole`, `grantToRole`, `revokeFromRole` | Define capabilities with one `allowMany` and optional catalog upsert. A toggle changes the edge, then reads the current catalog row and capability set together. Skip unchanged summary writes. The catalog is optional and its action summary never grants access. |
| `permissionMatrix`, `listRoles`, `getRolePermissions`, `listRoleMembers` | For the matrix and role list read tenant-object capabilities alongside one tenant catalog list, retaining empty roles. Individual role permissions use role-subject capabilities across scopes. Members use role-object plus assignment relation. |
| `assignRole`, `unassignRole`, `deleteRole` | Validate existence when a catalog is configured. Add or remove the membership edge. Delete capabilities first, then memberships for separate counts, then the catalog row. Assignment and deletion coordinate per shared catalog instance. Use a database transaction and appropriate coordination across processes. |
| Role catalog stores | Prisma 6/7 and 8 project role fields for point and ordered tenant reads, return just the key for upsert and delete by tenant/key. PGlite uses the same key, bulk upsert and a change predicate. In memory, each tenant has its own map. |

### Applications, fixtures and non-runtime paths

| Source | Query design |
|---|---|
| [Document demo bootstrap](examples/app1/app/lib/db.client.ts) | Idempotent schema creation, a one-row existence probe, multi-row inserts for users, folders and teams, parameterized document recordset and a batch of grants in one transaction. Demo reset truncates its isolated tables and reseeds. |
| [Document loader and actions](examples/app1/app/routes/home.tsx) | One ordered users query and one ordered UNION ALL of IDs and display labels. The small demo shares a preload with the inspector, checks a set of rows and only fetches selected document content by primary key after authorization. Create plus owner grant and delete plus edge cleanup each share a transaction. Edit uses a primary-key update. Sharing, moving, membership and revocation use the engine paths above. A real server should page tenant-constrained candidates, enforce permissions server-side and keep dependent mutations in its transaction. |
| [Matrix store](examples/permissions-matrix/src/authz/store.ts) and [catalog](examples/permissions-matrix/src/authz/pglite-role-catalog.ts) | Schema creation and a one-row seed probe. Build the seed with an in-memory registry, then insert tuple and role sets transactionally. Reset truncates demo tables. A populated workspace snapshot reads tenant capabilities, catalog, assignments for the role IDs and parent links. Four reads cover the UI and inspector. Matrix edits use registry operations. Tester checks and explanations share a scope. |
| [Scale dataset](examples/scale-benchmark/src/authz/db.ts) and [timing suite](examples/scale-benchmark/src/bench.ts) | Rebuild isolated fixtures with truncate and 5,000-row parameterized chunks in a transaction. Check uniqueness and analyze before measuring. Per-row checks and full preload are explicit comparison cases. Query counts use a separate live-read runner. |
| [SQLite tests](packages/polizy/src/polizy.prisma.storage.test.ts), [PostgreSQL tests](packages/polizy-prisma8-tests/src/prisma8.storage.test.ts) and [PGlite tests](examples/pglite-storage/pglite-adapter.test.ts) | Schema setup, fixture writes, raw malformed-condition inserts, rollback/count assertions and cleanup are isolated from application paths. Tests deliberately use broad reads and deletes for verification and teardown. Use disposable databases. |
| [Adapter suite](packages/polizy/src/polizy.storage.shared-tests.ts), [CPU harness](packages/polizy/bench/bench.ts), docs | The published suite runs against a caller-supplied adapter. The CPU harness measures single-key calls and in-memory timing. Documentation examples describe the paths above. Static site generation adds no production database queries. |

## Guardrails for query changes

- Check the full endpoint value, including metadata. Use unambiguous composite keys.
  Keep the granting tuple in explanations and reject malformed conditions throughout
  decoding. Negative predicates require a present value of a compatible type.
- Exercise nested wildcards, diamonds with a shorter route, cycles, disabled actions,
  parent fields and both depth behaviors. Compare the order of results and errors
  with individual checks where applicable.
- Verify tenant type and ID, assignment and deletion coordination, separate tenant
  and resource scopes, and self-link cleanup. Reserve the assignee relation for
  membership. Test identical object IDs in separate tenants.
- Run the [adapter contract](packages/polizy/src/polizy.storage.shared-tests.ts)
  on a disposable database. Check returned IDs and restrictions at every input
  position, rollback after a later chunk fails, and live and snapshot reads.

## Architecture choices

1. **Use consistent readers.** Implement the optional batch method on live,
   transaction, snapshot and wrapped readers. Verify tenant filters and transaction
   binding on each path.
2. **Measure index costs.** Use the actual table names and stable ordering
   columns. Compare plans, tenant sizes, predicate frequencies, index size, write
   throughput and heap fetches on a representative fixture.
3. **Measure the tail.** Track per-operation SQL counts, rows, bytes, latency,
   peak memory, queue time, pool waits, timeouts, lock retries and write volume.
   Separate allow, deny, conditional replay, fan-out and hot tenants. Use
   anonymized query shapes. Keep IDs, condition values and credentials out of
   metrics. Compare decisions in a controlled replay before rollout.
4. **Escalate the data model only when the workload requires it.** The portable
   source of truth remains one row per edge. The following designs solve
   specific costs at the price of additional constraints or maintenance.

| Evidence in an application | Architecture to evaluate | Correctness and operating cost |
|---|---|---|
| Large tenant-independent scans or noisy neighbors | Explicit tenant column on both endpoint keys, scoped storage and, at sufficient volume, partitioning by tenant | Every read, cleanup, wildcard and uniqueness constraint needs the scope. Define explicit rules for shared resources. Role naming alone cannot partition general tuples. |
| Large field hierarchy relation scans | Persist the parsed parent base with type and relation in an indexed projection | Match configured separators and nested field syntax exactly. Validate field IDs and maintain the projection atomically on writes. |
| Most transferred grants are expired | Store validated expiry in a typed column, with an index matching a measured read or cleanup path | Distinguish absent, malformed and expired conditions. Retain raw audit semantics, context evaluation and a consistent time boundary. |
| Broad reachable graphs with tiny output pages | Page a candidate index by stable cursor and batch-check each bounded set. For repeated static ancestry consider a versioned closure or materialized candidate view | Maintain paths on every relevant mutation. Track depth, cycles, action remaps, tenant and invalidation. Confirm candidates against current facts before returning data. Stale projections can miss new permissions. Exact counts still need complete coverage. |
| One hot object has many grants even after relation filtering | Evaluate a provider-specific point lookup for the active principal set, including wildcard and group principals | Compare extra lookups against transferring the reusable grant range. Keep stored conditions, identity and explanation order. |
| Frequent mass replacement of distinct restrictions | Evaluate a mapped, provider-native staging table or recordset merge inside the owning transaction | Handle mixed existing/new keys, duplicates, intermediate results and lock order. Portable Prisma delegates lack a general move from per-row inputs to differing conflict updates with all those semantics. |

## Reproduce

Run the following commands from the repository root with Node 24 and the
workspace’s pinned pnpm. Use a disposable PostgreSQL database for the plan
fixture and keep its connection string private.

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm --filter example-scale-benchmark queries
pnpm --filter example-scale-benchmark bench small
pnpm --filter polizy bench
psql -X "$POLIZY_TEST_POSTGRES_URL" -v ON_ERROR_STOP=1 -f packages/polizy/bench/plans.sql
```

Count calls and returned rows at the database boundary. For Prisma, enable query events on
a disposable client as in the SQLite tests and reset counters after setup.
Measure cold and warm timings separately. The in-memory proxy intentionally
omits the batch hook and can still count thousands of cheap calls. Use the SQL
runner to evaluate database batching.
