# Troubleshooting

Common issues and their solutions.

## Permission Check Returns `false` Unexpectedly

### 1. Missing Relation in Schema

**Symptom:** `check()` returns `false` even though you granted permission.

**Cause:** The relation you used in `allow()` isn't mapped to the action in `actionToRelations`.

```typescript
// Schema
const schema = defineSchema({
  relations: {
    viewer: { type: "direct" },
    editor: { type: "direct" },
  },
  actionToRelations: {
    view: ["viewer"],  // "editor" not listed!
    edit: ["editor"],
  },
});

// Grant editor role
await authz.allow({ who: alice, toBe: "editor", onWhat: doc });

// Fails! "editor" isn't in the "view" action's relations
await authz.check({ who: alice, canThey: "view", onWhat: doc }); // false
```

**Solution:** Update `actionToRelations` to include all relations that should grant the action:

```typescript
actionToRelations: {
  view: ["viewer", "editor"],  // editors can also view
  edit: ["editor"],
}
```

### 2. Max Depth Exceeded

An over-budget path raises `MaxDepthExceededError` by default. In `maxDepthBehavior: "deny"` it contributes no grant. Inspect your group and parent paths. `defaultCheckDepth` defaults to 20. A different valid path can still grant access in deny mode. `explain` skips over-budget paths without throwing.

### 3. Missing Group Membership

**Symptom:** Group has permission, but group member can't access.

**Cause:** User wasn't added to the group, or the group relation isn't configured.

```typescript
// Check if user is in the group
const memberships = await authz.listTuples({
  subject: { type: "user", id: "alice" },
  relation: "member",
});
console.log(memberships);
```

**Solution:** Ensure the user is added to the group and the schema has a `group` relation:

```typescript
// Schema must have a group relation
relations: {
  member: { type: "group" },  // Required!
  viewer: { type: "direct" },
}

// Add user to group
await authz.addMember({ member: alice, group: team });
```

### 4. Hierarchy Not Propagating

**Symptom:** Permission on parent doesn't grant access to child.

**Cause:** Missing `hierarchyPropagation` configuration.

```typescript
// Without hierarchyPropagation, parent permissions don't flow down
const schema = defineSchema({
  relations: {
    parent: { type: "hierarchy" },
    viewer: { type: "direct" },
  },
  actionToRelations: {
    view: ["viewer"],
  },
  // Missing! hierarchyPropagation
});
```

**Solution:** Add `hierarchyPropagation` to your schema:

```typescript
const schema = defineSchema({
  relations: {
    parent: { type: "hierarchy" },
    viewer: { type: "direct" },
  },
  actionToRelations: {
    view: ["viewer"],
  },
  hierarchyPropagation: {
    view: ["view"],  // "view" on parent grants "view" on child
  },
});
```

### 5. Time-Based Condition Not Yet Valid

**Symptom:** Permission was granted but `check()` returns `false`.

**Cause:** The permission has a `validSince` date in the future.

```typescript
await authz.allow({
  who: alice,
  toBe: "viewer",
  onWhat: doc,
  when: {
    validSince: new Date(Date.now() + 86_400_000),  // Starts in 24 hours
  },
});

// This grant does not authorize an immediate check.
```

**Solution:** Verify the condition dates or wait until the valid period.

## SchemaError: "not defined in schema"

**Cause:** Using a relation that doesn't exist in the schema.

```typescript
// Schema only has "viewer"
const schema = defineSchema({
  relations: { viewer: { type: "direct" } },
  actionToRelations: { view: ["viewer"] },
});

// Trying to use "editor" which doesn't exist
await authz.allow({ who: alice, toBe: "editor", onWhat: doc });
// SchemaError: Relation "editor" is not defined in schema
```

**Solution:** Add the relation to your schema or use the correct relation name.

## SchemaError: "No group relation defined"

**Cause:** Calling `addMember()` or `removeMember()` when schema has no group relation.

```typescript
const schema = defineSchema({
  relations: {
    viewer: { type: "direct" },  // No "group" type relation
  },
  actionToRelations: { view: ["viewer"] },
});

await authz.addMember({ member: alice, group: team });
// SchemaError: No group relation defined in schema
```

**Solution:** Add a relation with `type: "group"`:

```typescript
relations: {
  member: { type: "group" },  // Add this
  viewer: { type: "direct" },
}
```

## SchemaError: "No hierarchy relation defined"

**Cause:** Calling `setParent()` or `removeParent()` when schema has no hierarchy relation.

**Solution:** Add a relation with `type: "hierarchy"`:

```typescript
relations: {
  parent: { type: "hierarchy" },  // Add this
  viewer: { type: "direct" },
}
```

## Prisma Adapter Issues

Check the adapter import from `polizy/prisma-storage`, the active client's generated schema or contract, the tuple compound unique key and deployed indexes. See the [Prisma guide](../../skills/polizy-storage/references/PRISMA-ADAPTER.md).

## Performance Issues

- A separate `check` in a row loop creates independent readers. Collect a bounded page and use `checkMany`, or a request-local `withReadScope` for different operations.
- A cross-request decision cache can allow revoked access. Reopen scopes after writes and keep grant context request-local.
- Measure rows per query. If a user owns many unrelated objects, a point check should target the object and the subject's relevant memberships. For a shared audience, use a group grant with reusable memberships.
- Graph pages limit returned matches after traversal. Raw `listTuples` sends pagination to storage unless `relation` is an array. Use `someoneCan` for existence.
- See the [performance playbook](../../skills/polizy-storage/references/PERFORMANCE.md) for batch reads, preload costs, indexes and measurements.

## Warning Messages

### "Authorization check exceeded maximum depth"

**Meaning:** The group/hierarchy chain is deeper than `defaultCheckDepth`.

Verify `maxDepthBehavior` and check that the intended group and hierarchy chains fit the configured depth budget.

### "disallowAllMatching called with an empty filter"

**Meaning:** You called `disallowAllMatching({})` which would delete all tuples.

**Impact:** No tuples were deleted (safety protection).

**Solution:** Provide at least one filter criterion:

```typescript
// Instead of this (does nothing):
await authz.disallowAllMatching({});

// Do this:
await authz.disallowAllMatching({ who: alice });
// or
await authz.disallowAllMatching({ onWhat: doc });
```

## Debugging Tips

### Enable Detailed Logging

```typescript
const debugLog: string[] = [];

const authz = new AuthSystem({
  storage,
  schema,
  logger: {
    error: (msg) => debugLog.push(msg),
    warn: (msg) => {
      debugLog.push(msg);
      console.warn("[Polizy]", msg);
    },
  },
});

// After operations, check debugLog for warnings
```

### Inspect Stored Tuples

```typescript
// List all tuples for a subject
const aliceTuples = await authz.listTuples({
  subject: { type: "user", id: "alice" },
});
console.log("Alice's tuples:", aliceTuples);

// List all tuples for an object
const docTuples = await authz.listTuples({
  object: { type: "doc", id: "doc1" },
});
console.log("Doc tuples:", docTuples);
```

### Trace Group Membership

```typescript
// Find all groups a user belongs to
const memberships = await authz.listTuples({
  subject: { type: "user", id: "alice" },
  relation: "member",
});
console.log("Alice is member of:", memberships.map(t => t.object));

// Find all members of a group
const members = await authz.listTuples({
  object: { type: "group", id: "team1" },
  relation: "member",
});
console.log("Team1 members:", members.map(t => t.subject));
```

## Still Stuck?

1. **Check the examples** in `src/scenarios/` for working implementations
2. **Review the schema** - most issues come from misconfigured schemas
3. **Inspect the tuples** - verify the data matches your expectations
4. **Inspect depth errors** before raising the limit
