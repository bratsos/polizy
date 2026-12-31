# Revocation Patterns

Remove permissions from users, groups, and resources.

## When to Use

- User leaves organization
- Access should be removed
- Resource is being deleted
- Permission was granted in error
- Downgrading user role

## Core Methods

### disallowAllMatching

Supply at least one of `who`, `was`, `onWhat`. All supplied criteria must match. With `who`, `onWhat` matches the object. Without `who`, it matches either endpoint. The return value counts rows deleted. Repeating the same deletion can return zero.

Use `removeMember({ member, group, as })` to target one group link and `removeParent({ child, parent, as })` to target one parent link. Supply `as` when the relation is ambiguous.

## Revocation Patterns

### 1. Remove Specific Permission

```typescript
// Remove bob's editor role on doc1
await authz.disallowAllMatching({
  who: { type: "user", id: "bob" },
  was: "editor",
  onWhat: { type: "document", id: "doc1" }
});
```

### 2. Remove All User Permissions on Resource

```typescript
// Remove Bob’s direct tuples on doc1. Other paths can still grant access.
await authz.disallowAllMatching({
  who: { type: "user", id: "bob" },
  onWhat: { type: "document", id: "doc1" }
});
```

### 3. Remove User from Everywhere

```typescript
// Remove all of Bob’s outgoing tuples across this store.
await authz.disallowAllMatching({
  who: { type: "user", id: "bob" }
});
```

### 4. Remove All Permissions on Resource

```typescript
// Remove ALL permissions on doc1 (when deleting it)
await authz.disallowAllMatching({
  onWhat: { type: "document", id: "doc1" }
});
```

### 5. Remove a specific relation touching a resource

```typescript
// Remove all "owner" permissions on doc1
await authz.disallowAllMatching({
  was: "owner",
  onWhat: { type: "document", id: "doc1" }
});
```

### 6. Remove from Group

```typescript
// Remove alice from engineering team
await authz.removeMember({
  member: { type: "user", id: "alice" },
  group: { type: "team", id: "engineering" }
});

// Alice immediately loses inherited permissions
```

### 7. Remove from Hierarchy

```typescript
// Remove doc1 from folder1
await authz.removeParent({
  child: { type: "document", id: "doc1" },
  parent: { type: "folder", id: "folder1" }
});

// doc1 no longer inherits folder1's permissions
```

## Multiple Group / Hierarchy Relations

Use `as` to select the relation explicitly, or set `defaultGroupRelation` and `defaultHierarchyRelation`. Otherwise polizy infers a sole eligible relation. The role scaffold excludes `assignee` from inference.

```typescript
// schema.relations has two group relations: `member` and `orgMember`
await authz.removeMember({
  member: { type: "user", id: "alice" },
  group: { type: "team", id: "engineering" },
  as: "member"        // selects the group relation
});

await authz.removeMember({
  member: { type: "user", id: "alice" },
  group: { type: "org", id: "acme" },
  as: "orgMember"
});

// Likewise for hierarchy (e.g. `parent` and `folderParent`)
await authz.removeParent({
  child: { type: "document", id: "doc1" },
  parent: { type: "folder", id: "folder1" },
  as: "folderParent"
});
```

`disallowAllMatching` takes the relation in `was`, so it never needs `as`:

```typescript
await authz.disallowAllMatching({
  who: { type: "user", id: "alice" },
  was: "orgMember",
  onWhat: { type: "org", id: "acme" }
});
```

## Common Scenarios

### User Offboarding

For account-wide offboarding, remove the user's outgoing tuples in one call. This includes direct grants, group memberships and role assignments. A wildcard grant can still authorize that subject type. Disable the account in the application as well. If the user leaves just one tenant, target that tenant's memberships and direct grants explicitly.

```typescript
async function offboardUser(userId: string) {
  return authz.disallowAllMatching({ who: { type: "user", id: userId } });
}
```

### Resource deletion

When the document itself is deleted, `onWhat` without `who` removes all tuples touching that exact identity, including links from the document to its parents. Run both steps in one transaction using the same client. Field IDs are separate identities. Include those in cleanup if your model uses them.

```typescript
async function deleteDocument(docId: string) {
  await prisma.$transaction(async tx => {
    const txAuthz = new AuthSystem({ storage: PrismaAdapter(tx), schema });
    await txAuthz.disallowAllMatching({ onWhat: { type: "document", id: docId } });
    await tx.document.delete({ where: { id: docId } });
  });
}
```

For folder trees, derive the deletion set from the application’s ownership model. A hierarchy link can mean inherited access without ownership. Guard cycles and multiple parents. For large deletions, use a database operation that joins a bounded set of owned IDs and deletes matching tuples in both directions. Avoid recursive per-child reads and writes.

### Role Downgrade

```typescript
async function downgradeUserRole(
  userId: string,
  resourceId: string,
  fromRole: string,
  toRole: string
) {
  const user = { type: "user", id: userId };
  const resource = { type: "document", id: resourceId };

  // Remove current role
  await authz.disallowAllMatching({
    who: user,
    was: fromRole,
    onWhat: resource
  });

  // Grant new (lower) role
  await authz.allow({
    who: user,
    toBe: toRole,
    onWhat: resource
  });
}

// Downgrade from editor to viewer
await downgradeUserRole("alice", "doc1", "editor", "viewer");
```

### Unshare Document

```typescript
async function unshareDocument(docId: string, userId: string) {
  await authz.disallowAllMatching({
    who: { type: "user", id: userId },
    onWhat: { type: "document", id: docId }
  });
}

```

For exclusions such as "everyone except owners", a single broad filter may delete unrelated links. Use a database operation constrained to the intended object and sharing relations with explicit exclusions. Preserve both subject type and ID. Test shared resources, self-links and inherited access.

### Team disbanding

When deleting the team and **all** its links, a single filtered delete removes members, parent memberships and grants involving the team. For a membership-only change, use a narrower filter.

```typescript
await authz.disallowAllMatching({ onWhat: { type: "team", id: teamId } });
```

### Transfer ownership

Authorize a dedicated transfer action. In a transaction, enforce the current owner's identity and remove that ownership tuple. Check the deletion count. Use `allowMany` for the new owner and any continuing editor grant. Protect the application record against simultaneous transfers. Access to delete a document does not imply authority to transfer it.

## Safety Considerations

### Empty Filter Warning

Calling `disallowAllMatching({})` with no filters would delete ALL tuples. Polizy prevents this:

```typescript
// This logs a warning and does nothing
await authz.disallowAllMatching({});
// Warning: "disallowAllMatching called with an empty filter"
```

### Verify the deletion and record the outcome

Use the affected row count to distinguish a change from a no-op. A preliminary read can race another writer and costs a round trip. Record audit events with the same transaction if they must match committed changes.

```typescript
const removed = await authz.disallowAllMatching({ who: user, was: "editor", onWhat: doc });
if (removed === 0) {
  // No direct editor tuple matched. Handle according to your API's idempotency policy.
}
```

## Concurrent Revocation: "Pin the Path"

If a check passes and a concurrent revocation commits before your protected
action commits, the action can run on access that no longer exists. Because
`polizy` is grants-only, access can disappear only if a tuple is deleted or its
`condition` changes (or if time passes `validUntil`).

Inside the transaction that performs the action, pin the granting path with
row locks (`FOR SHARE`) before acting:

1. **Bind the adapter to the transaction:**
   `new AuthSystem({ storage: PrismaAdapter(tx), schema })`.
2. **Explain the check:**
   `const { allowed, via } = await authz.explain({ who, canThey, onWhat })`. If `!allowed`, stop.
3. **Collect the path's stored tuple IDs**, skipping contextual tuples (ids `ctx:0`, `ctx:1`, …):
   ```typescript
   import type { ExplainNode } from "polizy";

   function pathTupleIds(node?: ExplainNode): string[] {
     if (!node) return [];
     const own = "tuple" in node && !node.tuple.id.startsWith("ctx:") ? [node.tuple.id] : [];
     return "via" in node ? [...own, ...pathTupleIds(node.via)] : own;
   }
   ```
4. **Lock those rows `FOR SHARE`:**
   ```typescript
   // Prisma 6/7 (other drivers: run the same SELECT ... FOR SHARE SQL).
   // `Prisma` comes from @prisma/client, or from your generated client on Prisma 7.
   const ids = pathTupleIds(via ?? undefined);
   const locked = ids.length // empty only if every step was a contextual tuple
     ? await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "PolizyTuple" WHERE id IN (${Prisma.join(ids)}) FOR SHARE`
     : [];
   ```
   A concurrent `DELETE` (revoke) or `UPDATE` (condition change) on those rows
   now blocks until this transaction ends. Use `FOR SHARE`, not `FOR KEY SHARE`:
   `FOR KEY SHARE` does not block an `UPDATE` of non-key columns such as `condition`.
5. **Re-verify after locking:**
   - **Under `READ COMMITTED`:** run `explain()` again and verify it is still
     `allowed` and all of its path IDs are in the locked IDs (a row deleted
     between step 2 and step 4 is absent from the lock query; an updated row
     returns with its new `condition`). If not, retry from step 2 (bounded) or deny.
   - **Under `REPEATABLE READ`:** a row modified after the snapshot causes
     `FOR SHARE` to fail with a serialization error (`SQLSTATE 40001`); retry the transaction.
6. **Perform the action and commit.** Pending revocations on the pinned rows
   proceed after the commit.

**Limits:**

- Only the path `explain()` returned is pinned (access holds while that path holds).
- Time conditions cannot be locked; compare `validUntil` against the action's own timestamp if required.
- Requires a database with row locks (PostgreSQL, MySQL); not SQLite.

## Best Practices

1. **Clean up on delete** - Remove permissions when deleting resources
2. **Full offboarding** - Remove from groups AND direct permissions
3. **Audit revocations** - Log who revoked what and when
4. **Verify the outcome** using the affected-row count. Check effective access separately when needed.
5. **Scope cleanup** to verified owned resources and relationships.

## Anti-Patterns

### Don't: Leave orphaned permissions

```typescript
// ❌ Bad - delete resource, forget permissions
await db.documents.delete({ where: { id: docId } });
// Permissions still exist!

// ✅ Good - clean up permissions first
await deleteDocument(docId);  // Removes permissions, then deletes
```

### Don't: Use empty filters

```typescript
// ❌ Dangerous - would delete everything (blocked by polizy)
await authz.disallowAllMatching({});

// ✅ Good - always specify at least one filter
await authz.disallowAllMatching({ who: user });
```
