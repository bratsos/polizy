---
title: Performance
sidebar_position: 1
---

# Performance

Start with the question your application needs to answer. Listing every accessible object to render a button on one document can turn an indexed check into a traversal of a whole organization.

| Question | Use | Work to expect |
| --- | --- | --- |
| Can this actor perform one action? | `check` or `checkOrThrow` | Walk paths to a grant, or exhaust the relevant paths on denial. |
| Which rows or fields on this page are visible? | `checkMany` | Share matching reads across one batch. Results follow input order. |
| Does an eligible subject exist? | `someoneCan` | Can stop early. Field-enabled schemas can require candidate verification. |
| Who can access this object? Which objects are accessible? | `listSubjects` or `listAccessibleObjects` | Traverse the graph and return a sorted page. |
| How many match? | `countSubjects` or `countAccessibleObjects` | Resolve the unpaginated set. A wildcard subject counts as one entry. |
| Which raw grants exist? | `listTuples(filter, { limit, offset })` | Ordinary filters and pagination go to storage. Multiple distinct relations paginate in memory. Rows may include expired grants. |
| Which capabilities belong to roles on this tenant? | `roles.permissionMatrix(tenant)` | One tenant tuple lookup plus a catalog lookup if configured. Reuse the result for the whole grid. |

## Batch at the request boundary

Read a bounded page from your application database in the desired order. Select only the columns needed to check access. Pass bare identifiers and trusted context to polizy. Fetch details for allowed IDs together, applying the same tenant filter.

```ts
// rows is a bounded server-side page of { id }, already scoped to the tenant.
const visible = await authz.checkMany(
  rows.map(({ id }) => ({
    who,
    canThey: "view" as const,
    onWhat: { type: "document" as const, id },
    context,
  })),
);
const ids = rows.filter((_, i) => visible[i]).map(row => row.id);
```

Avoid a separate `check` or HTTP call per row, even in `Promise.all`. `checkMany` shares one reader. Compatible reads can use the adapter's optional [batch lookup](../storage/custom-adapter.md#batch-lookups). Distinct types, relations and later steps in the graph can still require multiple statements. A filtered page can be short. For application pagination, advance the cursor past the last candidate examined, including denied rows. Bound the work per request even on sparse pages. Use opaque cursors if candidate IDs are private.

When polizy discovers objects for you, reuse the returned `actions` for each row. Both graph listings apply `limit` and `offset` **after** resolving matches. A small page limits the response, but graph work can still be large. For raw audits, page a selective [`listTuples` query](../guides/listing-and-debugging.md). Concurrent changes can shift offsets between calls.

For independent grants, call `allowMany` with a bounded array. This validates the batch before handing it to storage. SQL statement count depends on the adapter and stored grants. Separate batches can commit independently. For one atomic change spanning several operations, bind storage and any role catalog to the [same transaction](../storage/prisma.md).

## What determines the cost

- Direct lookups target the checked object. Group memberships and parent links use subject and relation. A user owning many unrelated documents need not load them to check one. Batch readers can restrict direct checks to granting relations, avoiding unrelated links such as children pointing to the same parent. A fallback adapter can still return the whole object range. Large audiences, nested memberships and denials can cost many reads or transfer many tuples.
- Model a genuinely shared audience with one group grant plus reusable memberships. Use hierarchy links for actual inheritance. Copying an inherited grant onto a user changes how revocation works.
- Without field-level types, listings follow reachable grants, groups and hierarchy links. Wildcard expansion can require a relation-wide lookup. With field-level types the engine gathers and verifies candidates and may read a hierarchy relation to discover links through fields. Test both shapes if you enable fields.
- [Read scopes](./read-scopes.md) share overlapping reads across different operations. Start a fresh scope after writes. [Snapshot consistency](./consistency.md) depends on adapter support and transaction isolation.
- Leave `preload` off initially. It reads **every visible tuple** and builds indexes in memory. Test it for a bounded tenant store when many reads would otherwise cross a slow connection. Include transfer time, heap use and concurrent requests in the comparison.

## Measure the actual store

Record database statements per request, returned row counts, pool wait, peak memory and p50/p95 latency. Test a direct allow, inherited allow, denial, wide object, prolific subject and a full page. Vary unrelated table size separately from the number of reachable links. Compare SQL plans for subject, object and relation filters using representative data. See [index design](../storage/adapter-reference.md#key-specifications).

Run the [scale benchmark](../demos/scale-benchmark.mdx) locally from the repository after building the library. The `queries` command counts statements and returned rows separately from the timing suite. Returned rows can differ from the number scanned by the database.

```bash
pnpm --filter example-scale-benchmark queries
pnpm --filter example-scale-benchmark bench small
pnpm --filter example-scale-benchmark bench small throw
```

The benchmark uses in-process PGlite and defaults to `maxDepthBehavior: "deny"`. The third command measures the library default, `"throw"`. Repeat the same workload on your adapter and deployment topology before choosing a batch size or enabling preload.
