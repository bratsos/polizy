---
name: polizy-patterns
description: Implementation patterns for polizy authorization. Use when implementing team access, folder inheritance, field-level permissions, temporary access, revocation, batch grants, checkMany, list endpoints or permission matrices.
license: MIT
metadata:
  author: bratsos
  version: "0.8.1"
  repository: https://github.com/bratsos/polizy
---

# Polizy Implementation Patterns

Use `checkMany` for a page of known objects and `allowMany` for bounded batches of independent grants. A request-local `withReadScope` shares reads across different operations. Open a fresh scope after writes. See the [performance playbook](../polizy-storage/references/PERFORMANCE.md) for query counts, indexes and preload tradeoffs.

## When to Apply

- User says "how do I implement X"
- User says "give team access to project"
- User says "make files inherit folder permissions"
- User says "grant temporary access"
- User says "revoke all permissions"
- User wants to implement a specific authorization scenario

## Pattern Selection Guide

| Scenario | Pattern | Reference |
|----------|---------|-----------|
| Specific user → specific resource | Direct Permissions | [DIRECT-PERMISSIONS.md](references/DIRECT-PERMISSIONS.md) |
| Team/group access | Group Access | [GROUP-ACCESS.md](references/GROUP-ACCESS.md) |
| Folder/file inheritance | Hierarchy | [HIERARCHY.md](references/HIERARCHY.md) |
| Sensitive fields (salary, PII) | Field-Level | [FIELD-LEVEL.md](references/FIELD-LEVEL.md) |
| Contractor/expiring access | Time-Limited | [TIME-LIMITED.md](references/TIME-LIMITED.md) |
| Removing access | Revocation | [REVOCATION.md](references/REVOCATION.md) |
| Tenant isolation | Multi-Tenant | [MULTI-TENANT.md](references/MULTI-TENANT.md) |
| Public / "anyone with the link" | Wildcard | [Pattern 9](#pattern-9-public--wildcard-access) |
| Conditional / context-based (ABAC) | Attribute conditions | [Pattern 10](#pattern-10-attribute-conditions-abac) |
| Filtering a fetched list | Batch checks | [Pattern 11](#pattern-11-batch-checks-for-list-endpoints) |
| Share dialog / access audit | Reverse expansion | [Pattern 12](#pattern-12-who-can-access-this-listsubjects) |
| Debugging "why allowed/denied" | Explain | [Pattern 13](#pattern-13-debugging-with-explain) |
| End users define their own roles / permissions matrix | Runtime Custom Roles | [references/RUNTIME-ROLES.md](references/RUNTIME-ROLES.md) |
| Temporary/ephemeral checks | Read-Your-Writes | [Pattern 15](#pattern-15-read-your-writes--contextual-tuples) |

> **Grant and relation rules**
>
> - `allow()`, `addMember()`, and `setParent()` are **idempotent** on
>   `(subject, relation, object)`. A supplied condition replaces the whole stored
>   condition. Omission preserves it. For standing and temporary grants, use
>   **distinct relations** (e.g. `viewer` standing vs `temp_viewer` time-boxed).
> - Field-level ids are **opt-in**: declare `fieldLevelObjects: ["document", ...]`.
> - Pass `as` to `addMember`, `setParent`, `removeMember` and `removeParent`
>   when several relations are eligible and no default is configured.

---

## Pattern 1: Direct Permissions

Grant specific user access to specific resource.

```typescript
// Grant permission
await authz.allow({
  who: { type: "user", id: "alice" },
  toBe: "owner",
  onWhat: { type: "document", id: "doc1" }
});

// Check permission
const canEdit = await authz.check({
  who: { type: "user", id: "alice" },
  canThey: "edit",
  onWhat: { type: "document", id: "doc1" }
});
```

---

## Pattern 2: Team-Based Access

Grant access through group membership.

```typescript
// 1. Add users to team
await authz.addMember({
  member: { type: "user", id: "alice" },
  group: { type: "team", id: "engineering" }
});

await authz.addMember({
  member: { type: "user", id: "bob" },
  group: { type: "team", id: "engineering" }
});

// 2. Grant team access to resource
await authz.allow({
  who: { type: "team", id: "engineering" },
  toBe: "editor",
  onWhat: { type: "project", id: "project1" }
});

// 3. Team members can now access
const canAliceEdit = await authz.check({
  who: { type: "user", id: "alice" },
  canThey: "edit",
  onWhat: { type: "project", id: "project1" }
}); // true
```

**Schema requirement:**
```typescript
relations: {
  member: { type: "group" },  // Required!
  editor: { type: "direct" },
}
```

> `addMember` and `removeMember` infer one eligible group relation. The role scaffold excludes `assignee` from inference. With several eligible relations pass `as` or configure `defaultGroupRelation`.

---

## Pattern 3: Folder/File Hierarchy

Inherit permissions from parent resources.

```typescript
// 1. Set up hierarchy
await authz.setParent({
  child: { type: "document", id: "doc1" },
  parent: { type: "folder", id: "folder1" }
});

// 2. Grant access at folder level
await authz.allow({
  who: { type: "user", id: "alice" },
  toBe: "viewer",
  onWhat: { type: "folder", id: "folder1" }
});

// 3. Document inherits folder permission
const canView = await authz.check({
  who: { type: "user", id: "alice" },
  canThey: "view",
  onWhat: { type: "document", id: "doc1" }
}); // true
```

**Schema requirement:**
```typescript
relations: {
  parent: { type: "hierarchy" },  // Required!
  viewer: { type: "direct" },
},
hierarchyPropagation: {
  view: ["view"],  // CRITICAL: Without this, no inheritance!
}
```

> With exactly one hierarchy relation, `setParent`/`removeParent` infer it. With
> more than one, pass `as` or configure `defaultHierarchyRelation`.

---

## Pattern 4: Field-Level Permissions

Grant access to specific fields by listing the object types that use them in `fieldLevelObjects`.

```typescript
const schema = defineSchema({
  relations: { viewer: { type: "direct" } },
  actionToRelations: { view: ["viewer"] },
  fieldLevelObjects: ["profile"], // ← required to enable "profile:emp123#salary"
});
```

A grant on the **base** object (`emp123`) authorizes *all* of its fields
(`emp123#salary`, `emp123#ssn`, …). A grant on a specific field
(`emp123#salary`) stays scoped to that field. So the field-level pattern grants
narrow access *on top of* (not instead of) base access — give the base grant to
nobody, or only to roles that should see everything.

```typescript
// HR sees the whole profile (base grant → authorizes every field too)
await authz.allow({
  who: { type: "user", id: "hr_manager" },
  toBe: "viewer",
  onWhat: { type: "profile", id: "emp123" }
});

// Payroll sees ONLY the salary field (scoped field grant, no base grant)
await authz.allow({
  who: { type: "user", id: "payroll" },
  toBe: "viewer",
  onWhat: { type: "profile", id: "emp123#salary" }
});

// HR can read salary via its base grant
await authz.check({
  who: { type: "user", id: "hr_manager" },
  canThey: "view",
  onWhat: { type: "profile", id: "emp123#salary" }
}); // true (base → field)

// Payroll can read salary, but not the rest of the record
await authz.check({
  who: { type: "user", id: "payroll" },
  canThey: "view",
  onWhat: { type: "profile", id: "emp123#salary" }
}); // true

await authz.check({
  who: { type: "user", id: "payroll" },
  canThey: "view",
  onWhat: { type: "profile", id: "emp123" }
}); // false (no base grant)
```

> Base access flows to fields through **direct, group, and hierarchy** paths — a
> folder viewer reaches `doc#field` of documents in that folder. To keep a field
> private, don't grant the base object to that subject.

---

## Pattern 5: Temporary Access

Grant time-limited permissions with a `when` condition.

```typescript
// Access valid for 30 days
await authz.allow({
  who: { type: "user", id: "contractor" },
  toBe: "editor",
  onWhat: { type: "project", id: "project1" },
  when: {
    validSince: new Date(),
    validUntil: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
  }
});

// Scheduled future access
await authz.allow({
  who: { type: "user", id: "new_hire" },
  toBe: "viewer",
  onWhat: { type: "onboarding", id: "docs" },
  when: {
    validSince: new Date("2026-02-01")  // Starts Feb 1
  }
});
```

> `allow()` is idempotent on `(subject, relation, object)`. Supplying `when`
> replaces the entire condition and omitting it preserves the condition. Use
> distinct relations for standing and temporary grants.
>
> ```typescript
> // Standing viewer (permanent)
> await authz.allow({ who: alice, toBe: "viewer", onWhat: project });
> // Temporary elevated editor — different relation, so both coexist
> await authz.allow({ who: alice, toBe: "temp_editor", onWhat: project,
>   when: { validUntil: new Date(Date.now() + 86_400_000) } });
> ```
>
> Map `temp_editor` in `actionToRelations` (e.g. `edit: ["editor", "temp_editor"]`).
> See [TIME-LIMITED.md](references/TIME-LIMITED.md).

---

## Pattern 6: Revocation

Use `disallowAllMatching({ who, was, onWhat })` for one tuple. Without `who`,
`onWhat` matches either endpoint. Use `removeMember` and `removeParent` to
remove individual membership and hierarchy links.

```typescript
// Remove specific permission
await authz.disallowAllMatching({
  who: { type: "user", id: "bob" },
  was: "editor",
  onWhat: { type: "document", id: "doc1" }
});

// Remove all user permissions on a resource
await authz.disallowAllMatching({
  who: { type: "user", id: "bob" },
  onWhat: { type: "document", id: "doc1" }
});

// Remove all permissions on a resource (when deleting it)
await authz.disallowAllMatching({
  onWhat: { type: "document", id: "doc1" }
});

// Remove user from group
await authz.removeMember({
  member: { type: "user", id: "alice" },
  group: { type: "team", id: "engineering" }
});

// If the schema declares MORE THAN ONE group/hierarchy relation, pass `as`:
await authz.removeMember({
  member: { type: "user", id: "alice" },
  group: { type: "org", id: "acme" },
  as: "orgMember"  // Select the organization membership relation.
});
```

---

## Pattern 7: Listing Accessible Objects

Use this when discovering objects. Reuse the returned `actions` for each object. If you already have IDs, follow Pattern 11. Both resolved lists apply pagination after graph resolution. Use `someoneCan` for subject existence and the count methods for exact totals.

```typescript
// List all documents alice can access
const result = await authz.listAccessibleObjects({
  who: { type: "user", id: "alice" },
  ofType: "document"
});

// Result:
// {
//   accessible: [
//     { object: { type: "document", id: "doc1" }, actions: ["edit", "view", "delete"] },
//     { object: { type: "document", id: "doc2" }, actions: ["view"] },
//   ]
// }

// Filter by action
const editableOnly = await authz.listAccessibleObjects({
  who: { type: "user", id: "alice" },
  ofType: "document",
  canThey: "edit"  // Only return editable documents
});
```

---

## Pattern 8: Combining Patterns

Real apps often combine multiple patterns:

```typescript
// Organizational structure (groups)
await authz.addMember({ member: alice, group: frontend });
await authz.addMember({ member: frontend, group: engineering });

// Resource hierarchy
await authz.setParent({ child: codeFile, parent: srcFolder });
await authz.setParent({ child: srcFolder, parent: projectRoot });

// Team access at project level
await authz.allow({ who: engineering, toBe: "editor", onWhat: projectRoot });

// Alice can now edit codeFile through:
// alice → member → frontend → member → engineering → editor → projectRoot ← parent ← srcFolder ← parent ← codeFile

await authz.check({ who: alice, canThey: "edit", onWhat: codeFile }); // true
```

---

## Pattern 9: Public / Wildcard Access

Grant an action to *every* subject of a type ("anyone with the link", public
docs). Import `everyone` and use it as the `who`.

```typescript
import { everyone } from "polizy";

// Any user can view this document
await authz.allow({
  who: everyone("user"),
  toBe: "viewer",
  onWhat: { type: "document", id: "public-readme" }
});

// A specific, un-granted user passes the check via the wildcard
await authz.check({
  who: { type: "user", id: "random-visitor" },
  canThey: "view",
  onWhat: { type: "document", id: "public-readme" }
}); // true
```

`everyone("user")` is sugar for the reserved subject `{ type: "user", id: "*" }`.
Wildcard grants honor conditions, so you can scope them by time or attributes
(e.g. public during a launch window). Revoke with
`disallowAllMatching({ who: everyone("user"), was: "viewer", onWhat })`.

> Wildcard assignments propagate through groups and roles.
> `assignRole(everyone("user"), role)` grants the role (and its capabilities) to
> every subject of that type. Honored in `check()`, `explain()`, and
> `listAccessibleObjects`.

---

## Pattern 10: Attribute Conditions (ABAC)

Gate a grant on request-time context. Predicates in `when.attributes` are
checked against the `context` you pass to `check()` (fail-closed: missing value
or type mismatch denies).

```typescript
// Only viewable by users whose context says department === "eng"
await authz.allow({
  who: { type: "user", id: "alice" },
  toBe: "viewer",
  onWhat: { type: "document", id: "eng-doc" },
  when: { attributes: [{ attribute: "department", operator: "eq", value: "eng" }] }
});

await authz.check({
  who: { type: "user", id: "alice" },
  canThey: "view",
  onWhat: { type: "document", id: "eng-doc" },
  context: { department: "eng" }
}); // true

await authz.check({
  who: { type: "user", id: "alice" },
  canThey: "view",
  onWhat: { type: "document", id: "eng-doc" },
  context: { department: "sales" }
}); // false
```

Operators: `eq`, `ne`, `in`, `nin`, `gt`, `gte`, `lt`, `lte`. `attribute`
supports dot-paths (`"user.tier"`). Combine with `validSince`/`validUntil` — all
predicates AND the time window must pass.

Every segment of a context path must be an own property. A missing value denies access even for `ne` and `nin`. For `ne`, the two values must have the same JSON scalar type. For `nin`, every entry must be a JSON scalar and a nonempty list must contain at least one entry of the context value's type. An empty exclusion list accepts any present JSON scalar.

---

## Pattern 11: Batch Checks for List Endpoints

Use one `checkMany` to share reads for a bounded page. Compatible adapters can combine lookups for multiple IDs. A single API call may still issue multiple statements.

```typescript
// A stable, tenant-scoped page. Fetch only what the handler needs.
const docs = await db.documents.findMany({ where: { tenantId }, orderBy: { id: "asc" }, take: 50 });

const allowed = await authz.checkMany(
  docs.map((d) => ({
    who: { type: "user", id: userId },
    canThey: "view",
    onWhat: { type: "document", id: d.id }
  }))
);

const visible = docs.filter((_, i) => allowed[i]);
// Return only visible rows. Advance pagination past the last candidate examined.
```

`checkOrThrow` is the throwing counterpart of `check` for single guards:

```typescript
await authz.checkOrThrow({ who: user, canThey: "edit", onWhat: doc });
// throws NotAuthorizedError instead of returning false
```

For "what can this user reach" (rather than checking a known list), prefer
`listAccessibleObjects` (Pattern 7).

---

## Pattern 12: Who Can Access This? (listSubjects)

Reverse expansion for share dialogs and audits — list the subjects that can
perform an action on an object, including those reachable via groups and
hierarchy.

```typescript
// Everyone who can view doc1 (direct, via team, via folder, via wildcard)
// Supports pagination (limit/offset) after a deterministic sort
const subjects = await authz.listSubjects({
  canThey: "view",
  onWhat: { type: "document", id: "doc1" },
  limit: 50,
  offset: 0
});
// [{ type: "user", id: "alice" }, { type: "user", id: "bob" }, ...]

// Narrow to a subject type
const users = await authz.listSubjects({
  canThey: "view",
  onWhat: { type: "document", id: "doc1" },
  ofType: "user"
});
```

Pass `context` for attribute conditions. In field-level schemas, `listSubjects`, `someoneCan` and `countSubjects` include subjects reachable through wildcard grants and group memberships.

---

## Pattern 13: Debugging with explain

`explain` returns `{ allowed, via }` where `via` is the path that produced the
decision (or `null` when denied) — the fastest way to answer "why?".

```typescript
const result = await authz.explain({
  who: { type: "user", id: "alice" },
  canThey: "edit",
  onWhat: { type: "document", id: "doc1" }
});

// result.allowed === true
// result.via === {
//   kind: "group", relation: "member", through: { type: "team", id: "eng" },
//   via: { kind: "direct", relation: "editor" }
// }
```

`via.kind` is one of `direct`, `wildcard`, `field`, `group`, or `hierarchy`;
nested `via` shows the full chain. See
[polizy-troubleshooting](../polizy-troubleshooting/SKILL.md) for using `explain`
to diagnose failing checks.

---

## Pattern 14: Runtime Custom Roles

Let **end users** define their own named roles (a permissions matrix: new
roles/columns over a fixed set of actions/rows) without a schema change. Roles
are pure tuples — `withRoleScaffold` adds a generic `role` type, a reserved
`assignee` group relation, and one `cap_<action>` relation per *grantable*
action, while preserving your schema's literal types. Use `check()` to evaluate access.

```typescript
import {
  defineSchema,
  AuthSystem,
  InMemoryStorageAdapter,
  withRoleScaffold,
  RoleRegistry,
  InMemoryRoleCatalog,
} from "polizy";

// 1. Define the base schema with a member group relation.
const base = defineSchema({
  relations: {
    member: { type: "group" },
    editor: { type: "direct" },
    viewer: { type: "direct" },
  },
  actionToRelations: {
    edit: ["editor"],
    view: ["editor", "viewer"],
    delete: ["editor"],
  },
});

// 2. Merge in the role scaffold, declaring which actions are grantable
const schema = withRoleScaffold(base, {
  grantable: ["edit", "view", "delete"],
});

// 3. The scaffold's `assignee` relation is auto-excluded from group inference,
//    so naming member explicitly is optional.
const authz = new AuthSystem({
  schema,
  storage: new InMemoryStorageAdapter(),
  defaultGroupRelation: "member",
});

// 4. Create a registry with a catalog to list empty roles.
const roles = new RoleRegistry(authz, schema, {
  catalog: new InMemoryRoleCatalog(),
});

const tenant = { type: "workspace", id: "acme" };

// Define a role scoped to the tenant (caps written via one atomic allowMany)
const editorRole = await roles.defineRole({
  tenant,
  name: "content-editor",
  label: "Content Editor",
  can: ["edit", "view"], // GrantableAction — typos rejected at COMPILE time
});

// Assign a user (membership via the `assignee` group relation)
await roles.assignRole({ type: "user", id: "alice" }, editorRole);

// Toggle a cell in the matrix UI
await roles.grantToRole(editorRole, "delete");   // add capability
await roles.revokeFromRole(editorRole, "delete"); // remove capability

// Only grants on this tenant fill matrix cells.
const matrix = await roles.permissionMatrix(tenant);
// { permissions: ["edit","view","delete"],
//   roles: [{ name: "content-editor", label: "Content Editor",
//             can: Set { "edit", "view" } }] }

// Check access through the role.
await authz.check({
  who: { type: "user", id: "alice" },
  canThey: "edit",
  onWhat: { type: "document", id: "doc1" }, // a resource under the tenant
}); // true, via: user --assignee--> role --cap_edit--> resource
```

Runtime roles bundle actions declared in the schema. Define each action's authorization rules in `actionToRelations`.

See [references/RUNTIME-ROLES.md](references/RUNTIME-ROLES.md) for the full guide
(catalogs, `RoleRef`/`roleRef`, `deleteRole` cascades, wildcard roles, per-tenant
divergence, Prisma `PolizyRole`, and the `nonSubjectTypes` interaction).

---

## Pattern 15: Read-Your-Writes / Contextual Tuples

Check permissions against temporary relationship tuples that act as if stored, allowing you to verify access (e.g. "read-your-writes" checks) before persisting tuples in the database.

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
        validUntil: new Date(Date.now() + 3_600_000)
      }
    }
  ]
});
// => true (even if not in the database)
```

Only accept trusted contextual tuples. They add grants to stored tuples and still require reading storage. Raw `InputTuple`s carry constraints under `condition`. Uniform read options supporting `contextualTuples` are accepted on `check`, `checkOrThrow`, `explain`, `listSubjects`, `listAccessibleObjects`, `someoneCan`, `countSubjects`, `countAccessibleObjects`, and `withReadScope` (scope-wide). `checkMany` supports `contextualTuples` only batch-wide (per-request not supported).

---

## Common Mistakes

| Mistake | Symptom | Fix |
|---------|---------|-----|
| No group relation | `addMember()` throws | Add group relation to schema |
| No hierarchy relation | `setParent()` throws | Add hierarchy relation to schema |
| Missing `hierarchyPropagation` | Parent permissions don't flow | Add propagation config |
| Relation not in `actionToRelations` | `check()` returns false | Add relation to action's array |
| Checking wrong action | `check()` returns false | Verify action name matches schema |
| Field id used but type not in `fieldLevelObjects` | ID is literal with no base fallback | Add the type to `fieldLevelObjects` |
| Standing + temporary grant on same triple | A second `allow()` with `when` replaces the entire condition | Use distinct relations (`viewer` vs `temp_viewer`) |
| Omitting `as` with several eligible relations and no default | `SchemaError` on member/parent write | Pass `as: "<relation>"` |
| Empty base/field in field id (e.g. `#salary`) | `SchemaError` on write | Use non-empty base AND field |

---

## References

Each pattern has detailed documentation:

- [DIRECT-PERMISSIONS.md](references/DIRECT-PERMISSIONS.md) - Simple user-resource access
- [GROUP-ACCESS.md](references/GROUP-ACCESS.md) - Teams, departments, nested groups
- [HIERARCHY.md](references/HIERARCHY.md) - Folders, projects, inheritance
- [FIELD-LEVEL.md](references/FIELD-LEVEL.md) - PII, sensitive data protection
- [TIME-LIMITED.md](references/TIME-LIMITED.md) - Contractors, expiring access
- [REVOCATION.md](references/REVOCATION.md) - Removing access patterns
- [MULTI-TENANT.md](references/MULTI-TENANT.md) - Tenant isolation strategies
- [RUNTIME-ROLES.md](references/RUNTIME-ROLES.md) - End-user custom roles, permissions matrix

## Related Skills

- [polizy-schema](../polizy-schema/SKILL.md) - Schema design
- [polizy-troubleshooting](../polizy-troubleshooting/SKILL.md) - When things go wrong
