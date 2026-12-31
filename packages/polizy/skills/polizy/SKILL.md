---
name: polizy
description: Router for the polizy authorization library. Use when the user mentions authorization, permissions, access control, RBAC, ReBAC, Zanzibar, or asks "who can do what" questions. Routes to specialized skills for setup, performance, batching, query counts, schema and debugging. Route upgrade requests to the dedicated upgrade skill.
license: MIT
metadata:
  author: bratsos
  version: "0.8.1"
  repository: https://github.com/bratsos/polizy
---

# Polizy Authorization

Polizy is a Zanzibar-inspired, embeddable ReBAC authorization library for
TypeScript/Node.js. Permissions are stored as relationship tuples
`(subject, relation, object[, condition])` and resolved through direct grants,
group membership (nested), hierarchy propagation, and wildcards.

## When to Apply

Activate this skill when:
- User mentions "polizy", "authorization", "permissions", "access control"
- User asks "who can do what", "can user X do Y"
- User wants RBAC, ReBAC, or Zanzibar-style authorization
- User needs to check, grant, or revoke permissions
- User is implementing team/group-based access
- User is implementing folder/file permission inheritance
- User wants **end users to define their own roles at runtime** or a
  **permissions matrix** (click-to-toggle roles × permissions)

## Efficient integration

Identify the storage adapter and the operations behind each request. For slow endpoints, N+1 queries, indexes or preload decisions, read the [performance playbook](../polizy-storage/references/PERFORMANCE.md) first. Measure statements and returned rows for a realistic page, including denials. Verify the decisions and the order of results.

Use `checkMany` for a bounded page of known rows, `withReadScope` for mixed operations in one request and `allowMany` for batches of grants. Start a fresh scope after writes. Keep preload off until you have measured the cost of fetching **all** visible tuples. Graph listing limits bound the response after traversal. Use selective `listTuples` pages for raw audits.

## Quick Concepts

| Concept | Description |
|---------|-------------|
| **Tuple** | `(subject, relation, object)` — stored permission fact |
| **Subject** | Who: `{ type: "user", id: "alice" }` (a group can also be a subject) |
| **Object** | What: `{ type: "document", id: "doc1" }` |
| **Relation** | Role typed `direct` \| `group` \| `hierarchy` (`owner`, `member`, `parent`, …) |
| **Action** | Intent: `view`, `edit`, `delete` — mapped to relations |
| **Condition** | Optional time window (`validSince`/`validUntil`) and/or attribute predicates (ABAC) |

## Capabilities

- **Checks & queries:** `check`, `checkMany` (batch), `checkOrThrow`, `explain`
  (why allowed/denied; accepts an optional 2nd arg, never throws `MaxDepthExceededError`, and includes `tuple: StoredTuple` on `direct`, `wildcard`, `group`, and `hierarchy` nodes),
  `listAccessibleObjects` (paginated), `listSubjects` (paginated via `limit`/`offset` after deterministic sort),
  `someoneCan` (existence, can short-circuit), `countSubjects` / `countAccessibleObjects` (always unpaginated),
  `listTuples` (raw filters and pagination only). Pass `consistency`, `preload` and `contextualTuples`
  to `check`, `checkOrThrow` and resolved listings/counts/existence inline. Use the second argument
  for `explain`, `checkMany` (batch-wide) and `withReadScope` (scope-wide).
- **Prisma 6, 7 & 8 + transaction clients:** `PrismaAdapter` and `PrismaRoleCatalog`
  (`polizy/prisma-storage`) accept Prisma 6, Prisma 7 (`@prisma/adapter-pg`), and
  Prisma 8 (`@prisma/orm-postgres`) root clients as well as interactive transaction
  clients (`tx`).
- **Custom adapters.** Import `ReadOnlyStorage`, `Relation` and `TupleBatch` as types from
  `polizy`. Implement `findTuplesBatch` for compatible ID lookups on live and
  snapshot readers. Validate adapters using `polizy/storage-tests`.
- **Writes (idempotent):** `allow`, `allowMany`, `disallowAllMatching`,
  `addMember`/`removeMember`, `setParent`/`removeParent`. Use `as` to pick a
  relation when multiple group or hierarchy relations are available, or configure a default.
- **Runtime custom roles:** `withRoleScaffold(schema, …)` merges a generic role
  scaffold into a schema (type-preserving) and `RoleRegistry` gives typed sugar —
  `defineRole`, `grantToRole`/`revokeFromRole`, `assignRole`/`unassignRole`,
  `deleteRole`, `listRoles`, `permissionMatrix` (tenant-scoped grants). Roles are **pure tuples**: a custom
  role built from existing actions needs no schema change. An optional
  `RoleCatalogStore` (InMemory or Prisma) tracks roles, labels and cached actions.
  Permission checks and matrix cells use the underlying grants.
- **Conditions:** time-boxed grants + attribute predicates (`eq ne in nin gt gte
  lt lte`, dot-paths) evaluated against a per-check `context`.
- **Wildcards.** Wildcard membership propagates through nested groups.
  `assignRole(everyone("user"), role)` assigns the role to every user.
- **Field-level ids:** opt-in per object type via `fieldLevelObjects`.
- **Config:** `defaultCheckDepth`, `maxDepthBehavior` (`"throw"` | `"deny"`),
  `logger`, `fieldSeparator`, and `defaultGroupRelation` /
  `defaultHierarchyRelation` (which relation `addMember`/`setParent` use when the
  schema has more than one) plus `nonSubjectTypes` (object types kept out of
  `listSubjects` unless requested via `ofType`).

## Route to Specialized Skill

| Task | Skill |
|---|---|
| Install / first-time setup | `polizy-setup` |
| Define or change the model (relations, actions, fields, hierarchy) | `polizy-schema` |
| Implement a scenario (team access, inheritance, temp access, revocation, fields) | `polizy-patterns` |
| End-user / runtime custom roles, permissions matrix (`RoleRegistry`) | `polizy-patterns` (schema setup via `withRoleScaffold` in `polizy-schema`) |
| Storage adapters (InMemory, Prisma, custom), `polizy/storage-tests`, performance, production | `polizy-storage` |
| Debug unexpected allow/deny, errors | `polizy-troubleshooting` |
| Upgrade Polizy | [Upgrade router](./migrations/README.md) |

## Minimal Example

```typescript
import { defineSchema, AuthSystem, InMemoryStorageAdapter } from "polizy";

// 1. Define schema
const schema = defineSchema({
  relations: {
    owner: { type: "direct" },
    viewer: { type: "direct" },
  },
  actionToRelations: {
    edit: ["owner"],
    view: ["owner", "viewer"],
  },
});

// 2. Create AuthSystem
const authz = new AuthSystem({
  storage: new InMemoryStorageAdapter(),
  schema,
});

// 3. Grant permission (idempotent)
await authz.allow({
  who: { type: "user", id: "alice" },
  toBe: "owner",
  onWhat: { type: "document", id: "doc1" },
});

// 4. Check permission
const canEdit = await authz.check({
  who: { type: "user", id: "alice" },
  canThey: "edit",
  onWhat: { type: "document", id: "doc1" },
});
// => true
```

## Related Skills

- [polizy-setup](../polizy-setup/SKILL.md) — Installation and configuration
- [polizy-schema](../polizy-schema/SKILL.md) — Schema design
- [polizy-patterns](../polizy-patterns/SKILL.md) — Implementation patterns
- [polizy-storage](../polizy-storage/SKILL.md) — Storage adapters
- [polizy-troubleshooting](../polizy-troubleshooting/SKILL.md) — Debugging
