---
name: polizy-troubleshooting
description: Debug and fix polizy authorization issues. Use when permission checks fail unexpectedly, queries are slow, storage calls multiply, errors occur, or authorization behavior is confusing. Covers check algorithm, common issues, and anti-patterns.
license: MIT
metadata:
  author: bratsos
  version: "0.9.0"
  repository: https://github.com/bratsos/polizy
---

# Polizy Troubleshooting

For slow calls or N+1 queries, start with the [performance playbook](../polizy-storage/references/PERFORMANCE.md). Measure actual statements and rows for one item and a page. For unexpected decisions, start with `explain` and the same trusted context.

## When to Apply

- User says "permission check not working"
- User says "user can't access X but should"
- Error messages from polizy
- User confused about why authorization behaves a certain way
- `check()` returns `false` unexpectedly
- `check()` throws `MaxDepthExceededError`
- `addMember`/`setParent` throws "multiple group/hierarchy relations"
- A temporary grant seems to have replaced a standing one

## First Move: Use `explain()`

Before tracing tuples by hand, ask the engine. `explain()` returns the exact path
that produced (or failed to produce) the decision:

```typescript
const why = await authz.explain({ who: alice, canThey: "edit", onWhat: doc });
// { allowed: true, via: { kind: "group", relation: "member",
//     through: { type: "team", id: "alpha" }, via: { kind: "direct", relation: "editor" } } }

// Denied?
// { allowed: false, via: null }  → no granting path exists
```

`via` is a nested node whose `kind` is one of `direct`, `wildcard`, `group`,
`hierarchy`, or `field`. If `allowed` is `false`, no path exists — the rest of
this skill explains why a path you *expected* doesn't exist.

## Quick Diagnosis Flowchart

```
check() returns false unexpectedly
         │
         ▼
Is the relation in actionToRelations?
    │           │
   NO           YES
    │            │
    ▼            ▼
ADD IT      Is there a group relation?
             │           │
            NO           YES
             │            │
             ▼            ▼
    (Direct check)    Is user in group?
             │            │
             ▼           NO → Check addMember()
    Is tuple           YES
    present?            │
       │                ▼
      NO              Does group have permission?
       │                │
       ▼               NO → Check group's allow()
    Add with          YES
    allow()            │
                       ▼
              Hierarchy + condition?
                       │
                       ▼
       (depth exceeded → MaxDepthExceededError thrown,
        not a silent false — see Common Issue 5)
```

> Run `explain()` first — it pinpoints the missing edge faster than walking this
> tree by hand. The flowchart is the manual fallback.

## Common Issues

### 1. Relation Not Mapped to Action

**Symptom:** `check()` returns `false` even with permission granted.

```typescript
// Schema
actionToRelations: {
  view: ["viewer"],  // "editor" missing!
  edit: ["editor"],
}

// Grant
await authz.allow({ who: alice, toBe: "editor", onWhat: doc });

// Check
await authz.check({ who: alice, canThey: "view", onWhat: doc }); // false!
```

**Fix:** Add relation to action's array:

```typescript
actionToRelations: {
  view: ["viewer", "editor"],  // Now editors can view
  edit: ["editor"],
}
```

### 2. Missing Group Relation

**Symptom:** `addMember()` throws `SchemaError`.

```typescript
// Schema missing group type
relations: {
  viewer: { type: "direct" },
}

await authz.addMember({ member: alice, group: team });
// SchemaError: Schema does not define any relation with type 'group'.
```

**Fix:** Add group relation:

```typescript
relations: {
  viewer: { type: "direct" },
  member: { type: "group" },  // Add this
}
```

### 2b. Ambiguous Group / Hierarchy Relation

**Symptom:** `addMember()`/`setParent()` throws when there are multiple eligible group or hierarchy relations and no default is set.

```typescript
relations: {
  member: { type: "group" },
  orgMember: { type: "group" },  // two group relations
}

await authz.addMember({ member: alice, group: team });
// SchemaError: Schema declares multiple 'group' relations (member, orgMember);
//              specify which via 'as'.
```

**Fix:** Pass `as` or configure `defaultGroupRelation` or `defaultHierarchyRelation`. Otherwise polizy infers a single eligible relation.

```typescript
await authz.addMember({ member: alice, group: team, as: "member" });
await authz.setParent({ child: doc, parent: folder, as: "folderParent" });
```

### 3. Missing Hierarchy Propagation

**Symptom:** Parent permission doesn't flow to children.

```typescript
// Schema
relations: {
  parent: { type: "hierarchy" },
  viewer: { type: "direct" },
},
// Missing hierarchyPropagation!

await authz.setParent({ child: doc, parent: folder });
await authz.allow({ who: alice, toBe: "viewer", onWhat: folder });
await authz.check({ who: alice, canThey: "view", onWhat: doc }); // false!
```

**Fix:** Add `hierarchyPropagation`:

```typescript
hierarchyPropagation: {
  view: ["view"],  // Now view propagates
}
```

### 4. User Not in Group

**Symptom:** Group has permission but user can't access.

**Debug:**

```typescript
// Check group membership
const memberships = await authz.listTuples({
  subject: { type: "user", id: "alice" },
  relation: "member",
});
console.log("Alice's groups:", memberships);
```

**Fix:** Add user to group:

```typescript
await authz.addMember({ member: alice, group: team });
```

### 5. Max Depth Exceeded

**Symptom:** `check()` **throws** `MaxDepthExceededError` on a deep group or
hierarchy chain.

The defaults are `maxDepthBehavior: "throw"` and `defaultCheckDepth: 20`.
Inspect cycles and deeply nested groups before increasing the limit.

**Inspect the failure:**

```typescript
try {
  await authz.check({ who: alice, canThey: "view", onWhat: doc });
} catch (error) {
  if (error instanceof MaxDepthExceededError) {
    console.log("Depth:", error.depth);     // where it bailed
    console.log("Subject:", error.subject);
    console.log("Action:", error.action);
    console.log("Object:", error.object);
  }
}
```

**Fix (pick one):**

```typescript
// a) The chain is legitimately long — raise the limit.
const authz = new AuthSystem({ storage, schema, defaultCheckDepth: 40 });

// b) Deny paths that exceed the depth limit.
const authz = new AuthSystem({ storage, schema, maxDepthBehavior: "deny" });

// c) Best: flatten the data so chains stay short (2-3 hops).
```

### 6. Time-Based Condition Not Valid

**Symptom:** Permission granted with `when` but check fails.

**Debug:**

```typescript
const tuples = await authz.listTuples({
  subject: alice,
  object: doc,
});

for (const tuple of tuples) {
  console.log("Condition:", tuple.condition);
  if (tuple.condition?.validSince) {
    console.log("Starts:", tuple.condition.validSince);
  }
  if (tuple.condition?.validUntil) {
    console.log("Expires:", tuple.condition.validUntil);
  }
}
```

**Common causes:**
- `validSince` is in the future
- `validUntil` is in the past
- The grant carries `attributes` predicates but you didn't pass a matching
  `context` to `check()` — a missing/mismatched context value fails closed (denies).
  See COMMON-ISSUES Issue 11.

> Prisma revives condition dates on read. Check stored timestamps and time zones. An invalid date makes the grant ineffective.

### 7. Temporary Grant Replaced a Standing Grant

**Symptom:** You granted a permanent `viewer`, then later granted a time-boxed
`viewer` with `when`. When the time box expires, the user loses access entirely.

**Cause:** `allow()` is idempotent on `(subject, relation, object)`.
Re-granting the *same* triple updates its condition instead of adding a second
tuple — the temporary `when` overwrote the standing grant.

**Fix:** Use **distinct relations** for temporary vs standing access.

```typescript
// Standing access (no condition)
await authz.allow({ who: alice, toBe: "viewer", onWhat: doc });

// Temporary access on a SEPARATE relation
await authz.allow({ who: alice, toBe: "temp_viewer", onWhat: doc,
  when: { validUntil: in1Hour } });

// Both map to the view action:
// actionToRelations: { view: ["viewer", "temp_viewer", "editor", "owner"] }
```

When `temp_viewer` expires, the standing `viewer` tuple is untouched.

### 8. Runtime Roles

Issues specific to `withRoleScaffold` + `RoleRegistry` (runtime custom roles).
Roles are pure tuples — `user --assignee(group)--> role --cap_<action>(direct)-->
resource` — so the same `check()`/`explain()` diagnostics above apply. The
scaffold adds a reserved `assignee` group relation and one `cap_<action>` direct
relation per grantable action.

| Symptom | Cause | Fix |
|---------|-------|-----|
| `addMember` reports multiple group relations | Check for multiple eligible groups. The scaffold excludes `assignee` from inference and `RoleRegistry` passes it explicitly. | Pass `as` or set `defaultGroupRelation` for the ordinary group. |
| A custom role grants nothing | A per-resource action needs `hierarchyPropagation` **and** the resource parented to the tenant for the workspace-scoped `cap_<action>` to flow down; otherwise the cap sits only on the tenant/workspace object | Add `hierarchyPropagation` for the action and `setParent` the resource under the tenant, **or** `check()` the tenant/workspace object directly. Also confirm the role NAME has no typo — an unknown role resolves to a role with no caps and fails closed |
| Slow listings | A page can still traverse a large graph. Fields can require candidate verification and wildcards can broaden reads. | For known IDs, use `checkMany`. Verify both index directions. Benchmark preload only if all visible tuples fit comfortably. |
| One SQL call per row | Independent checks or a wrapper missing batch support | Use `checkMany` and expose optional `findTuplesBatch` on storage and snapshot readers. |
| Slow `check()` or `explain()` | A custom adapter may be dropping filters, or the resource may have a large audience. | Check that grant reads use object and relation filters and membership reads use subject and group relations. Consider a shared group when grants and revocations follow group membership. |

> `explain()` works through roles too: a granting path surfaces the
> `assignee` group hop into the role, then the `cap_<action>` edge (direct or via
> `hierarchy`). If `allowed` is `false`, the role is missing the cap, the user
> isn't assigned, or the resource isn't parented to the tenant. The engine never
> reads the role catalog — capabilities and assignments are tuples in the
> `StorageAdapter`. See
> [polizy-patterns/references/RUNTIME-ROLES.md](../polizy-patterns/references/RUNTIME-ROLES.md).

## Debugging Techniques

### 1. Inspect a bounded page

```typescript
const memberships = await authz.listTuples(
  { subject: { type: "user", id: "alice" }, relation: "member" },
  { limit: 50, offset: 0 },
);
const grants = await authz.listTuples(
  { object: { type: "document", id: "doc1" }, relation: "viewer" },
  { limit: 50, offset: 0 },
);
```

These are raw rows. Check conditions, other relations and additional pages before drawing conclusions. To follow a granting path use `explain`. Manually querying each group adds N+1 reads and following only the first parent can miss valid paths or loop forever. Redact identifiers and predicates in logs.

### 2. Enable Logging

Polizy is silent by default. Supply a `logger` to inspect depth and empty-filter warnings.

```typescript
const debugLog: string[] = [];

const authz = new AuthSystem({
  storage,
  schema,
  logger: {
    warn: (msg, meta) => {
      debugLog.push(msg);
      console.warn("[Polizy]", msg, meta);
    },
    error: (msg, meta) => console.error("[Polizy]", msg, meta),
  },
});

// The library logs (via logger.warn) when:
//  - a depth cutoff is hit with maxDepthBehavior: "deny"
//  - disallowAllMatching is called with an empty filter (deletes nothing)
```

### 3. Explain a Decision

Skip manual tracing — let the engine produce the path:

```typescript
console.dir(await authz.explain({ who: alice, canThey: "edit", onWhat: doc }),
  { depth: null });
```

> [!NOTE]
> `explain()` never throws `MaxDepthExceededError`. Past the depth cap, it returns `{ allowed: false, via: null }` even in `"throw"` mode.

See [CHECK-ALGORITHM.md](references/CHECK-ALGORITHM.md) for how to read the
`via` node kinds (`direct`, `wildcard`, `group`, `hierarchy`, `field`).

## Error Reference

All errors extend `PolizyError`; import the specific classes from `"polizy"`.

| Error | Cause | Fix |
|-------|-------|-----|
| `SchemaError: Relation 'X' is not defined in the schema.` | `allow`/`writeTuple` with an undefined relation | Add relation to `relations` |
| `SchemaError: Schema does not define any relation with type 'group'.` | `addMember` with no group relation | Add `member: { type: "group" }` |
| `SchemaError: Schema does not define any relation with type 'hierarchy'.` | `setParent` with no hierarchy relation | Add `parent: { type: "hierarchy" }` |
| `SchemaError: Schema declares multiple 'group'/'hierarchy' relations (...); specify which via 'as'.` | Several eligible relations, no default and `as` omitted | Pass `as: "<relation>"` |
| `SchemaError` from `defineSchema` | Action maps to an undefined relation, or `hierarchyPropagation` references an undefined action | Fix the dangling reference |
| `SchemaError: Invalid field id '...'` | Empty base or field around the separator on a field-enabled type | Use `base#field` with both non-empty |
| `SchemaError: Tenant id cannot contain "/"` | Tenant id contains a slash during role mapping (`roleRef` or `defineRole`) | Ensure tenant ids avoid `/` |
| `MaxDepthExceededError` | Group/hierarchy chain exceeds `defaultCheckDepth` | Raise depth, fix data, or `maxDepthBehavior: "deny"` |
| `NotAuthorizedError` | `checkOrThrow` denied | Expected — catch it and return 403 |
| `ConfigurationError: Storage adapter is required.` | Missing `storage` | Provide storage in constructor |
| `ConfigurationError: Authorization schema is required.` | Missing `schema` | Provide schema in constructor |
| `StorageError` | Adapter operation failed (e.g. Prisma DB error) | Inspect `.cause` and check the database schema |

### Diagnosing incomplete subject lists

With `maxDepthBehavior: "throw"` (the default), `listSubjects`, `countSubjects` and `someoneCan` can raise `MaxDepthExceededError` when a valid parent path leads to a new ancestor beyond the depth limit. A cycle back to an already visited object and action does not count as truncation. In `"deny"` mode, results are limited to paths within the depth budget.

Check the action mapping and the shortest valid path. Group and hierarchy edges share the depth budget. A shorter route to a nested group can bring its members back within the limit.

### Diagnosing denials with attribute conditions

Every segment of a context path must be an own property. A missing value denies access even for `ne` and `nin`. For `ne`, the two values must have the same JSON scalar type. For `nin`, every entry must be a JSON scalar and a nonempty list must contain at least one entry of the context value's type. An empty exclusion list accepts any present JSON scalar.

If a stored grant unexpectedly denies access, inspect the original JSON. The Prisma and example PGlite adapters preserve invalid restrictions as failing conditions. Correct the restriction at its source. Removing it can grant unconditional access.

## Anti-Patterns to Avoid

See [ANTI-PATTERNS.md](references/ANTI-PATTERNS.md) for detailed explanations:

1. **Duplicating permissions across users** - Use groups
2. **Deep group nesting** - Keep 2-3 levels
3. **Generic relation names** - Use semantic names
4. **Checking after action** - Check before
5. **Not handling authorization errors** - Show feedback
6. **Expecting deny tuples** - The model is grants-only; revoke or narrow scope
7. **`#` in ids without `fieldLevelObjects`** - Field ids are opt-in
8. **One relation for temp + standing access** - `allow()` is idempotent; use distinct relations

## References

- [CHECK-ALGORITHM.md](references/CHECK-ALGORITHM.md) - How check() works internally
- [COMMON-ISSUES.md](references/COMMON-ISSUES.md) - Detailed issue solutions
- [ANTI-PATTERNS.md](references/ANTI-PATTERNS.md) - What NOT to do

## Related Skills

- [polizy-schema](../polizy-schema/SKILL.md) - Schema design
- [polizy-patterns](../polizy-patterns/SKILL.md) - Implementation patterns
