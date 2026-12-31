# Advanced Usage

## Field-Level Permissions

Opt in by declaring `fieldLevelObjects: ["employee"]` on `defineSchema`. The default separator is `#`. A base grant on `emp1` grants the same action on **every** field, including `emp1#salary`. A grant on `emp1#name` alone grants neither the base nor its siblings. This applies to inherited access too.

```typescript
const schema = defineSchema({
  objectTypes: ["employee"],
  fieldLevelObjects: ["employee"],
  relations: { viewer: { type: "direct" } },
  actionToRelations: { view: ["viewer"] },
});
const authz = new AuthSystem({ schema, storage });

await authz.allowMany([
  { who: alice, toBe: "viewer", onWhat: { type: "employee", id: "emp1#name" } },
  { who: hrManager, toBe: "viewer", onWhat: { type: "employee", id: "emp1" } },
]);
```

For a response with field-level access, check an allowlist of fields in one batch. Project only the authorized fields at the database or serialization boundary. Never trust a client-supplied field list.

```typescript
const fields = ["name", "title", "salary"] as const;
const visible = await authz.checkMany(fields.map(field => ({
  who: alice,
  canThey: "view" as const,
  onWhat: { type: "employee" as const, id: `emp1#${field}` },
})));
const columns = fields.filter((_, i) => visible[i]);
if (!columns.length) throw new Error("Forbidden");
// Fetch only these columns on the selected tenant's employee record.
```

### Custom Field Separator

For a schema that enables fields on `doc`, choose a separator absent from literal IDs.

```typescript
const authz = new AuthSystem({
  storage,
  schema,
  fieldSeparator: "::"  // Use :: instead of #
});

// Now use :: for fields
await authz.allow({
  who: alice,
  toBe: "viewer",
  onWhat: { type: "doc", id: "project::budget" }
});
```

### Nested Fields

Multiple separators are supported (uses the last one):

```typescript
// Permission on "doc1#section1"
await authz.allow({
  who: alice,
  toBe: "editor",
  onWhat: { type: "doc", id: "doc1#section1" }
});

// Check "doc1#section1#paragraph2"
await authz.check({
  who: alice,
  canThey: "edit",
  onWhat: { type: "doc", id: "doc1#section1#paragraph2" }
});
// Falls back to: doc1#section1 (last separator), not doc1
```

## Configurable Logging

Pass a logger with `warn` and `error` methods. The default logger is silent. Avoid recording sensitive tuple payloads.

```typescript
const authz = new AuthSystem({
  storage,
  schema,
  logger: {
    warn: message => metrics.warn(message),
    error: message => metrics.error(message),
  },
});
```

## Depth limits

`defaultCheckDepth` defaults to 20. `maxDepthBehavior: "throw"` raises `MaxDepthExceededError` when a check exceeds that depth. `"deny"` denies the over-budget path. Investigate legitimate deep paths before changing the limit. `explain` skips over-budget paths without throwing.

## Performance

For multiple actions on one object, pass a batch to `checkMany`. To share reads across different operations for one response, call the methods on the supplied scope.

```typescript
const permissions = await authz.withReadScope(async scope => {
  const [view, edit] = await scope.checkMany([
    { who: user, canThey: "view", onWhat: doc },
    { who: user, canThey: "edit", onWhat: doc },
  ]);
  const shared = await scope.someoneCan({ canThey: "view", onWhat: doc, ofType: "user" });
  return { view, edit, shared };
});
```

- Reuse the client pool, but never share a scope across requests. Start a fresh one after a write. A cached decision can outlive a membership, revocation or time window.
- Express reusable audiences through groups. Model true inheritance with a grant on the parent and links from its children. Keep independent grants independent and issue them together with `allowMany`.
- Start with on-demand reads. Preload fetches every visible tuple. Compare rows, pool waits and heap use before choosing it.
- Use `listAccessibleObjects` to discover objects and their actions. A page limits the returned rows after traversal. The listing's `maxDepth` bounds group expansion only. Reducing depth can change the results.
- See the [performance playbook](../../skills/polizy-storage/references/PERFORMANCE.md) for index design and concrete query examples.

## Time-Based Access Patterns

### Scheduled Access

Grant access that starts in the future:

```typescript
// Access starts in 24 hours.
await authz.allow({
  who: newHire,
  toBe: "viewer",
  onWhat: internalDocs,
  when: {
    validSince: new Date(Date.now() + 86_400_000)
  }
});
```

### Expiring Access

Access that automatically expires:

```typescript
// Contractor access expires in 30 days.
await authz.allow({
  who: contractor,
  toBe: "editor",
  onWhat: project,
  when: {
    validUntil: new Date(Date.now() + 30 * 86_400_000)
  }
});
```

### Time Windows

Access only during specific periods:

```typescript
// One hour of access starting in 24 hours.
const startsAt = Date.now() + 86_400_000;
await authz.allow({
  who: auditor,
  toBe: "viewer",
  onWhat: financialRecords,
  when: {
    validSince: new Date(startsAt),
    validUntil: new Date(startsAt + 3_600_000)
  }
});
```

### Important: Conditions Are Not Automatically Cleaned Up

Expired tuples remain in storage but stop granting access at `validUntil`. For frequent sweeps use a storage-specific, bounded cleanup that rechecks expiry on deletion. Deleting stale triples can revoke renewed grants. Offsets can skip rows when the same loop deletes entries. See the [expiry guide](../../skills/polizy-patterns/references/TIME-LIMITED.md#expired-permission-cleanup).

## Multi-Instance Considerations

### With Prisma Adapter

All instances can share persistent data. Visibility depends on transaction isolation and replica lag. For one PostgreSQL snapshot configure `snapshotIsolationLevel: "RepeatableRead"` on a root client and use `consistency: "strong"`. Pass `PrismaAdapter(tx)` to share a caller's uncommitted writes or transaction-local tenant context.

### With In-Memory Adapter

Each instance has its own storage - **not suitable for production** unless:
- Single instance deployment
- You implement your own synchronization
- Used only for testing

## Testing Authorization

### Unit Testing Schemas

```typescript
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AuthSystem, InMemoryStorageAdapter, defineSchema } from "polizy";

describe("authorization", () => {
  it("owners can delete", async () => {
    const schema = defineSchema({
      relations: {
        owner: { type: "direct" },
        viewer: { type: "direct" }
      },
      actionToRelations: {
        delete: ["owner"],
        view: ["owner", "viewer"]
      }
    });

    const storage = new InMemoryStorageAdapter();
    const authz = new AuthSystem({ storage, schema });

    const alice = { type: "user", id: "alice" };
    const doc = { type: "document", id: "doc1" };

    await authz.allow({ who: alice, toBe: "owner", onWhat: doc });

    const canDelete = await authz.check({
      who: alice,
      canThey: "delete",
      onWhat: doc
    });

    assert.strictEqual(canDelete, true);
  });

  it("viewers cannot delete", async () => {
    // Similar test for negative case
  });
});
```

### Testing Group Inheritance

```typescript
it("group members inherit permissions", async () => {
  const alice = { type: "user", id: "alice" };
  const team = { type: "team", id: "engineering" };
  const doc = { type: "document", id: "doc1" };

  await authz.addMember({ member: alice, group: team });
  await authz.allow({ who: team, toBe: "editor", onWhat: doc });

  const canEdit = await authz.check({
    who: alice,
    canThey: "edit",
    onWhat: doc
  });

  assert.strictEqual(canEdit, true);
});
```

## Next Steps

- **[Troubleshooting](./troubleshooting.md)** - Common issues and solutions
- **[Examples](../../src/scenarios/)** - Real-world scenario tests
