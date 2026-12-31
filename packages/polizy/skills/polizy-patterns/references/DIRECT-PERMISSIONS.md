# Direct Permissions Pattern

The simplest pattern: grant specific users access to specific resources.

## When to Use

- User owns a resource they created
- Sharing a document with a specific person
- Assigning a reviewer to a document
- Any case where permission is explicit, not inherited

## Schema Setup

```typescript
import { defineSchema, AuthSystem, InMemoryStorageAdapter } from "polizy";

const schema = defineSchema({
  relations: {
    owner: { type: "direct" },
    editor: { type: "direct" },
    viewer: { type: "direct" },
  },
  actionToRelations: {
    delete: ["owner"],
    transfer: ["owner"],
    share: ["owner"],
    edit: ["owner", "editor"],
    view: ["owner", "editor", "viewer"],
  },
});

const authz = new AuthSystem({
  storage: new InMemoryStorageAdapter(),
  schema,
});
```

## Granting Permissions

### Basic Grant

```typescript
await authz.allow({
  who: { type: "user", id: "alice" },
  toBe: "owner",
  onWhat: { type: "document", id: "doc1" }
});
```

### Grant Multiple Roles

```typescript
const alice = { type: "user", id: "alice" };
const bob = { type: "user", id: "bob" };
const charlie = { type: "user", id: "charlie" };
const doc = { type: "document", id: "doc1" };

await authz.allowMany([
  { who: alice, toBe: "owner", onWhat: doc },
  { who: bob, toBe: "editor", onWhat: doc },
  { who: charlie, toBe: "viewer", onWhat: doc },
]);
```

### Grant on Document Creation

Use a transaction-bound adapter and the same transaction client for both writes.

```typescript
async function createDocument(userId: string, content: string) {
  // Create document in database
  const doc = await db.documents.create({
    data: { content, createdBy: userId }
  });

  // Grant owner permission
  await authz.allow({
    who: { type: "user", id: userId },
    toBe: "owner",
    onWhat: { type: "document", id: doc.id }
  });

  return doc;
}
```

## Checking Permissions

### Basic Check

```typescript
const canEdit = await authz.check({
  who: { type: "user", id: "alice" },
  canThey: "edit",
  onWhat: { type: "document", id: "doc1" }
});

if (canEdit) {
  // Allow the edit
} else {
  // Deny access
}
```

### In API Handler

```typescript
app.put("/documents/:id", async (req, res) => {
  const userId = req.user.id;
  const docId = req.params.id;

  const allowed = await authz.check({
    who: { type: "user", id: userId },
    canThey: "edit",
    onWhat: { type: "document", id: docId }
  });

  if (!allowed) {
    return res.status(403).json({ error: "Forbidden" });
  }

  // Proceed with update
  const doc = await updateDocument(docId, req.body);
  res.json(doc);
});
```

### Check Multiple Actions

Use `checkMany` to answer several questions in one call:

```typescript
async function getDocumentPermissions(userId: string, docId: string) {
  const user = { type: "user", id: userId };
  const doc = { type: "document", id: docId };

  const [canView, canEdit, canDelete] = await authz.checkMany([
    { who: user, canThey: "view", onWhat: doc },
    { who: user, canThey: "edit", onWhat: doc },
    { who: user, canThey: "delete", onWhat: doc },
  ]);

  return { canView, canEdit, canDelete };
}
```

### Guard with checkOrThrow

For a single guard, `checkOrThrow` throws `NotAuthorizedError` instead of
returning `false`:

```typescript
await authz.checkOrThrow({ who: user, canThey: "edit", onWhat: doc });
// proceeds only if allowed; otherwise throws
```

### Using listAccessibleObjects

Use this for discovery. Reuse the returned actions for each result. For one known document, use `check` or `checkMany` above. A listing limit bounds the response after traversal.

```typescript
const { accessible } = await authz.listAccessibleObjects({
  who: { type: "user", id: "alice" },
  ofType: "document",
  canThey: "view",
  limit: 20,
});
const page = accessible.map(({ object, actions }) => ({
  id: object.id,
  canEdit: actions.includes("edit"),
  canDelete: actions.includes("delete"),
}));
```

## Common Scenarios

### Sharing a Document

```typescript
async function shareDocument(
  ownerId: string,
  docId: string,
  recipientId: string,
  permission: "viewer" | "editor"
) {
  // Verify owner has permission to share
  const canShare = await authz.check({
    who: { type: "user", id: ownerId },
    canThey: "share",
    onWhat: { type: "document", id: docId }
  });

  if (!canShare) {
    throw new Error("You cannot share this document");
  }

  // Grant permission to recipient
  await authz.allow({
    who: { type: "user", id: recipientId },
    toBe: permission,
    onWhat: { type: "document", id: docId }
  });
}
```

### Read-Your-Writes / Contextual Tuples

For checking permissions against temporary relationship tuples that act as if stored (allowing you to verify access before persisting the tuples to your database), pass `contextualTuples` in `ReadOptions`. 

```typescript
const canView = await authz.check({
  who: { type: "user", id: "alice" },
  canThey: "view",
  onWhat: { type: "document", id: "doc1" },
  contextualTuples: [
    {
      subject: { type: "user", id: "alice" },
      relation: "viewer",
      object: { type: "document", id: "doc1" },
      // Contextual tuples are raw InputTuples, so constraints ride under `condition`
      condition: {
        validUntil: new Date(Date.now() + 3600_000)
      }
    }
  ]
});
// => true (even if the tuple is not in the database)
```

> [!IMPORTANT]
> - Contextual tuples are raw `InputTuple`s. Therefore, any time/attribute constraints must be placed under the `condition` property (unlike direct grant APIs like `allow`, which take the constraints under `when`).
> - Per-request contextual tuples are supported on `check`, `checkOrThrow`, `explain` (as an optional second argument), `listSubjects`, `listAccessibleObjects`, `someoneCan`, `countSubjects`, `countAccessibleObjects`, and `withReadScope` (shared batch-wide). They are intentionally **not** supported per-request on `checkMany`.

### Public / "Anyone with the link"

To grant to *every* subject of a type, use `everyone` as the `who`:

```typescript
import { everyone } from "polizy";

await authz.allow({
  who: everyone("user"),
  toBe: "viewer",
  onWhat: { type: "document", id: docId }
});

// Any user now passes the view check
await authz.check({ who: { type: "user", id: "anyone" }, canThey: "view",
                    onWhat: { type: "document", id: docId } }); // true
```

Revoke it the same way you revoke any grant:
`disallowAllMatching({ who: everyone("user"), was: "viewer", onWhat })`.

### Transferring Ownership

Use an `authz` bound to the application's transaction for the entire transfer. Serialize competing transfers and check the current owner in the authoritative document record. Enforce the single-owner invariant there. The tuple key alone allows several subjects to own a document. This example assumes unconditional ownership grants and a separate `transfer` action.

```typescript
async function transferOwnership(
  currentOwnerId: string,
  docId: string,
  newOwnerId: string
) {
  const doc = { type: "document", id: docId };
  const who = { type: "user", id: currentOwnerId };
  await authz.checkOrThrow({ who, canThey: "transfer", onWhat: doc });
  const removed = await authz.disallowAllMatching({ who, was: "owner", onWhat: doc });
  if (removed !== 1) throw new Error("Expected one direct owner grant");
  await authz.allow({
    who: { type: "user", id: newOwnerId },
    toBe: "owner",
    onWhat: doc
  });
}
```

### Listing stored grants

For effective access including groups and inheritance use `listSubjects`. This raw page can include expired grants or group subjects. The relation array matches any named role. Multiple distinct relations paginate in memory.

```typescript
async function getDocumentAccessList(docId: string) {
  const tuples = await authz.listTuples({
    object: { type: "document", id: docId },
    relation: ["owner", "editor", "viewer"],
  }, { limit: 50 });

  return tuples.map(tuple => ({
    user: tuple.subject,
    role: tuple.relation
  }));
}

// Result:
// [
//   { user: { type: "user", id: "alice" }, role: "owner" },
//   { user: { type: "user", id: "bob" }, role: "editor" },
//   { user: { type: "user", id: "charlie" }, role: "viewer" }
// ]
```

## Best Practices

1. **Grant on creation** - Always set owner when creating resources
2. **Check before action** - Verify permission before performing action
3. **Use semantic roles** - "owner", "editor", "viewer" not "role1", "role2"
4. **Handle missing permission gracefully** - Return 403, not 500
5. **Audit access changes** - Log who granted/revoked what

## Anti-Patterns

### Don't: Check one at a time in a loop

```typescript
// ❌ Bad - sequential round trips
if (await authz.check({ who, canThey: "view", onWhat: doc })) {
  if (await authz.check({ who, canThey: "edit", onWhat: doc })) {
    showEditButton();
  }
}

// ✅ Good - batch the questions
const [canView, canEdit] = await authz.checkMany([
  { who, canThey: "view", onWhat: doc },
  { who, canThey: "edit", onWhat: doc },
]);

// Reuse the returned flags. Listing the whole graph for one document wastes work.
if (canView && canEdit) showEditButton();
```

### Don't: Grant "admin" for everything

```typescript
// ❌ Bad - violates least privilege
await authz.allow({ who: user, toBe: "owner", onWhat: doc });

// ✅ Good - grant minimum needed
await authz.allow({ who: user, toBe: "viewer", onWhat: doc });
```

### Don't: Check after action

```typescript
// ❌ Bad - damage already done
await deleteDocument(docId);
const canDelete = await authz.check({ who, canThey: "delete", onWhat: doc });
if (!canDelete) {
  // Too late!
}

// ✅ Good - check first
const canDelete = await authz.check({ who, canThey: "delete", onWhat: doc });
if (!canDelete) {
  throw new ForbiddenError();
}
await deleteDocument(docId);
```
