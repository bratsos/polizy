---
title: Runtime Custom Roles
sidebar_position: 3
---

# Runtime Custom Roles

Sometimes you want your **end users** to define their own roles — a settings page
where each workspace builds a "Billing Manager" or "Guide" from a set of
permissions, like this:

> **Permissions matrix** — _What each role can do across the workspace · click a cell to toggle_
>
> |                 | Admin | Ops | Finance | Guide | Support |
> |-----------------|:-----:|:---:|:-------:|:-----:|:-------:|
> | View bookings   |   ✓   |  ✓  |    ✓    |   ✓   |    ✓    |
> | Edit bookings   |   ✓   |  ✓  |    —    |   —   |    ✓    |
> | Issue refunds   |   ✓   |  —  |    ✓    |   —   |    —    |
> | Manage settings |   ✓   |  —  |    —    |   —   |    —    |

Treat each role as a named set of permissions. The schema defines the available actions, which form the rows of the matrix. Each column is a role that a workspace can create or edit at runtime.

The registry stores role assignments and capabilities as tuples. You can define a role from any combination of grantable actions. Defining an action with its own semantics belongs in the schema.

## 1. Add the role scaffold

`withRoleScaffold` merges a generic role scaffold into your schema while keeping
its literal types. You pass `grantable` — the actions custom roles may grant
(your fixed permission rows):

```ts
import { defineSchema, withRoleScaffold } from "polizy";

const base = defineSchema({
  subjectTypes: ["user"],
  objectTypes: ["workspace", "booking"],
  relations: {
    owner: { type: "direct" },
    member: { type: "group" },
    parent: { type: "hierarchy" },
  },
  actionToRelations: {
    view_bookings: ["owner"],
    edit_bookings: ["owner"],
    issue_refunds: ["owner"],
    manage_settings: ["owner"],
  },
  // Workspace-scoped capabilities flow down to the workspace's bookings.
  hierarchyPropagation: {
    view_bookings: ["view_bookings"],
    edit_bookings: ["edit_bookings"],
    issue_refunds: ["issue_refunds"],
    manage_settings: ["manage_settings"],
  },
});

export const schema = withRoleScaffold(base, {
  grantable: ["view_bookings", "edit_bookings", "issue_refunds", "manage_settings"],
});
```

The scaffold supplies these definitions.

- a `role` object type,
- a reserved `assignee` **group** relation (`user --assignee--> role`), and
- one `cap_<action>` **direct** relation per grantable action
  (`role --cap_<action>--> resource`), appended to that action's
  `actionToRelations`.

For a booking, the resolver follows the path
`user --assignee--> role --cap_<action>--> workspace`, with hierarchy propagation
carrying a workspace-scoped capability down to its bookings.

The reserved assignee relation and generated capability relations must have distinct, unused names. For example, granting `view_bookings` with the default prefix reserves `cap_view_bookings`. Choosing that name for `assigneeRelation` raises `SchemaError`.

## 2. Create the AuthSystem

```ts
import { AuthSystem, InMemoryStorageAdapter } from "polizy";

const authz = new AuthSystem({
  storage: new InMemoryStorageAdapter(),
  schema,
  // Use "member" for team memberships. The registry uses "assignee" for roles.
  defaultGroupRelation: "member",
});
```

:::note[Why `defaultGroupRelation`?]

The `addMember` and `removeMember` helpers use an explicit `as` first, then
`defaultGroupRelation`. Otherwise they infer the sole eligible group relation.
The role scaffold excludes its `assignee` relation from inference.

:::

## 3. Define and assign roles with `RoleRegistry`

A `RoleRegistry` accepts role names at runtime. TypeScript checks each role's
actions against the `GrantableAction` union.

```ts
import { RoleRegistry, InMemoryRoleCatalog } from "polizy";

const roles = new RoleRegistry(authz, schema, {
  catalog: new InMemoryRoleCatalog(),
});

// Create a role for one workspace.
const billing = await roles.defineRole({
  tenant: { type: "workspace", id: "acme" },
  name: "billing_manager",
  label: "Billing Manager",
  can: ["view_bookings", "issue_refunds"], // 'isue_refunds' → compile error
});

// Assign a user to it.
await roles.assignRole({ type: "user", id: "alice" }, billing);
```

## 4. Toggle permissions (the matrix)

Each cell in a permissions matrix is one idempotent grant/revoke:

```ts
await roles.grantToRole(billing, "edit_bookings");   // tick the cell
await roles.revokeFromRole(billing, "edit_bookings"); // untick it
```

`permissionMatrix(tenant)` reads the tenant's capability tuples once. Reuse the result for every cell. A batch-capable adapter can filter capability relations in storage, avoiding unrelated child links. With a catalog, it also looks up roles and labels. A role with access only to a specific booking has an empty column in the workspace matrix.

```ts
const matrix = await roles.permissionMatrix({ type: "workspace", id: "acme" });
// matrix.permissions → the fixed action rows
// matrix.roles       → [{ name, label, can: Set<action> }, ...] columns
```

Note that `permissionMatrix` retrieves **tenant-scoped** capabilities only (i.e. permissions granted on that specific tenant object, such as the workspace). In contrast, the `getRolePermissions(role)` method is broader, reporting capabilities across **all** objects that the role has been granted access on throughout the system.

Other registry methods: `unassignRole`, `deleteRole` (cascades capabilities and
memberships), `listRoles`, `listRoleMembers`, and `roleRef(tenant, name)`.

## 5. Check permissions

Use `authz.check` for role-based access.

```ts
await authz.check({
  who: { type: "user", id: "alice" },
  canThey: "issue_refunds",
  onWhat: { type: "booking", id: "bk-101" }, // booking parented to workspace:acme
}); // → true
```

For per-resource checks to resolve, the resource must belong to the tenant via the
hierarchy (`setParent({ child: booking, parent: workspace })`) and the action must
be in `hierarchyPropagation`. For coarse, workspace-wide permissions you can also
check directly against the workspace object.

## Type safety

- The **`grantable` actions stay literal-typed** — `defineRole({ can })`,
  `grantToRole(role, action)`, and `check({ canThey })` all autocomplete and reject
  typos at compile time. Custom roles are *dynamic compositions of statically-known
  actions*.
- The role **identity** is a branded `RoleRef`, so a role can't be confused with an
  ordinary resource.
- With a catalog, `assignRole` throws for an unknown role name.

## Multi-tenancy

Role ids are tenant-namespaced (`workspace:acme/billing_manager` vs
`workspace:globex/billing_manager`), so two workspaces can define identically-named
roles with completely different permissions, on one shared `AuthSystem`.

Use `roles.roleRef(tenant, name)` to construct role references. The role name must be non-empty. Both the role name and the tenant ID must exclude `/`, the separator between the tenant key and role name.

Tenant types containing `:` or `/` use a URI-encoded JSON pair for the tenant key. Other tenant types use the `type:id` format.

## Wildcard roles

Grant a role to **every** user with a wildcard assignment:

```ts
import { everyone } from "polizy";

await roles.assignRole(everyone("user"), guideRole); // everyone is a Guide
```

## Concurrent membership changes

Registries sharing a catalog instance serialize `assignRole` and `deleteRole` for the same role. Deletion waits for an assignment in progress. Assigning a deleted role fails the catalog check. For separate catalog instances, independent transactions or other processes, coordinate these operations in your database with a shared lock or serializable transaction and retry conflicts.

## Persisting the catalog

The catalog tracks role existence and labels so permission-less roles stay
listable (the engine never reads it — capabilities and assignments live in your
storage adapter as tuples). Use `InMemoryRoleCatalog`, or `PrismaRoleCatalog` from
`polizy/prisma-storage`:

```ts
import { PrismaRoleCatalog } from "polizy/prisma-storage";

const roles = new RoleRegistry(authz, schema, {
  catalog: PrismaRoleCatalog(prisma), // add the PolizyRole model to schema.prisma
});
```

```prisma
model PolizyRole {
  id      String  @id @default(cuid())
  tenant  String
  key     String
  label   String?
  actions Json

  @@unique([tenant, key])
}
```

## Try it

A full runnable demo — a click-to-toggle permissions matrix with add/delete role,
member assignment, per-tenant divergence, and a live check + explain — lives in
[`examples/permissions-matrix`](https://github.com/bratsos/polizy/tree/main/examples/permissions-matrix),
running a real Postgres in the browser via PGlite.

```bash
pnpm --filter example-permissions-matrix dev
```
