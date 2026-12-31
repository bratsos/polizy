# Example Postgres adapter

The three browser demos share [one PGlite adapter](./pglite-adapter.ts).
This private workspace package illustrates a custom storage implementation.
Applications using a server should enforce authorization on the server, even
when the UI also evaluates permissions.

## Query design

- The unique tuple key starts with subject type, ID and relation. It already
  supports forward traversal and idempotent grants. The reverse index starts
  with object type, ID and relation. With one endpoint and the relation fixed,
  the opposite endpoint is unique, so these projections need no `DISTINCT`.
- `findTuplesBatch` uses typed array parameters for many IDs of the same type.
  Optional relations restrict overfetch. It preserves tuple IDs, conditions
  and stable order within each range. Empty ID or relation sets do no I/O.
- A relation index ending in `created_at, id` serves wildcard or field
  traversals and ordered relation pages. On the 82,992-row benchmark after
  `ANALYZE`, a ten-row `parent` page touched 7 shared blocks with this index
  versus 911 without it. The index costs storage and write work. Check your
  own distribution with `EXPLAIN (ANALYZE, BUFFERS)` on representative reads.
- Unfiltered preload still reads and sorts the whole table. Keep it limited to
  a small store like the document demo. The matrix scopes reads to its tenant.
- Writes use a JSON parameter per 1,000 unique grants. PostgreSQL cannot touch
  one row twice in a single upsert. The adapter retrieves the first result per
  key, applies final replacements together and reconstructs intermediate
  results in caller order. Re-grants omitting the condition preserve it. The
  adapter opens a transaction when multiple statements are needed or uses the
  supplied transaction.
- Strong reads use a read-only transaction on PGlite's single connection.
  Use only the provided reader in the callback. An unrelated query against
  the outer database would wait for that connection. Keep the callback short.

Build the library before running the shared adapter contract suite and
example-specific regression tests from the repository root.

```bash
pnpm build
node --test examples/pglite-adapters.test.ts examples/pglite-storage/*.test.ts
pnpm --filter example-scale-benchmark queries
```
