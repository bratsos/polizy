---
title: Listing & Debugging
sidebar_position: 10
---

# Listing & Debugging

Building a secure application requires more than just checking permissions at runtime. You also need to:
1. **List resources**: Render grids or pages containing only the objects a user can view or edit.
2. **Audit permissions**: Determine which users have access to a specific object.
3. **Debug issues**: Diagnose exactly why a check passed or failed (e.g. tracing which group membership or parent folder inherited the permission).
4. **Inspect tuples**: Retrieve the raw facts stored in your database.

Without field-level types, listings follow the reachable graph. With field-level types, the engine gathers candidates and verifies them individually. If an object listing reaches a field-enabled parent, it can read all links for each hierarchy relation once to find children linked through fields.

:::note[How Checks Resolve]

To understand how polizy searches relationship paths to compute these results, read **[How Checks Resolve](../core-concepts/how-checks-resolve.md)**.

:::

## 1. Listing Accessible Objects (`listAccessibleObjects`)

To show a user a list of resources they have permission to interact with, use `listAccessibleObjects`. Actions with no granting relations are excluded. If a child is linked to `doc1#title`, a grant on `doc1` can make the child appear when the schema enables fields and propagates that action.

```ts
const { accessible } = await authz.listAccessibleObjects({
  who: { type: "user", id: "alice" },
  ofType: "document",
  
  // Optional filters & pagination
  canThey: "view", // Filter by a specific action (e.g. view or edit)
  limit: 20,
  offset: 0,
});

console.log(accessible);
/*
Output:
[
  { 
    object: { type: "document", id: "doc1" }, 
    actions: ["view", "edit"], 
    parent: { type: "folder", id: "fA" } 
  },
  ...
]
*/
```

---

## 2. Listing Authorized Subjects (`listSubjects`)

If you need to know who has access to a particular resource (for example, to display a list of members with access to a document), use `listSubjects`. The search follows grants and nested memberships. If it reaches a group through a shorter path later, it can still include members within the depth budget, regardless of link order.

With `maxDepthBehavior: "throw"` (the default), `listSubjects`, `countSubjects` and `someoneCan` can raise `MaxDepthExceededError` when a valid parent path leads to a new ancestor beyond the depth limit. A cycle back to an already visited object and action does not count as truncation. In `"deny"` mode, results are limited to paths within the depth budget.

Both graph listings apply `limit` and `offset` after resolving and ordering matches. Repeating the listing for each page repeats graph work. For rows already selected by your application, [batch checks on a bounded page](../performance/overview.md#batch-at-the-request-boundary). Reuse `accessible[i].actions` when the listing already supplied the actions.

```ts
const subjects = await authz.listSubjects({
  canThey: "view",
  onWhat: { type: "document", id: "doc1" },
  ofType: "user", // Optional: filter subjects to a specific type
  
  // Optional pagination
  limit: 20,
  offset: 0,
});

console.log(subjects);
// Output: [ { type: "user", id: "alice" }, { type: "user", id: "bob" } ]
```

---

## 3. Existence & Counts (`someoneCan`, `countSubjects`, `countAccessibleObjects`)

Often you don't need the full list — just a yes/no or a number. `someoneCan` returns a boolean and can stop at a qualifying subject. Field-enabled schemas may still need to verify candidates. The methods `countSubjects` / `countAccessibleObjects` return the size of the same sets `listSubjects` / `listAccessibleObjects` would return. A wildcard grant (`everyone(type)`) counts as a single entry.

:::note[Counts are Unpaginated]

The count APIs (`countSubjects` and `countAccessibleObjects`) always count the complete **unpaginated** matching set, ignoring any `limit` and `offset` settings.

:::

```ts
// Is this document shared with any user?
const isShared = await authz.someoneCan({
  canThey: "view",
  onWhat: { type: "document", id: "doc1" },
  ofType: "user", // optional — same filters as listSubjects
});

// How many user entries can view it?
const viewerCount = await authz.countSubjects({
  ofType: "user",
  canThey: "view",
  onWhat: { type: "document", id: "doc1" },
});

// How many documents can Alice open?
const docCount = await authz.countAccessibleObjects({
  who: { type: "user", id: "alice" },
  ofType: "document",
});
```

:::tip[Large or remote stores & Read Scopes]

`listSubjects`, `listAccessibleObjects`, `someoneCan`, the counts, and `checkMany` all accept `preload: true`, which fetches the tuple set in one read and resolves in memory. This loads every visible tuple, even for a small page. Measure memory and transfer cost before enabling it.

When executing queries inside a `withReadScope` block, the scope provides access to the following operations: `check`, `checkMany`, `explain`, `listAccessibleObjects`, `listSubjects` (with pagination), `someoneCan`, `countSubjects`, and `countAccessibleObjects`. Raw storage actions like `listTuples` are not part of read scopes. See **[Read Scopes](../performance/read-scopes.md)**.

:::

---

## 4. Explaining Permission Decisions (`explain`)

When a user complains that they can't access a resource, or you need to verify why a check succeeded, use `explain()`. It returns a detailed graph trace showing the path of the authorized permission.

:::note[Fail-Soft on Max Depth]

Unlike runtime validation checks (like `check()` or `checkOrThrow()`) which throw a `MaxDepthExceededError` when exceeding search depth limits under `maxDepthBehavior: "throw"`, the `explain()` API is diagnostic and **fails soft**. Past the depth cap, it will simply return `{ allowed: false, via: null }` rather than throwing.

:::

```ts
const explanation = await authz.explain({
  who: { type: "user", id: "carol" },
  canThey: "view",
  onWhat: { type: "document", id: "doc1" },
  
  // Optional: pass attributes if checking conditional grants
  context: {
    user: { tier: "premium" }
  }
});

console.log(explanation);
/*
Output:
{
  allowed: true,
  via: {
    kind: "group",
    relation: "member",
    through: { type: "team", id: "alpha" },
    tuple: {
      id: "1",
      subject: { type: "user", id: "carol" },
      relation: "member",
      object: { type: "team", id: "alpha" }
    },
    via: {
      kind: "direct",
      relation: "viewer",
      tuple: {
        id: "2",
        subject: { type: "team", id: "alpha" },
        relation: "viewer",
        object: { type: "document", id: "doc1" }
      }
    }
  }
}
*/
```

Every `direct`, `wildcard`, `group`, and `hierarchy` node in `via` carries a `tuple: StoredTuple` field (`field` nodes have `base` and `via`, with no `tuple`):

* `direct`: the grant tuple that matched.
* `wildcard`: the `everyone(type)` grant tuple that matched.
* `group`: the membership tuple (`subject -> group`) that was followed.
* `hierarchy`: the parent-link tuple (`child -> parent`) that was followed.

`tuple.id` is the stored row ID from the adapter (the in-memory adapter numbers rows `"1"`, `"2"`, …; Prisma uses cuids). A tuple supplied via `contextualTuples` has the synthetic ID `ctx:<index>`, its 0-based position in that array (`ctx:0`, `ctx:1`, …), and is not in storage.

---

## 5. Retrieving Raw Tuples (`listTuples`)

If you want to view, export, or audit raw unexpanded relations exactly as they are stored in the database, use `listTuples`. You can filter by subject, relation, or object, and paginate the results.

```ts
const tuples = await authz.listTuples(
  // Filter criteria
  { 
    subject: { type: "user", id: "alice" } 
  },
  // Pagination options
  { 
    limit: 50, 
    offset: 0 
  }
);

console.log(tuples);
/*
Output:
[
  { 
    subject: { type: "user", id: "alice" }, 
    relation: "viewer", 
    object: { type: "document", id: "doc1" } 
  },
  ...
]
*/
```

To inspect several relations together, pass an array. For example, this fetches direct grants for either relation on one document.

```ts
const grants = await authz.listTuples({
  object: { type: "document", id: "doc1" },
  relation: ["owner", "editor"],
});
```

For raw `authz.listTuples`, a string `relation` or no relation delegates pagination to `findTuples`. A relation array matches **any** listed relation. An empty array matches nothing and a single distinct relation uses the ordinary storage path. With multiple relations, exactly one bare endpoint, no condition filter and a batch-capable adapter, the engine can send the relation set to `findTuplesBatch`. Otherwise it loads rows matching the remaining filters and filters multiple relations locally. This can load the entire table without an endpoint. Multiple distinct relations always paginate in memory. Use one selective scalar relation for large paginated audits where practical. Raw rows can include expired grants and omit inherited access.
