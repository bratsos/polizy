# polizy benchmark

A small, self-contained benchmark for the authorization engine. It runs entirely
against the current package — no network, no published install — so it's safe in
CI and reproducible.

```bash
pnpm bench                      # all workloads, table
pnpm bench -- --json            # machine-readable
pnpm bench -- --workload=explain-deny
pnpm bench -- --quick           # one small size per workload (fast smoke)
```

(With pnpm, flags after the script name need `--`, e.g. `pnpm bench -- --json`.)

## What it measures

The harness counts `findTuples`, `findSubjects` and `findObjects` calls through a
proxy without the optional `findTuplesBatch` hook. Use **reads** to track repeated
work and cache reuse for single-key lookups. **Median ms** measures warmed iterations
on the in-memory adapter. Timings depend on CPU, garbage collection and workload.
The proxy has no SQL connection.

For actual SQL counts and returned rows, use the PGlite [scale benchmark](../../../examples/scale-benchmark/README.md).
For PostgreSQL query plans, [plans.sql](plans.sql) uses temporary tables and rolls
back all the fixtures. Run these from the repository root with an isolated test
database for the PostgreSQL command.

```bash
pnpm build
pnpm --filter example-scale-benchmark queries
psql -X "$POLIZY_TEST_POSTGRES_URL" -v ON_ERROR_STOP=1 -f packages/polizy/bench/plans.sql
```

## Workloads

| workload | what it exercises |
|---|---|
| `page-load` | `listAccessibleObjects` over a folder of N documents (hierarchy inheritance) |
| `check-many` | `checkMany` over N documents in a folder (a list endpoint) |
| `list-subjects` | reverse expansion of N users reaching a doc via a team |
| `nested-groups` | a single `check` through a deep transitive group chain |
| `deep-hierarchy` | a single `check` through a deep parent chain |
| `explain-deny` | `explain` on a deny answer in a diamond group graph (2^depth paths) — shows the stable-negative memo keeping reads polynomial where a naive walk is exponential |

## Interpreting a run

Keep the adapter capabilities, fixture size and depth options fixed when measuring
a query change. Verify matching decisions first. Track CPU time separately from
storage calls, SQL statements and transferred rows.
