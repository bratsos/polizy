# Polizy scale benchmark

Run permission checks, batches and listings on real Postgres in WebAssembly
([PGlite](https://pglite.dev/)). Both the browser and headless suite use the
[same SQL adapter](../pglite-storage/pglite-adapter.ts) and an in-memory
database. Network, connection pool and IndexedDB costs are outside these timings.

## Run

From the repository root, use the workspace's Node and pnpm versions.

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm --filter example-scale-benchmark queries
pnpm --filter example-scale-benchmark bench small
pnpm --filter example-scale-benchmark bench medium
pnpm --filter example-scale-benchmark bench large
pnpm --filter example-scale-benchmark dev
```

Open http://localhost:3003, select the size, generate the dataset, then run the
suite. The broad-list case is optional in the browser and enabled at small scale
on the CLI. The default depth mode in this benchmark is `deny`. To compare with
the library default, run `pnpm --filter example-scale-benchmark bench small throw`.

## Workload

- Folders form a tree of branching factor four. Each document has a parent and
  30% have a direct owner.
- Users join teams. Teams nest under ten root teams, and each team views a folder.
- The auditor belongs only to a department team. Its folder contains 300, 1,000
  or 2,000 documents. A check on one such document needs only the granting
  relations of its folder. Listing descendants requires the child links too.
- `user-0` can reach the whole tree. The broad-list result includes both the
  department documents and the rest of the tree.

Generation uses parameterized bulk inserts inside one transaction, checks tuple
uniqueness, and refreshes planner statistics with `ANALYZE` before measurements.
The timing suite warms each operation once and reports per-call or per-batch
latency. Batch throughput counts individual decisions per second. A few list
iterations give a useful smoke test but a noisy estimate of tail latency.

## Read costs

`queries` runs each operation once per preset and counts live SQL statements
and returned rows at the PGlite boundary. Counts exclude seeding. The following
sample uses batched, relation-filtered reads on an **82,992-tuple** fixture
(Node 24, PGlite 0.4.6, `deny`). Returned rows count repeated transfers. Inspect
query plans to see how many rows PostgreSQL scans internally.

| Operation | Result | SQL statements | Rows returned |
|---|---|---:|---:|
| Allow check | true | 5 | 3 |
| Deny check | false | 3 | 1 |
| Explain allow | true | 5 | 3 |
| `checkMany` | 300 allowed | 17 | 1,193 |
| `listSubjects` | 2,902 subjects | 21 | 3,104 |
| `listAccessibleObjects` | 2,000 documents | 20 | 4,002 |

Compare the decisions and cardinalities before comparing performance. Vary
graph depth, group size, grants per object and the share of accessible objects.
A short indexed check can still transfer too many rows when a hot object has
many unrelated relations. Larger frontiers can require multiple batches.

Prefer `checkMany` for a finite set of decisions. Use
`authz.withReadScope(callback)` for different reads sharing one operation.
The preload comparisons pay for reading and indexing the **entire** tuple table
each time. Try `authz.withReadScope(callback, { preload: true })` only for a
bounded working set with a measured benefit. Test the actual deployment with
its own data distribution, round-trip latency and memory limits.
