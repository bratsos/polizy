# Polizy performance playbook

Use this when a handler renders a page, seeds grants, lists access, or spends time in storage. Identify the adapter, available batch and snapshot methods, and the actual database indexes first.

## 1. Choose the smallest operation that answers the question

| Need | Use | Watch for |
| --- | --- | --- |
| One decision | `check` or `checkOrThrow` | A denial may examine many more paths than a direct allow. |
| Several actions, fields or known rows | `checkMany(requests, options)` | Results follow request order. Concurrent separate `check` calls each create their own reader. |
| Mixed queries for one response | `withReadScope(async scope => …, options)` | Call methods on `scope`. Outer `authz` calls bypass its reader. |
| Whether anyone qualifies | `someoneCan` | Can stop early. Field-enabled schemas can require candidate verification. |
| All eligible subjects or objects | `listSubjects`, `listAccessibleObjects` | Reuse the object's returned `actions` for the UI. |
| Exact totals | `countSubjects`, `countAccessibleObjects` | Traversal still resolves matches. A wildcard subject is one entry. |
| Raw grant audit | `listTuples(filter, { limit, offset })` | A stored row can be expired. Inherited access need not have a row on the target. |
| Role editor | `roles.permissionMatrix(tenant)` | Reuse one matrix for all cells. The optional catalog adds a read. |
| Batch grants | `allowMany` | One storage write call may use several SQL statements. |

A role matrix describes grants **on that tenant**. `getRolePermissions(role)` includes grants across objects. Neither is an effective-access check for a user. Check actions before executing them, including actions hidden in the UI.

## 2. Batch a page where the IDs are known

Fetch a bounded candidate page in application order, scoped by tenant. Pass bare identifiers, with trusted attributes in `context`. Avoid one HTTP call, ORM fetch or authorization reader per row.

```ts
// rows is a bounded page of { id }. who and context come from the server.
const actions = ["view", "edit"] as const;
const flags = await authz.checkMany(
  rows.flatMap(({ id }) =>
    actions.map(canThey => ({
      who, canThey, onWhat: { type: "document" as const, id }, context,
    })),
  ),
);
const allowed = rows.flatMap(({ id }, i) =>
  flags[2 * i] ? [{ id, canEdit: flags[2 * i + 1] }] : [],
);
```

Fetch approved details with a single tenant-constrained query per bounded ID set and restore page order. If you already fetched rows, filter on the server before serialization. Filtering can yield a short page. Advance an opaque cursor past the last candidate examined, including denied rows. Bound work per request if few candidates match. Keep validating mutations on the server.

Use `withReadScope` when the same request also needs another operation, such as an explanation for a selected row. Await all work before returning from the callback. Share the application client and pool across requests. Never retain a scope, transaction or resolved permission for the next request. Start a new scope after a write.

- Put immutable trusted `context` on each question. Reuse the same object reference when attributes are identical within a batch. Set `preload`, `consistency` and `contextualTuples` once for the batch or scope. Scope operations take no individual read options.
- Standalone `check`, `checkOrThrow` and resolved list, count and existence queries take read options inline. `explain` takes them as its second argument. Raw `listTuples` only takes a filter and pagination.
- Treat `contextualTuples` as trusted, additive grants. They neither mask revoked facts nor bypass storage. Include `condition` on restricted tuples. Prefer the caller's transaction for uncommitted writes.
- Fixed-TTL decision caches can outlive revocation, membership changes or expiry. Even a cache key containing the user, object and action omits tenant, context, time and the graph version. Prefer the scoped reader. In application indexes encode bare identities with `JSON.stringify([type, id])` to avoid delimiter collisions.

## 3. Decide between a graph listing and a raw page

Use a graph listing to discover accessible records when your application does not already have candidates. Limit by `ofType` and optionally `canThey` to return what is needed. Both graph listings resolve and order matches before applying `limit` and `offset`. Small pages can still visit the entire reachable graph. Avoid repeatedly listing to count or repeatedly counting when the complete result is already available.

- Without field-level types, listings expand reachable paths. With field-level types, listings gather candidates and verify access. Some wildcard group lookups and discovery through field-enabled parents can require a relation-wide read.
- `maxDepth` on `listAccessibleObjects` bounds group membership expansion only. `defaultCheckDepth` bounds overall path depth. Lowering either can change the answer. Keep the intended depth and `maxDepthBehavior` when comparing timings.
- For raw `authz.listTuples`, a string `relation` or no relation delegates pagination to `findTuples`. A relation array matches **any** listed relation. An empty array matches nothing and a single distinct relation uses the ordinary storage path. With multiple relations, exactly one bare endpoint, no condition filter and a batch-capable adapter, the engine can send the relation set to `findTuplesBatch`. Otherwise it loads rows matching the remaining filters and filters multiple relations locally. This can load the entire table without an endpoint. Multiple distinct relations always paginate in memory. For example, `authz.listTuples({ object: doc, relation: ["owner", "editor"] })` selects either role. Stable sort order cannot prevent page drift during writes. Deep offsets can be costly. Use a snapshot or a storage-specific cursor for consistent exports.

## 4. Inspect the read path and indexes

Direct checks are anchored on an object. They should avoid loading every unrelated grant held by the actor. Membership and parent lookups use subject and relation. Shared ranges are read once per reader. When the installed adapter implements [`findTuplesBatch`](CUSTOM-ADAPTERS.md#batch-lookups), compatible lookups can use bounded sets of IDs and filter relations. Different types, later graph levels and unsupported adapters can still produce multiple reads. Preserve batch support on transaction clients, decorators and snapshot readers.

```prisma
@@unique([subjectType, subjectId, relation, objectType, objectId])
@@index([objectType, objectId, relation])
@@index([relation, id])
```

The unique key also supports its leading subject columns. The object index serves reverse lookups. The relation index helps selective relation reads and ordered pages. The optional catalog's `@@unique([tenant, key])` also serves tenant lists. Check plans before adding a shorter prefix index. Extra indexes cost space and write time. Preserve tuple identity and the reverse lookup path.

Run representative **read-only** plans on development or staging data. Adapt identifiers to your mapping. PostgreSQL example for a document page and a membership lookup follows.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT * FROM "PolizyTuple"
WHERE "objectType" = 'document' AND "objectId" IN ('doc1', 'doc2')
  AND "relation" IN ('viewer', 'editor', 'owner')
ORDER BY "id";

EXPLAIN (ANALYZE, BUFFERS)
SELECT * FROM "PolizyTuple"
WHERE "subjectType" = 'user' AND "subjectId" = 'alice'
  AND "relation" = 'member'
ORDER BY "id";
```

Compare actual rows, rows discarded, sort or spill costs and buffer reads. A sequential scan can be reasonable on a tiny table or a common relation. A selective index cannot fix returning an entire large audience. Use a shared group for users with identical access lifecycles and hierarchy links for actual inheritance. Copying grants to users as a shortcut can keep access alive after membership revocation.

## 5. Price preload and snapshots separately

Start with on-demand reads. `preload: true` loads **all tuples visible to the adapter** via `findTuples({})` and builds indexes in process. A small page, tenant ID in an object, or check context does not restrict visibility. Try preload when a tenant-scoped store fits in memory at peak concurrency and round trips dominate. Include transfer, decoding and indexing in the measurement.

Default reads may span different database states. `consistency: "strong"` uses optional `withSnapshot` and otherwise falls back to live reads. For a root PostgreSQL Prisma client configure `snapshotIsolationLevel: "RepeatableRead"`. For transaction-local row-level security or uncommitted data use `PrismaAdapter(tx)` and `PrismaRoleCatalog(tx)` inside the same transaction. Its isolation level governs every read. At `READ COMMITTED` successive statements can differ. Avoid unrelated I/O inside a transaction. See [Prisma transactions](PRISMA-ADAPTER.md#transactions).

## 6. Bound writes and maintenance

```ts
// users is one bounded input batch of independent grants.
await authz.allowMany(
  users.map(who => ({ who, toBe: "viewer" as const, onWhat: doc })),
);
```

Use `allowMany` to validate all grants before the write. Keep batches within database bind limits and the transaction budget. Separate calls can commit independently. Bind all changes to the same transaction when atomicity matters. A repeated triple updates its condition only if supplied. Preserve existing restrictions when extending a time window. Supplying a new condition replaces the whole prior condition. Benchmark explicit replacements separately. Replaying a condition can still require an upsert for each existing Prisma key, even if the values are identical.

Use one exact `disallowAllMatching` filter for a set with identical revocation criteria. With `who`, `onWhat` matches the object. Without `who`, it matches either endpoint. Check that this matches the intended scope, especially with group and hierarchy links.

Expired tuples already fail checks. If retention rules permit cleanup, prefer a database maintenance job with a bounded, indexed expiry scan and a guarded delete that rechecks the **current** expiry. Consider a typed expiry projection maintained atomically with the original condition for frequent sweeps. Avoid loading the entire table, offset paging while deleting, or revoking a renewed grant based on an earlier scan. See [time-limited access](../../polizy-patterns/references/TIME-LIMITED.md#expired-permission-cleanup).

## 7. Verify the change

- Compare behavior with individual checks under the same graph, context and time window. Include direct and inherited allows, denials, revocation, wildcard subjects, conditional memberships, field inheritance and separate tenants.
- Record adapter calls **and** actual SQL statements, transferred rows, p50/p95, pool waits and peak memory. Compare one and many requests, warm and cold. Keep logs free of user IDs and predicates.
- Grow unrelated rows separately from fan-out, depth and page size. Include a user with many unrelated grants and an object with many links. A single read can move more data than several targeted reads.
- Validate custom adapters with `polizy/storage-tests` and compare batch results against individual lookups. Add query-count or rows-read tests for your hot route. In a built checkout run `pnpm --filter example-scale-benchmark queries` to count statements and returned rows on PGlite, then `pnpm --filter example-scale-benchmark bench small throw` for timing with the library's default depth mode. Repeat on your actual database.
