# Multi-Tenant Pattern

Isolate permissions between organizations/tenants in SaaS applications.

## When to Use

- SaaS with multiple customer organizations
- B2B platforms with team workspaces
- White-label applications
- Any system needing tenant isolation

## Strategy Overview

There are two main approaches:

| Approach | Description | Use Case |
|----------|-------------|----------|
| **Hierarchy-Based** | Resources have parent → organization | Simpler, recommended for most |
| **Tenant-Prefixed** | Encode tenant and resource together | Tenant-local IDs |

## Approach 1: Hierarchy-Based (Recommended)

Use globally unique resource IDs and link each resource to its owning organization. Parent links grant inheritance. They do not prevent cross-tenant reads, direct grants or wildcard access. Resolve the tenant from trusted application context and constrain database queries independently. Bind tuple writes and application writes to the same transaction when creating resources.

### Schema

```typescript
const schema = defineSchema({
  relations: {
    // Organization roles
    org_owner: { type: "direct" },
    org_admin: { type: "direct" },
    org_member: { type: "direct" },

    // Resource roles
    owner: { type: "direct" },
    editor: { type: "direct" },
    viewer: { type: "direct" },

    // Structure
    member: { type: "group" },
    parent: { type: "hierarchy" },
  },
  actionToRelations: {
    // Organization management
    manage_org: ["org_owner"],
    manage_members: ["org_owner", "org_admin"],
    invite_member: ["org_owner", "org_admin"],

    // Resource actions
    share_externally: ["owner"],
    delete: ["owner", "org_admin"],
    edit: ["owner", "editor", "org_admin"],
    view: ["owner", "editor", "viewer", "org_admin", "org_member"],
  },
  hierarchyPropagation: {
    view: ["view"],
    edit: ["edit"],
  },
});
```

### Creating Organization

```typescript
async function createOrganization(ownerId: string, orgName: string) {
  // Create in database
  const org = await db.organizations.create({
    data: { name: orgName, ownerId }
  });

  const orgObj = { type: "org", id: org.id };
  const owner = { type: "user", id: ownerId };

  await authz.allowMany([
    { who: owner, toBe: "org_owner", onWhat: orgObj },
    { who: owner, toBe: "org_member", onWhat: orgObj },
  ]);

  return org;
}
```

### Adding Members

```typescript
async function inviteMember(
  inviterId: string,
  orgId: string,
  inviteeId: string,
  role: "org_admin" | "org_member"
) {
  const org = { type: "org", id: orgId };
  const inviter = { type: "user", id: inviterId };

  // Check inviter can invite
  const canInvite = await authz.check({
    who: inviter,
    canThey: "invite_member",
    onWhat: org
  });

  if (!canInvite) {
    throw new Error("Cannot invite members to this organization");
  }

  // Grant role
  await authz.allow({
    who: { type: "user", id: inviteeId },
    toBe: role,
    onWhat: org
  });
}
```

### Creating Resources Within Org

```typescript
async function createDocument(userId: string, orgId: string, content: string) {
  const user = { type: "user", id: userId };
  const org = { type: "org", id: orgId };

  // Verify user is member of org
  const isMember = await authz.check({
    who: user,
    canThey: "view",  // org_member has view
    onWhat: org
  });

  if (!isMember) {
    throw new Error("Not a member of this organization");
  }

  // Create document
  const doc = await db.documents.create({
    data: { content, orgId, createdBy: userId }
  });

  const docObj = { type: "document", id: doc.id };

  await authz.allowMany([
    { who: user, toBe: "owner", onWhat: docObj },
    { who: docObj, toBe: "parent", onWhat: org },
  ]);

  return doc;
}
```

### Tenant Isolation Check

```typescript
async function getDocument(userId: string, orgId: string, docId: string) {
  const user = { type: "user", id: userId };
  const doc = { type: "document", id: docId };

  // Check includes both direct and org-level permissions
  const canView = await authz.check({
    who: user,
    canThey: "view",
    onWhat: doc
  });

  if (!canView) {
    throw new ForbiddenError("Cannot access this document");
  }

  return db.documents.findFirst({ where: { id: docId, orgId } });
}
```

### Listing Accessible Resources

```typescript
async function getMyDocuments(userId: string, orgId: string) {
  const rows = await db.documents.findMany({
    where: { orgId }, select: { id: true, title: true }, orderBy: { id: "asc" }, take: 50,
  });
  const flags = await authz.checkMany(rows.map(({ id }) => ({
    who: { type: "user" as const, id: userId },
    canThey: "view" as const,
    onWhat: { type: "document" as const, id },
  })));
  return rows.filter((_, i) => flags[i]);
}
```

A page can be short. See [the performance playbook](../../polizy-storage/references/PERFORMANCE.md) for cursor handling. An unrestricted `listAccessibleObjects` can include grants from other tenants.

## Approach 2: Tenant-Prefixed IDs

Include the tenant when local IDs repeat across organizations. Use the same encoding for grants, checks and revocations.

### ID Format

```
["acme","document","doc123"]
["globex","document","doc456"]
```

### Schema

```typescript
const schema = defineSchema({
  relations: {
    org_admin: { type: "direct" },
    org_member: { type: "direct" },
    owner: { type: "direct" },
    editor: { type: "direct" },
    viewer: { type: "direct" },
    member: { type: "group" },
  },
  actionToRelations: {
    manage: ["org_admin"],
    delete: ["owner", "org_admin"],
    edit: ["owner", "editor", "org_admin"],
    view: ["owner", "editor", "viewer", "org_admin", "org_member"],
  },
});
```

### Creating Resources

```typescript
function tenantId(orgId: string, type: string, id: string) {
  return JSON.stringify([orgId, type, id]);
}

async function createDocument(userId: string, orgId: string, content: string) {
  const doc = await db.documents.create({
    data: { content, orgId, createdBy: userId }
  });

  // ID includes tenant
  const docObj = { type: "document", id: tenantId(orgId, "document", doc.id) };

  await authz.allow({
    who: { type: "user", id: userId },
    toBe: "owner",
    onWhat: docObj
  });

  return doc;
}
```

### Checking Access

```typescript
async function getDocument(userId: string, orgId: string, docId: string) {
  const doc = { type: "document", id: tenantId(orgId, "document", docId) };

  const canView = await authz.check({
    who: { type: "user", id: userId },
    canThey: "view",
    onWhat: doc
  });

  if (!canView) {
    throw new ForbiddenError();
  }

  return db.documents.findFirst({ where: { id: docId, orgId } });
}
```

## Teams Within Organizations

Organizations often have teams:

```typescript
async function createTeam(orgId: string, teamName: string, adminId: string) {
  const team = await db.teams.create({
    data: { name: teamName, orgId }
  });

  const teamObj = { type: "team", id: team.id };
  const org = { type: "org", id: orgId };

  // Team is part of org
  await authz.addMember({
    member: teamObj,
    group: org
  });

  // Admin is member of team
  await authz.addMember({
    member: { type: "user", id: adminId },
    group: teamObj
  });

  return team;
}

// Now users in team inherit org-level permissions
// And can be granted team-specific permissions
```

## Multiple Group Relations (org vs. team)

If you model both org membership and team membership as **group** relations,
that's two group relations — so `addMember`/`removeMember` need `as`:

```typescript
const schema = defineSchema({
  relations: {
    orgMember: { type: "group" },   // user → org
    teamMember: { type: "group" },  // user → team, team → org
    // ...resource roles
  },
  // ...actionToRelations
});

await authz.addMember({ member: user, group: org,  as: "orgMember" });
await authz.addMember({ member: user, group: team, as: "teamMember" });
await authz.addMember({ member: team, group: org,  as: "orgMember" });
```

With a single group relation (as in the schemas above), omit `as`.

## Bulk Provisioning with allowMany

When seeding an org (owner + member + a starter resource), `allowMany` issues all
the idempotent grants in one call instead of a chain of `allow()`s:

```typescript
await authz.allowMany([
  { who: owner, toBe: "org_owner",  onWhat: org },
  { who: owner, toBe: "org_member", onWhat: org },
  { who: owner, toBe: "owner",      onWhat: { type: "document", id: "welcome" } },
]);
```

## Auditing Who Can Access a Resource

For a share dialog or a security audit, list every subject that can perform an
action on a resource — including users reachable via org membership and hierarchy:

```typescript
const viewers = await authz.listSubjects({
  canThey: "view",
  onWhat: { type: "document", id: docId },
  ofType: "user"
});
```

## Cross-Org Sharing

Sometimes you need to share across organizations:

```typescript
async function shareWithExternalUser(
  docId: string,
  ownerId: string,
  externalUserId: string,
  permission: "viewer" | "editor"
) {
  const doc = { type: "document", id: docId };
  const owner = { type: "user", id: ownerId };

  // Verify owner
  const isOwner = await authz.check({
    who: owner,
    canThey: "share_externally",
    onWhat: doc
  });

  if (!isOwner) {
    throw new Error("Only owner can share externally");
  }

  // Grant direct access (bypasses org hierarchy)
  await authz.allow({
    who: { type: "user", id: externalUserId },
    toBe: permission,
    onWhat: doc
  });

  // Optionally: Set expiry for external access
  // await authz.allow({
  //   who: { type: "user", id: externalUserId },
  //   toBe: permission,
  //   onWhat: doc,
  //   when: { validUntil: new Date(...) }
  // });
}
```

## Changing a direct organization role

Use the transaction client for both application data and `authz`. Authorize the caller and serialize changes to the same user's role. Replace the specific grant and leave independent memberships untouched. For example, an owner can also have the separate `org_member` grant used above.

```typescript
type OrgRole = "org_owner" | "org_admin" | "org_member";

async function replaceOrgRole(
  orgId: string,
  userId: string,
  previous: OrgRole,
  next: OrgRole,
) {
  const org = { type: "org", id: orgId };
  const user = { type: "user", id: userId };
  if (previous === next) return;

  const removed = await authz.disallowAllMatching({
    who: user, was: previous, onWhat: org,
  });
  if (removed !== 1) throw new Error("Expected role changed");
  await authz.allow({ who: user, toBe: next, onWhat: org });
}
```

## Switching organizations

Read a bounded, tenant-authorized page of memberships from the application's organization directory. Batch eligibility checks for those IDs with `checkMany`. Raw grant inspection is a different operation. To inspect the direct org roles defined in the first schema, constrain the relationship set and use bare IDs.

```typescript
const grants = await authz.listTuples({
  subject: { type: "user", id: userId },
  relation: ["org_owner", "org_admin", "org_member"],
});
const orgs = grants.filter(t => t.object.type === "org");
```

With a batch-capable adapter this avoids retrieving unrelated document grants. A fallback adapter may still load all of the user's tuples. These are stored rows, including expired or conditional grants, so verify access separately. Use a fresh reader for each tenant and avoid unscoped preload.

## Best practices

1. Verify the caller's membership where required and enforce tenant predicates in every application query.
2. Use globally unique IDs or include the tenant in the identity. Model inheritance separately.
3. Preserve tenant boundaries on batch queries and snapshots.
4. Test cross-tenant ID collisions, direct shares and wildcard grants.
5. Audit role and membership changes.

## Anti-Patterns

### Don't: Share tenant-prefixed IDs externally

```typescript
// ❌ Bad - exposes tenant structure
return { id: tenantId("acme", "document", "doc123") };

// ✅ Good - use clean IDs externally
return { id: "doc123", orgId: "acme" };
```
