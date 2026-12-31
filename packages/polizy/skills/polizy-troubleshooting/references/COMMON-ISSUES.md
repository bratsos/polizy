# Common Issues and Solutions

Detailed solutions for frequently encountered problems.

> **Fastest first step for any unexpected allow/deny:** call `explain()`. It
> returns `{ allowed, via }` where `via` is the exact granting path (or `null`).
> Most of the diagnosis below is only needed when `explain()` confirms the path
> you expected doesn't exist.

## Issue 1: check() Returns False When It Should Be True

### Symptom

Permission was granted but check fails:

```typescript
await authz.allow({ who: alice, toBe: "editor", onWhat: doc });
await authz.check({ who: alice, canThey: "view", onWhat: doc }); // false??
```

### Diagnosis Steps

1. **Ask the engine first:**
   ```typescript
   console.dir(await authz.explain({ who: alice, canThey: "view", onWhat: doc }),
     { depth: null });
   // allowed:false, via:null → no path. The steps below find the missing edge.
   ```

2. **Check action mapping:**
   ```typescript
   console.log(schema.actionToRelations.view);
   // Does it include "editor"?
   ```

3. **Verify tuple exists:**
   ```typescript
   const tuples = await authz.listTuples({ subject: alice, object: doc });
   console.log(tuples);
   ```

4. **Check for conditions:**
   ```typescript
   for (const tuple of tuples) {
     if (tuple.condition) {
       console.log("Condition:", tuple.condition);
       console.log("Now:", new Date());
     }
   }
   ```

### Solutions

**Missing relation in actionToRelations:**
```typescript
// Before
actionToRelations: { view: ["viewer"] }

// After
actionToRelations: { view: ["viewer", "editor"] }
```

**Condition not yet valid:**
```typescript
// Check if validSince is in the future
if (tuple.condition?.validSince && new Date(tuple.condition.validSince) > new Date()) {
  console.log("Permission not yet active");
}
```

**Condition expired:**
```typescript
// validUntil is exclusive: now >= validUntil means expired
if (tuple.condition?.validUntil && new Date(tuple.condition.validUntil) <= new Date()) {
  console.log("Permission expired");
}
```

**ABAC predicate, no matching context:** if the grant has `when.attributes`, you
must pass a `context` to `check()` that satisfies every predicate. A missing key
or type mismatch fails closed — see Issue 11.

---

## Issue 2: Group Membership Not Working

### Symptom

User is in group, group has permission, but user can't access:

```typescript
await authz.addMember({ member: alice, group: team });
await authz.allow({ who: team, toBe: "editor", onWhat: doc });
await authz.check({ who: alice, canThey: "edit", onWhat: doc }); // false??
```

### Diagnosis Steps

1. **Verify group relation exists:**
   ```typescript
   console.log(schema.relations.member);
   // Should be: { type: "group" }
   ```

2. **Verify membership tuple:**
   ```typescript
   const memberships = await authz.listTuples({
     subject: alice,
     relation: "member"
   });
   console.log("Alice is member of:", memberships);
   ```

3. **Verify group's permission:**
   ```typescript
   const groupPerms = await authz.listTuples({
     subject: team,
     object: doc
   });
   console.log("Team permissions:", groupPerms);
   ```

### Solutions

**Missing group relation in schema:**
```typescript
relations: {
  member: { type: "group" },  // Add this
  editor: { type: "direct" },
}
```

**Group relation not mapped to the action:** group membership only grants access
if the group's *granted relation* is in `actionToRelations[action]`. Confirm the
relation you granted the group (e.g. `editor`) covers the action you're checking.

**Ambiguous group relation.** If several group relations are eligible,
configure `defaultGroupRelation` or pass `as` to `addMember`.

```typescript
await authz.addMember({ member: alice, group: team, as: "member" });
```

**Membership not created:**
```typescript
// Verify with listTuples, then add if missing
await authz.addMember({ member: alice, group: team });
```

**Wrong group type used:**
```typescript
// Wrong - using different type than what was granted
await authz.addMember({ member: alice, group: { type: "group", id: "team1" } });
await authz.allow({ who: { type: "team", id: "team1" }, ... }); // Different type!

// Correct - consistent types
await authz.addMember({ member: alice, group: { type: "team", id: "team1" } });
await authz.allow({ who: { type: "team", id: "team1" }, ... });
```

---

## Issue 3: Hierarchy Not Propagating

### Symptom

Parent has permission but child check fails:

```typescript
await authz.setParent({ child: doc, parent: folder });
await authz.allow({ who: alice, toBe: "viewer", onWhat: folder });
await authz.check({ who: alice, canThey: "view", onWhat: doc }); // false??
```

### Diagnosis Steps

1. **Check hierarchy relation exists:**
   ```typescript
   console.log(schema.relations.parent);
   // Should be: { type: "hierarchy" }
   ```

2. **Check hierarchyPropagation:**
   ```typescript
   console.log(schema.hierarchyPropagation);
   // Should include: { view: ["view"] }
   ```

3. **Verify parent relationship:**
   ```typescript
   const parents = await authz.listTuples({
     subject: doc,
     relation: "parent"
   });
   console.log("Doc's parents:", parents);
   ```

### Solutions

**Missing hierarchyPropagation:**
```typescript
// Add to schema
hierarchyPropagation: {
  view: ["view"],  // view on parent grants view on child
  edit: ["edit"],
}
```

**Parent relationship not set:**
```typescript
await authz.setParent({ child: doc, parent: folder });
```

**Wrong propagation rule:**
```typescript
// This won't work:
hierarchyPropagation: {
  read: ["view"],  // Action is "view", not "read"
}

// Correct:
hierarchyPropagation: {
  view: ["view"],
}
```

---

## Issue 4: MaxDepthExceededError

### Symptom

By default a group or hierarchy chain beyond the depth limit throws `MaxDepthExceededError`.

```typescript
await authz.check({ ... });
// Throws: PolizyError::MaxDepthExceededError
//   "Authorization check exceeded maximum depth (20)."
```

`defaultCheckDepth` is **20** and `maxDepthBehavior` defaults to **`"throw"`**.

### Diagnosis

```typescript
import { MaxDepthExceededError } from "polizy";

try {
  await authz.check({ who: alice, canThey: "view", onWhat: doc });
} catch (error) {
  if (error instanceof MaxDepthExceededError) {
    console.log("Depth:", error.depth);
    console.log("Subject:", error.subject);
    console.log("Action:", error.action);
    console.log("Object:", error.object);
  }
}
```

A throw at depth 20+ almost always means **bad data** (an accidentally long chain
or a cycle), not a config that needs loosening. Inspect the chain before raising
the limit.

### Solutions

**Reduce nesting (best):**
```typescript
// Instead of: user → team → dept → division → company
// Use: user → team → company (skip intermediate levels)
```

**Raise the limit (if the chain is genuinely long):**
```typescript
const authz = new AuthSystem({ storage, schema, defaultCheckDepth: 40 });
```

**Deny paths beyond the limit**

```typescript
const authz = new AuthSystem({ storage, schema, maxDepthBehavior: "deny" });
// returns false instead of throwing; pass a logger to see the warning
```

### `explain()` behavior past the depth cap

`explain()` skips paths beyond the depth cap even when `maxDepthBehavior` is
`"throw"`. If no valid path remains, it returns `{ allowed: false, via: null }`.
Keep paths short where possible. Copying inherited grants to users can leave
access in place after a group or parent link is revoked.

---

## Issue 5: SchemaError: Relation Not Defined

### Symptom

```typescript
await authz.allow({ who: alice, toBe: "admin", onWhat: doc });
// SchemaError: Relation "admin" is not defined in schema
```

### Solution

Add the relation to your schema:

```typescript
relations: {
  owner: { type: "direct" },
  admin: { type: "direct" },  // Add this
  editor: { type: "direct" },
}
```

---

## Issue 6: Field Doesn't Inherit From Base / `doc1#field` Denied

### Symptom

A grant on the **base** object doesn't reach a field id, or a `doc1#field` check
denies where you expected base inheritance:

```typescript
await authz.allow({ who: alice, toBe: "owner", onWhat: { type: "document", id: "doc1" } });
await authz.check({ who: alice, canThey: "edit",
  onWhat: { type: "document", id: "doc1#salary" } }); // false??
```

### The type isn't field-enabled

**Field ids are opt-in.** A `#` in an id only splits into `base#field`
when the object **type** is listed in the schema's `fieldLevelObjects`. If it
isn't, `doc1#salary` is treated as one opaque id with no base fallback — so a
grant on `doc1` never reaches it.

```typescript
const schema = defineSchema({
  objectTypes: ["document", "folder"],
  relations: { /* ... */ },
  actionToRelations: { /* ... */ },
  fieldLevelObjects: ["document"], // ← REQUIRED for "document:doc1#salary" to inherit
  // fieldSeparator: "#"  (default)
});
```

> Keep types whose IDs naturally contain `#` out of `fieldLevelObjects` to avoid unintended inheritance.

### Other Causes

1. **Wrong field separator.** The schema default is `#`; override it on the
   schema (`fieldSeparator`) or the `AuthSystem` constructor (which wins). Both
   the granted and checked ids must use the same separator.

2. **Invalid field id on write.** A field-enabled type rejects ids with an empty
   base or empty field:
   ```typescript
   await authz.allow({ who: alice, toBe: "viewer",
     onWhat: { type: "document", id: "#salary" } });
   // SchemaError: Invalid field id '#salary': the base and field ... must both be non-empty.
   ```

3. **Typo in the field name** — `doc1#salary` granted, `doc1#salery` checked → no
   match.

### Note: base → field, not field → base

Inheritance flows **down**: a grant on the base authorizes its fields (via
direct, group, **and** hierarchy paths). A grant on a *specific field*
stays scoped to that field and does **not** grant the base or sibling fields.

---

## Issue 7: Prisma Adapter Errors

### Adapter import

Call the factory with your shared Prisma client.

```typescript
import { PrismaAdapter } from "polizy/prisma-storage";
import { prisma } from "./prisma";

const storage = PrismaAdapter(prisma);
```

### Missing model or unique constraint

Confirm the client and database use the same schema. `PolizyTuple` needs a
compound unique key on `(subjectType, subjectId, relation, objectType, objectId)`
for idempotent writes. Check the generated client import, target database
and indexes against the [Prisma setup guide](../../polizy-storage/references/PRISMA-ADAPTER.md).

### Re-granting just updates the condition (this is correct)

`allow`, `addMember` and `setParent` are idempotent on `(subject, relation,
object)`. A supplied condition replaces the whole stored condition. Omitting
it preserves the grant's restrictions.

```typescript
await authz.allow({ who: alice, toBe: "editor", onWhat: doc,
  when: { validUntil: newDate } }); // overwrites the stored condition on this triple
```

Consequence: a temporary and a standing grant that differ **only** by condition
can't coexist on the same triple — use distinct relations (see Issue 12).

---

## Issue 7b: Time-Based Grants on Prisma

Check the stored condition and the server clock. The Prisma adapter revives
dates on read. The lower bound `validSince` is inclusive and `validUntil` is
exclusive. An unparseable date blocks access through that tuple. If access
persists after expiry, use `explain()` to inspect other granting paths.

---

## Issue 8: Performance Problems

Start with [the performance playbook](../../polizy-storage/references/PERFORMANCE.md). Compare SQL statements, rows returned, pool waits and p95 on a realistic page.

- **Repeated checks.** Use `checkMany` on a bounded input and `withReadScope` for mixed operations. Reopen the scope after writes. Validate batch support on the snapshot reader.
- **Slow single checks.** Inspect membership, parent and grant query plans. A large audience of individual grants may be better modeled as a shared group if revocation follows membership. Copying inherited grants as a shortcut changes semantics.
- **Slow lists.** Use `someoneCan` for existence. For known IDs, skip discovery and batch the checks. Compare on-demand reads with preload only when the complete visible table fits comfortably in memory.
- **Memory growth.** Check retained scopes and full-table preload first. Expired tuples stay stored. Use [guarded cleanup](../../polizy-patterns/references/TIME-LIMITED.md#expired-permission-cleanup) for long-lived stores.

---

## Issue 9: disallowAllMatching Does Nothing

### Symptom

```typescript
await authz.disallowAllMatching({});  // Nothing happens
```

### Cause

Empty filter is blocked as a safety measure.

### Solution

Provide at least one filter:

```typescript
// Remove all permissions for user
await authz.disallowAllMatching({ who: alice });

// Remove all permissions on resource
await authz.disallowAllMatching({ onWhat: doc });

// Remove specific permission
await authz.disallowAllMatching({
  who: alice,
  was: "editor",
  onWhat: doc
});
```

---

## Issue 10: Circular Group References

### Symptom

Groups reference each other:

```typescript
await authz.addMember({ member: teamA, group: teamB });
await authz.addMember({ member: teamB, group: teamA });  // Circular!
```

### Impact

Polizy handles this safely. Within a single `check()`, a `visited` stack guard
detects re-entering a node and cuts that branch as an **unstable** `false` — one
that is never memoized, so a different valid path to the same node can still
succeed. The traversal is also bounded by `defaultCheckDepth`. So cycles
terminate correctly; they don't loop forever and don't produce wrong denials.

Still, cycles are confusing and waste traversal budget (you may approach the
depth limit). Restructure to a clear hierarchy.

### Solution

```typescript
// Instead of circular
// teamA ↔ teamB

// Use clear parent
// teamA → dept
// teamB → dept
await authz.addMember({ member: teamA, group: dept });
await authz.addMember({ member: teamB, group: dept });
```

---

## Issue 11: ABAC Predicate Denies Unexpectedly (Fail-Closed)

### Symptom

A grant with attribute predicates never authorizes:

```typescript
await authz.allow({ who: alice, toBe: "viewer", onWhat: doc,
  when: { attributes: [{ attribute: "department", operator: "eq", value: "engineering" }] } });

await authz.check({ who: alice, canThey: "view", onWhat: doc }); // false
```

### Cause

`isConditionValid` is **fail-closed**. Each predicate is evaluated against the
`context` you pass to `check()`. A predicate fails (denying) when:

- you didn't pass a `context` at all, or it lacks the key,
- the resolved value's **type** doesn't match the comparison (e.g. `gt`/`lt` on a
  non-number, or `in`/`nin` when `value` isn't an array),
- the dot-path (`"user.tier"`) resolves to `undefined`.

### Fix

Pass a `context` that satisfies every predicate:

```typescript
await authz.check({ who: alice, canThey: "view", onWhat: doc,
  context: { department: "engineering" } }); // true
```

Operators: `eq ne in nin gt gte lt lte`. `attribute` supports dot-paths. All
predicates must pass, and they combine with any `validSince`/`validUntil` window
(every part must hold).

---

## Issue 12: Temporary Grant Replaced / Merged a Standing Grant

### Symptom

A standing `viewer` grant disappears after a later time-boxed grant on the same
relation expires:

```typescript
await authz.allow({ who: alice, toBe: "viewer", onWhat: doc });               // standing
await authz.allow({ who: alice, toBe: "viewer", onWhat: doc,
  when: { validUntil: in1Hour } });                                          // temp
// 1 hour later: alice can no longer view doc
```

### Cause

`allow()` is **idempotent** on `(subject, relation, object)`. The second call
updated the condition on the *same* tuple — the temporary `when` overwrote the
standing grant; they didn't coexist.

### Fix

Model temporary vs standing with **distinct relations**:

```typescript
// actionToRelations: { view: ["viewer", "temp_viewer", "editor", "owner"] }

await authz.allow({ who: alice, toBe: "viewer", onWhat: doc });               // standing
await authz.allow({ who: alice, toBe: "temp_viewer", onWhat: doc,
  when: { validUntil: in1Hour } });                                          // temp, separate tuple
```

When `temp_viewer` expires, the `viewer` tuple is untouched.

---

## Issue 13: Revocation Removed More Than Expected

With `disallowAllMatching`, supply `who`, `was` and `onWhat` to target one tuple.
When `who` is present, `onWhat` matches the object, even for a self-link. Without
`who`, `onWhat` can match either endpoint. Check the returned deletion count.

Use `removeMember` and `removeParent` for specific membership and hierarchy links.
Supply `as` when several relations are eligible and no default is configured.

---

## Issue 14: defineSchema Throws at Startup

### Symptom

```typescript
const schema = defineSchema({ ... });
// PolizyError::SchemaError
```

### Cause

`defineSchema` validates references at definition time. Check for either of these problems.

- an action in `actionToRelations` maps to a **relation that isn't defined** in
  `relations`, or
- `hierarchyPropagation` references an **action that doesn't exist** in
  `actionToRelations`.

### Fix

Fix the dangling reference so every relation/action name resolves:

```typescript
relations: { viewer: { type: "direct" }, editor: { type: "direct" } },
actionToRelations: {
  view: ["viewer", "editor"],   // both defined above ✓
  // edit: ["modifier"],        // ✗ "modifier" is not a defined relation
},
hierarchyPropagation: {
  view: ["view"],               // "view" exists as an action ✓
  // edit: ["modify"],          // ✗ "modify" is not an action
},
```

---

## Issue 15: Missing Log Messages

Polizy uses a no-op logger by default. Pass a logger to see depth and empty-filter warnings.

### Fix

Pass a `logger` to surface warnings:

```typescript
const authz = new AuthSystem({
  storage,
  schema,
  logger: { warn: (m, meta) => console.warn("[Polizy]", m, meta), error: console.error },
});
```

The library currently logs (via `logger.warn`) on a depth cutoff with
`maxDepthBehavior: "deny"` and on an empty-filter `disallowAllMatching` call.

---

## Issue 16: SchemaError: Tenant id cannot contain "/"

### Symptom

When defining a role using `defineRole` or mapping via `roleRef`, a `SchemaError` is thrown:
`SchemaError: Tenant id cannot contain "/"`

### Cause

`RoleRegistry` reserves `/` as the separator between a tenant scope and a role name.

### Fix

Use stable, unambiguous tenant IDs and role names without `/`. Call `roleRef` to construct role IDs.

---

## Issue 17: Malformed Stored Conditions

Malformed conditions fail closed. Inspect the stored JSON, check each comparison
operator and its value type, and verify the time bounds. Repair the condition at
its source. Dropping invalid restrictions can create unconditional grants.

---

## Issue 18: Strong Check Inside Transaction Does Not See My Writes or RLS

### Symptom

Inside `prisma.$transaction` or `db.transaction` (or after `SET LOCAL` / `set_config(..., true)`), calling `authz.check({ ..., consistency: "strong" })` does not see uncommitted grants written in the same transaction, or fails under PostgreSQL Row-Level Security (RLS).

### Cause

`authz` is backed by a root-client adapter (`PrismaAdapter(prisma)` or `PrismaAdapter(db)`). On a root client, `consistency: "strong"` runs inside `withSnapshot`, which opens a **new** interactive transaction on a different connection. That connection cannot see uncommitted writes or session-local settings (`SET LOCAL` / `set_config`) from the caller's transaction.

### Fix

Bind the adapter to the transaction client (`PrismaAdapter(tx)`) inside your transaction callback:

```typescript
await prisma.$transaction(async (tx) => {
  const txAuthz = new AuthSystem({ storage: PrismaAdapter(tx), schema });
  await txAuthz.allow({ who, toBe: "viewer", onWhat });
  const ok = await txAuthz.check({ who, canThey: "view", onWhat, consistency: "strong" }); // true
});
```

With a transaction client, the adapter has no `withSnapshot`, so `"strong"` checks and all reads/writes run directly on `tx`. Under `REPEATABLE READ`, the caller's transaction provides one snapshot; under `READ COMMITTED`, each statement sees the latest commits (pass `preload: true` for a single statement-level snapshot).

---

## Issue 19: Ensuring Writes Roll Back With the Caller

Inside the transaction callback, bind both `PrismaAdapter(tx)` and
`PrismaRoleCatalog(tx)` to the transaction client that Prisma supplies.
Pass `tx` directly. Root clients or wrappers can run writes outside the
intended transaction. Test rollback by throwing after the writes and checking
both tuple and catalog rows from the root client.
