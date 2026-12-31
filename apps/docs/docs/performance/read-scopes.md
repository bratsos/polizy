---
title: Read Scopes & Batching
sidebar_position: 2
---

# Read Scopes & Batching

Use `checkMany` for one list of questions and `withReadScope` to share a reader across different operations in a request. Keep all calls inside the callback and await them before it returns.

## Combining Checks with `withReadScope`

```ts
const view = await authz.withReadScope(async (scope) => {
  const who = { type: "user", id: "alice" } as const;
  const requests = rows.map(({ id }) => ({
    who, canThey: "edit" as const, onWhat: { type: "document" as const, id },
  }));
  const editable = await scope.checkMany(requests);
  // Optional detail for a selected row in an authorized admin view.
  const selected = requests.find(r => r.onWhat.id === selectedId);
  const reason = selected ? await scope.explain(selected) : undefined;
  return { editable, reason };
});
```

Use a bounded page of rows. Keep the reader local to one request and tenant. Calls on the outer `authz` instance create independent operations, even inside the callback. Storage can still receive new queries when later calls touch other ranges.

### Shared Reader Behavior & Read Options

Inside the callback, the following scope methods share the same reader:
*   `scope.check`
*   `scope.checkMany`
*   `scope.explain`
*   `scope.listAccessibleObjects`
*   `scope.listSubjects` (supporting `limit` and `offset` pagination)
*   `scope.someoneCan`
*   `scope.countSubjects`
*   `scope.countAccessibleObjects`

*(Note: `listTuples` is deliberately absent from the read scope interface, as it performs raw storage reads instead of engine-based queries).*

Operations in the same scope reuse matching tuple reads. Polizy distinguishes type and ID pairs even when they contain separators. It also keeps different object metadata separate. A check with different context can reuse the tuples and still reach a different decision.

Start a new scope after a write. Caching a final decision by subject and object alone can return stale access after a revocation, a membership change or the end of a grant's time window.

:::important[No Per-Operation Read Options]

Within a read scope, the scope operations deliberately accept **no** read options of their own (such as `consistency`, `contextualTuples`, or `preload`). Instead, they are carried scope-wide by the scope's single shared reader. You must pass these options directly to the `withReadScope` call:

```ts
const result = await authz.withReadScope(async (scope) => {
  // Individual calls here take NO read options in their arguments
  const docs = await scope.listAccessibleObjects({
    who: { type: "user", id: "alice" },
    ofType: "document",
  });
  return docs;
}, {
  consistency: "strong",
  contextualTuples: [
    {
      subject: { type: "user", id: "alice" },
      relation: "viewer",
      object: { type: "document", id: "doc1" },
    }
  ],
});
```

:::

---

## Optimizing with Preloading

Start with on-demand reads. `{ preload: true }` issues one `findTuples({})` for **every tuple visible to the adapter**, then builds in-memory indexes. It sees the whole shared table unless the storage layer restricts visibility. A small page, `ofType`, a tenant ID in a role or a condition in `context` does not restrict that read.

Benchmark both modes when the visible data fits comfortably in memory at peak concurrency and your operation touches much of it. Include decoding and indexing cost. Keep external I/O out of a strong scope to avoid holding a database connection unnecessarily.

## Batching with `checkMany`

The batch shares tuple reads, including matching parent and group lookups. Each request can include its own `context`. Put `contextualTuples`, `preload` and `consistency` in the second argument to `authz.checkMany` for the entire batch, or on the scope itself when using `scope.checkMany`.

```ts
const results = await authz.checkMany([
  { who: { type: "user", id: "alice" }, canThey: "view", onWhat: { type: "document", id: "doc1" } },
  { who: { type: "user", id: "alice" }, canThey: "edit", onWhat: { type: "document", id: "doc2" } },
  { who: { type: "user", id: "alice" }, canThey: "delete", onWhat: { type: "document", id: "doc3" } },
]);
// One boolean per question, in input order.
```
