# polizy

[![npm version](https://badge.fury.io/js/polizy.svg)](https://badge.fury.io/js/polizy)

`polizy` is a flexible, [Zanzibar](https://research.google/pubs/pub48190/)-inspired authorization library for Node.js and TypeScript. It lets you model fine-grained permissions as **relationships** between users, groups, and resources — directly in your application, with no separate authorization service to run.

```ts
import { AuthSystem, InMemoryStorageAdapter, defineSchema } from "polizy";

const schema = defineSchema({
  relations: { owner: { type: "direct" }, viewer: { type: "direct" } },
  actionToRelations: { edit: ["owner"], view: ["owner", "viewer"] },
});

const authz = new AuthSystem({ storage: new InMemoryStorageAdapter(), schema });

await authz.allow({ who: { type: "user", id: "alice" }, toBe: "owner", onWhat: { type: "doc", id: "1" } });
await authz.check({ who: { type: "user", id: "alice" }, canThey: "edit", onWhat: { type: "doc", id: "1" } }); // true
```

## Why polizy

* **Embeddable.** Unlike self-hosted services (OpenFGA, Ory Keto, SpiceDB), `polizy` runs in-process — no extra infrastructure.
* **Relationship-based (ReBAC).** Permissions follow relationships: *"alice can edit doc B because she's in team C, which owns folder D, which contains B."*
* **Type-safe schema.** `defineSchema` captures your relations and actions as literal types, so `check`/`allow` autocomplete and reject typos.
* **Groups & hierarchy.** First-class nested groups and parent/child propagation (folders → files), with support for **multiple** group and hierarchy relations.
* **Conditions (time + ABAC).** Grants can be time-boxed (`validUntil`) and/or gated on attribute predicates evaluated against a per-check `context`.
* **Pluggable storage.** Ships an in-memory adapter (tests/dev) and a Prisma adapter (production). Both honor an identical, contract-tested behavior.
* **Fail-closed.** Unknown actions and malformed conditions cannot grant access. By default, exceeding the check depth throws `MaxDepthExceededError`.

## Installation

```bash
npm install polizy      # or: pnpm add polizy / yarn add polizy
```

The Prisma adapter works with Prisma 6 or 7 via `@prisma/client` (an optional peer dependency) or Prisma 8 via `@prisma/orm-postgres` — install one only if you use persistent storage.

## Core concepts

| Concept | Meaning |
|---|---|
| **Subject** | Who is acting — `{ type: "user", id: "alice" }`. A group can also act as a subject. |
| **Object** | What is acted on — `{ type: "doc", id: "1" }`. |
| **Relation** | A stored relationship name (`owner`, `viewer`, `member`, `parent`), typed `direct`, `group`, or `hierarchy`. |
| **Action** | An intent (`view`, `edit`, `delete`) mapped to the relations that grant it. |
| **Tuple** | A stored fact: `(subject, relation, object[, condition])`. |
| **Condition** | Optional constraints on a tuple: a time window and/or attribute predicates. |

`polizy` is **grants-only** (like Zanzibar): there are no "deny" tuples. Model exceptions with narrower relations/objects rather than negative rules (see [Limitations](#limitations)).

## 1. Define a schema

```ts
import { defineSchema } from "polizy";

const schema = defineSchema({
  subjectTypes: ["user", "team"],
  objectTypes: ["document", "folder", "team"],

  relations: {
    owner: { type: "direct" },
    editor: { type: "direct" },
    viewer: { type: "direct" },
    member: { type: "group" },      // links a subject to a group it belongs to
    parent: { type: "hierarchy" },  // links a child object to its parent
  },

  actionToRelations: {
    view: ["viewer", "editor", "owner", "member"],
    edit: ["editor", "owner"],
    delete: ["owner"],
  },

  // How permissions flow from a parent to its children.
  // Only actions that propagate need listing (no empty padding arrays required).
  hierarchyPropagation: {
    view: ["view"], // if you can view the parent, you can view the child
    edit: ["edit"],
  },

  // Uncomment only for base-to-field inheritance (see "Field-level permissions").
  // fieldLevelObjects: ["document"],
  // fieldSeparator defaults to "#"
});
```

`defineSchema` **throws** a `SchemaError` if an action maps to an undefined relation or `hierarchyPropagation` references an undefined action — catching model mistakes at startup.

You can declare **multiple** `group` and `hierarchy` relations (e.g. `member` + `orgMember`, `folderParent` + `orgParent`). `check` traverses them all.

## 2. Choose a storage adapter

```ts
import { InMemoryStorageAdapter } from "polizy";
const storage = new InMemoryStorageAdapter(); // data lost on restart — great for tests
```

For persistence, use the Prisma adapter from `polizy/prisma-storage` (kept separate so the core import never pulls in Prisma). It supports Prisma 6, Prisma 7 (`@prisma/adapter-pg`), and Prisma 8 (`@prisma/orm-postgres`), and accepts either a root client or a transaction client (`tx`):

```ts
import { PrismaStorageAdapter } from "polizy/prisma-storage"; // alias of PrismaAdapter
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const storage = PrismaStorageAdapter(prisma);

// Or bind to an interactive transaction so checks and writes share uncommitted state and RLS:
await prisma.$transaction(async (tx) => {
  const txAuthz = new AuthSystem({ storage: PrismaStorageAdapter(tx), schema });
  // ...
});
```

> `PrismaStorageAdapter` and `PrismaAdapter` name the same factory function. Call it as `PrismaAdapter(prisma)` or `PrismaAdapter(tx)`. For Prisma 7, Prisma 8 (`contract.prisma` + `Jsonb`), and transaction-client details, see [the Prisma storage guide](https://polizy.dev/storage/prisma).

Add a model to your `schema.prisma` (Prisma 6/7). The unique constraint is **required** — it makes grants idempotent:

```prisma
model PolizyTuple {
  id          String  @id @default(cuid())
  subjectType String
  subjectId   String
  relation    String
  objectType  String
  objectId    String
  condition   Json?

  @@unique([subjectType, subjectId, relation, objectType, objectId])
  @@index([objectType, objectId, relation])
  @@index([relation, id])
}
```

The unique key supports subject lookups. The reverse index supports object grants and membership traversal. Use the relation index for selective relation-wide reads and ordered pages. Measure query plans and write costs with representative data.

## 3. Create the AuthSystem

```ts
import { AuthSystem } from "polizy";

const authz = new AuthSystem({
  storage,
  schema,
  defaultCheckDepth: 20,        // max group/hierarchy hops (default 20)
  maxDepthBehavior: "throw",    // "throw" MaxDepthExceededError | "deny" (default "throw")
  logger: console,             // optional; defaults to a no-op (no console noise)
});
```

## 4. Grant & revoke (idempotent)

```ts
// Direct grant
await authz.allow({ who: { type: "user", id: "alice" }, toBe: "owner", onWhat: { type: "document", id: "doc1" } });

// Time-boxed grant
await authz.allow({
  who: { type: "user", id: "bob" },
  toBe: "viewer",
  onWhat: { type: "document", id: "doc1" },
  when: { validUntil: new Date(Date.now() + 3600_000) }, // 1 hour
});

// Bulk
await authz.allowMany([
  { who: { type: "user", id: "carol" }, toBe: "viewer", onWhat: { type: "document", id: "doc1" } },
  { who: { type: "user", id: "dave" },  toBe: "editor", onWhat: { type: "document", id: "doc1" } },
]);

// Groups (pass `as` when the relation is ambiguous and no default is set)
await authz.addMember({ member: { type: "user", id: "carol" }, group: { type: "team", id: "alpha" } });
await authz.removeMember({ member: { type: "user", id: "carol" }, group: { type: "team", id: "alpha" } });

// Hierarchy
await authz.setParent({ child: { type: "document", id: "doc2" }, parent: { type: "folder", id: "fA" } });
await authz.removeParent({ child: { type: "document", id: "doc2" }, parent: { type: "folder", id: "fA" } });

// Revoke
await authz.disallowAllMatching({ who: { type: "user", id: "alice" }, was: "owner", onWhat: { type: "document", id: "doc1" } }); // one tuple
await authz.disallowAllMatching({ onWhat: { type: "document", id: "doc1" } }); // doc1 on either side, including hierarchy links
await authz.disallowAllMatching({ who: { type: "user", id: "bob" } });          // rows where bob is the subject
```

`allow`/`addMember`/`setParent` are **idempotent** on `(subject, relation, object)`. A re-grant with a condition replaces the entire condition. Omitting the condition preserves the old one. As a result, a temporary and a standing grant that differ only by condition can't coexist on the same triple — model "temporary + standing" with **distinct relations** (e.g. `viewer` standing, `temp_viewer` time-boxed).

## 5. Check permissions

```ts
await authz.check({ who: { type: "user", id: "alice" }, canThey: "edit", onWhat: { type: "document", id: "doc1" } });
// → boolean

// Throw instead of returning false
await authz.checkOrThrow({ who, canThey: "edit", onWhat }); // throws NotAuthorizedError

// Batch (e.g. filtering a fetched list)
const [canA, canB] = await authz.checkMany([
  { who, canThey: "view", onWhat: docA },
  { who, canThey: "view", onWhat: docB },
]);
```

Checks traverse direct grants, nested group memberships, hierarchy links and wildcard grants. Repeated reads can share results, but broad or deep graphs still cost more.

### Attribute conditions (ABAC)

Pass a `context`; grants with attribute predicates are evaluated against it:

```ts
await authz.allow({
  who: { type: "user", id: "alice" },
  toBe: "viewer",
  onWhat: { type: "document", id: "doc1" },
  when: { attributes: [{ attribute: "department", operator: "eq", value: "engineering" }] },
});

await authz.check({ who: { type: "user", id: "alice" }, canThey: "view", onWhat: { type: "document", id: "doc1" },
  context: { department: "engineering" } }); // true
```

Operators: `eq`, `ne`, `in`, `nin`, `gt`, `gte`, `lt`, `lte`. `attribute` supports dot-paths (`"user.tier"`). A missing context value or type mismatch fails the predicate (fail-closed). Conditions can combine a time window and predicates (all must pass).

### Public / wildcard access

```ts
import { everyone } from "polizy";
await authz.allow({ who: everyone("user"), toBe: "viewer", onWhat: { type: "document", id: "public" } });
// now any user passes `view` on document:public
```

## 6. List & explain

```ts
// What can this subject access (and with which actions)?
const { accessible } = await authz.listAccessibleObjects({ who: { type: "user", id: "alice" }, ofType: "document" });
// [{ object: { type:"document", id:"doc1" }, actions: ["view","edit",...], parent? }, ...]
//  optional filters: canThey, limit, offset

// Who can perform an action on this object? (reverse expansion; supports limit/offset pagination)
const subjects = await authz.listSubjects({ canThey: "view", onWhat: { type: "document", id: "doc1" }, limit: 50, offset: 0 });

// Existence can short-circuit. Counts cover all matches without pagination.
// A wildcard grant (everyone(type)) counts as one entry, not a per-user expansion.
const isShared = await authz.someoneCan({ canThey: "view", onWhat: { type: "document", id: "doc1" } });
const viewerCount = await authz.countSubjects({ canThey: "view", onWhat: { type: "document", id: "doc1" } });
const docCount = await authz.countAccessibleObjects({ who: { type: "user", id: "alice" }, ofType: "document" });

// Why was a check allowed/denied?
const why = await authz.explain({ who: { type: "user", id: "carol" }, canThey: "view", onWhat: { type: "document", id: "doc1" } });
// { allowed: true, via: { kind: "group", relation: "member", through: {type:"team",id:"alpha"}, via: { kind:"direct", relation:"viewer" } } }

// Raw tuples (paginated)
await authz.listTuples({ subject: { type: "user", id: "alice" } }, { limit: 50, offset: 0 });
```

Without field-level types, listings follow the reachable graph. With field-level types, the engine gathers candidates and verifies them individually. If an object listing reaches a field-enabled parent, it can read all links for each hierarchy relation once to find children linked through fields.

## Batching and performance

For a page of known rows, call `checkMany` once. Pass a bounded, tenant-scoped page of IDs and filter on the server. If a listing supplied the rows, reuse its `actions` instead of checking each row again.

```ts
const visible = await authz.checkMany(
  rows.map(({ id }) => ({
    who, canThey: "view" as const, onWhat: { type: "document" as const, id },
  })),
);
const allowedRows = rows.filter((_, i) => visible[i]);
```

- The batch shares tuple reads. Adapters with `findTuplesBatch` can combine compatible lookups across IDs. Different types, relations and graph levels may still require multiple SQL statements.
- For mixed operations, call `scope.checkMany`, `scope.explain` and other scope methods inside `authz.withReadScope(async scope => …)`. Keep scopes local to one request. Start a fresh scope after writes.
- Graph listings resolve matches before applying `limit` and `offset`. A small page can still traverse a large graph. For raw audits, `listTuples` passes ordinary filters and pagination to storage. Use `relation: ["viewer", "owner"]` to match either relation in one call. Filters with multiple distinct relations paginate in memory after filtering.
- Start with on-demand reads. `preload: true` fetches **every tuple visible to the adapter** and builds indexes in memory. Measure transfer and peak memory before enabling it for a bounded store.
- Use `allowMany` for independent grants. Supported Prisma clients can insert new rows in chunks. Repeated keys or conflicts may require individual upserts. Re-granting without `when` preserves an existing condition.

See the [performance playbook](packages/polizy/skills/polizy-storage/references/PERFORMANCE.md) for query plans, batch examples and measurement. The [database performance reference](DATABASE-PERFORMANCE.md) covers query counts, index tradeoffs and graph traversal costs.

## Consistency & read-after-write

By default operations read live data and reuse matching reads within the operation. To request a snapshot, set `consistency: "strong"` on a supported adapter with appropriate isolation.

```ts
await authz.check({ who, canThey: "edit", onWhat, consistency: "strong" });
await authz.checkMany(requests, { consistency: "strong" });
```

The adapter's optional `withSnapshot` provides isolation. On PostgreSQL, use `PrismaAdapter(prisma, { snapshotIsolationLevel: "RepeatableRead" })` for a consistent view across statements. A root-client snapshot uses its own transaction. For uncommitted writes or transaction-local row-level security, pass `PrismaAdapter(tx)`. The caller's transaction then determines isolation. Adapters without `withSnapshot` fall back to direct reads. See [Prisma storage](apps/docs/docs/storage/prisma.md) for version-specific setup and timeouts.

**Contextual tuples** add trusted facts for one read operation. They still read storage and cannot simulate revocations.

```ts
await authz.check({
  who, canThey: "view", onWhat: doc,
  contextualTuples: [{ subject: who, relation: "viewer", object: doc }],
}); // true, even before the grant is committed
```

Use `condition` on raw tuples, `addMember` and `setParent`. Use `when` on `allow` and `allowMany`. Read options go inline on `check`, `checkOrThrow` and resolved list/count/existence queries. Pass them as the second argument to `explain`, `checkMany` (batch-wide) or `withReadScope` (scope-wide).

## Field-level permissions

Enable `fieldLevelObjects: ["document"]` in the schema for this example. For listed types, an id may carry a field after the separator (default `#`): `document:doc1#summary`. A grant on the **base** object (`doc1`) authorizes its fields (`doc1#summary`) via direct, group, **and** hierarchy paths, while a grant on a specific field stays scoped to that field.

```ts
await authz.allow({ who: manager, toBe: "owner", onWhat: { type: "document", id: "cert1" } });
await authz.allow({ who: employee, toBe: "viewer", onWhat: { type: "document", id: "cert1#strengths" } });

await authz.check({ who: manager,  canThey: "view", onWhat: { type: "document", id: "cert1#strengths" } }); // true (base → field)
await authz.check({ who: employee, canThey: "view", onWhat: { type: "document", id: "cert1#weaknesses" } }); // false (other field)
```

Field ids are validated on write (empty base or empty field throws), and types **not** in `fieldLevelObjects` never split — so ids that naturally contain `#` can't accidentally leak access.

## Runtime custom roles

Some apps let their **end users** define roles in-app — a permissions matrix where
each workspace invents its own "Billing Manager" or "Guide" from a fixed set of
permissions. polizy supports this with **no schema change and no redeploy**: roles
are pure data (the canonical Zanzibar "roles as data" pattern), resolved by group, hierarchy and direct relationships.

Add the scaffold once (keeps your schema fully type-safe), then use `RoleRegistry`:

```ts
import {
  AuthSystem, InMemoryStorageAdapter, defineSchema,
  withRoleScaffold, RoleRegistry, InMemoryRoleCatalog,
} from "polizy";

const base = defineSchema({
  subjectTypes: ["user"],
  objectTypes: ["workspace", "booking"],
  relations: { owner: { type: "direct" }, member: { type: "group" }, parent: { type: "hierarchy" } },
  actionToRelations: { view_bookings: ["owner"], issue_refunds: ["owner"], manage_settings: ["owner"] },
  hierarchyPropagation: { view_bookings: ["view_bookings"], issue_refunds: ["issue_refunds"], manage_settings: ["manage_settings"] },
});

// `grantable` = the actions custom roles may grant. Stays compile-time literal-typed.
const schema = withRoleScaffold(base, { grantable: ["view_bookings", "issue_refunds"] });

const authz = new AuthSystem({ storage: new InMemoryStorageAdapter(), schema });
const roles = new RoleRegistry(authz, schema, { catalog: new InMemoryRoleCatalog() });

// Create a role at runtime (the name is a string; the actions are type-checked).
const billing = await roles.defineRole({
  tenant: { type: "workspace", id: "acme" },
  name: "billing_manager",
  can: ["view_bookings", "issue_refunds"], // 'isue_refunds' → compile error
});
await roles.assignRole({ type: "user", id: "alice" }, billing);
await authz.setParent({ child: { type: "booking", id: "bk1" }, parent: { type: "workspace", id: "acme" } });

// Checking is the ordinary check() — no new verb.
await authz.check({ who: { type: "user", id: "alice" }, canThey: "issue_refunds", onWhat: { type: "booking", id: "bk1" } }); // true (booking belongs to workspace:acme)
```

The scaffold adds a `role` object type, a reserved `assignee` group relation
(`user --assignee--> role`), and one `cap_<action>` relation per grantable action
(`role --cap_<action>--> resource`). A workspace-scoped capability flows down to the
workspace's resources via `hierarchyPropagation` — so `setParent` each resource under
its workspace (or check coarse permissions against the workspace directly).

`RoleRegistry` methods: `defineRole`, `grantToRole` / `revokeFromRole` (toggle a
permission), `assignRole` / `unassignRole`, `deleteRole` (cascades caps + members),
`listRoles`, `getRolePermissions`, `listRoleMembers`, and `permissionMatrix(tenant)`
(one capability read plus an optional catalog lookup). The matrix shows grants on the tenant. Use `getRolePermissions` for grants across resources.

Registries sharing one catalog instance serialize `assignRole` and `deleteRole` for the same role. If writers use separate catalog instances or processes, coordinate them in the database. A shared table alone does not provide this ordering.

* **Type-safety:** the `grantable` actions stay a compile-time `GrantableAction<S>`
  union; only the role *name* is a runtime string, and roles come back as a branded
  `RoleRef` so a role can't be confused with a resource.
* **Multi-tenancy:** use `roles.roleRef(tenant, name)` for tenant-scoped role IDs so
  two workspaces can define identically-named roles with different permissions.
* **Wildcards:** `assignRole(everyone("user"), role)` grants a role to every user.
* **Persistence:** `InMemoryRoleCatalog`, or `PrismaRoleCatalog` from
  `polizy/prisma-storage` (add the `PolizyRole` model). The catalog tracks role
  existence + labels so empty roles stay listable; the engine never reads it.
* **Custom relations/verbs:** adding genuinely *new* permission verbs per tenant is a
  schema concern (as in every ReBAC system) — the scaffold covers runtime *roles*
  built from your known action vocabulary, which is the common case.

A runnable demo (permissions matrix UI + headless walkthrough) lives in
`examples/permissions-matrix`.

## Custom storage adapters

Implement the `StorageAdapter` interface (`write`, `delete`, `findTuples`, `findSubjects`, `findObjects`). `write` must be idempotent on `(subject, relation, object)`, and `delete` must apply every supplied filter. When `who` is specified, `onWhat` matches only the object. Without `who`, `onWhat` matches either endpoint. An empty filter deletes nothing. The package publishes its shared contract test suite at `polizy/storage-tests` — `import { defineStorageAdapterTestSuite } from "polizy/storage-tests"` and run it against your adapter (it registers node:test cases; see src for the expected context shape). Optionally implement `withSnapshot` to enable `consistency: "strong"` (see [Consistency & read-after-write](#consistency--read-after-write)); without it, strong checks transparently fall back to live reads.

For set-based lookups implement `findTuplesBatch?(query: TupleBatch)` on the adapter and its snapshot reader. Return the same stored tuples as the individual lookups, including conditions and stable per-ID order. Apply the same tenant filters to both read methods and bind them to the same transaction. See [custom adapter examples](packages/polizy/skills/polizy-storage/references/CUSTOM-ADAPTERS.md#batch-lookups).

## Limitations

* **Grants-only.** No deny tuples; model exceptions with narrower relations/objects.
* **Conditions** cover time windows and attribute predicates — not a full policy language.
* **No cross-operation consistency tokens.** Snapshot isolation applies within an operation or scope. Replica lag and other transactions can affect subsequent requests.

## Examples

See `packages/polizy/src/scenarios/*.test.ts` for runnable scenarios covering RBAC, ABAC, nested groups, hierarchy propagation, field-level permissions, and reorganizations.

## License

MIT
