---
name: polizy-schema
description: Schema design guide for polizy authorization. Use when defining relations, actions, action mappings, hierarchy propagation, or modifying authorization models. Covers graph performance, direct, group, and hierarchy relation types.
license: MIT
metadata:
  author: bratsos
  version: "0.9.0"
  repository: https://github.com/bratsos/polizy
---

# Polizy Schema Design

The schema is the heart of polizy. It defines your authorization model: what relationships exist and what actions they enable.

## When to Apply

- User says "design permissions schema" or "define authorization model"
- User asks "what relations do I need for X"
- User says "add new relation" or "add new action"
- User is confused about relation types (direct vs group vs hierarchy)
- User wants to modify a schema
- User asks about `defineSchema` or `actionToRelations`

## Cost of the model

Model a shared audience once with reusable group memberships. Link children to a parent when access should follow the parent. Copying inherited grants onto each user changes revocation behavior. For large graphs, measure both deep denials and wide grants. Each extra relation, nested membership or ancestor can add work. Wildcard groups can broaden reverse listings. Declaring `fieldLevelObjects` anywhere in the schema can make listings verify candidates individually. Enable it only for intended base-to-field inheritance. See the [performance playbook](../polizy-storage/references/PERFORMANCE.md).

## Priority Table

| Priority | Decision | Impact |
|----------|----------|--------|
| Critical | Choose correct relation types | Wrong type = broken inheritance |
| Critical | Map all actions to defined relations | Dangling reference = `defineSchema` throws `SchemaError` at startup |
| Critical | Declare `fieldLevelObjects` if you use `#` field ids | Unlisted types treat `doc1#field` as a literal ID |
| Important | Configure hierarchyPropagation | Without it, no parent→child inheritance |
| Important | Name multiple group/hierarchy relations clearly | Disambiguate writes with `as` or a configured default |
| Important | Use semantic names | Clarity for future maintainers |
| Optional | Keep schema minimal | Start simple, expand as needed |

## Schema Structure

Only explicitly declared names count. A JavaScript property such as `constructor` is valid only if declared in the schema. `defineSchema` rejects references to missing relations or actions. Checks deny unknown actions, and writes reject unknown relations.

```typescript
import { defineSchema } from "polizy";

const schema = defineSchema({
  // 0. Optional: declare the universe of types (powers stronger inference)
  subjectTypes: ["user", "team"],
  objectTypes: ["document", "folder", "team"],

  // 1. Define relationship types
  relations: {
    owner: { type: "direct" },     // Direct permission
    editor: { type: "direct" },
    viewer: { type: "direct" },
    member: { type: "group" },     // Group membership
    parent: { type: "hierarchy" }, // Parent-child resources
  },

  // 2. Map actions to relations that grant them
  actionToRelations: {
    delete: ["owner"],
    edit: ["owner", "editor"],
    view: ["owner", "editor", "viewer"],
  },

  // 3. Optional: Define hierarchy propagation
  hierarchyPropagation: {
    view: ["view"],   // view on parent → view on child
    edit: ["edit"],   // edit on parent → edit on child
  },

  // 4. Optional: opt in to field-level ids ("document:doc1#summary").
  //    ONLY listed types split on the separator — secure by default.
  fieldLevelObjects: ["document"],
  // fieldSeparator defaults to "#"
});
```

`defineSchema` throws `SchemaError` if an action references an undefined relation
or `hierarchyPropagation` references an undefined action. List only the actions that
propagate in `hierarchyPropagation`. TypeScript checks both keys and values.

## Relation Types Quick Reference

| Type | Purpose | Example | Use When |
|------|---------|---------|----------|
| `direct` | User → Resource | alice is owner of doc1 | Specific user needs specific resource access |
| `group` | User → Group membership | alice is member of engineering | Team-based access, organizational structure |
| `hierarchy` | Resource → Parent resource | doc1's parent is folder1 | Folder/file, project/task, inherited permissions |

See [RELATION-TYPES.md](references/RELATION-TYPES.md) for detailed explanations.

## Common Schema Patterns

### Basic Document Access
```typescript
const schema = defineSchema({
  relations: {
    owner: { type: "direct" },
    editor: { type: "direct" },
    viewer: { type: "direct" },
  },
  actionToRelations: {
    delete: ["owner"],
    edit: ["owner", "editor"],
    view: ["owner", "editor", "viewer"],
  },
});
```

### Team-Based Access
```typescript
const schema = defineSchema({
  relations: {
    owner: { type: "direct" },
    editor: { type: "direct" },
    viewer: { type: "direct" },
    member: { type: "group" },  // Required for addMember()
  },
  actionToRelations: {
    manage: ["owner"],
    edit: ["owner", "editor"],
    view: ["owner", "editor", "viewer"],
  },
});
```

### Hierarchical Resources (Folders/Files)
```typescript
const schema = defineSchema({
  relations: {
    owner: { type: "direct" },
    editor: { type: "direct" },
    viewer: { type: "direct" },
    parent: { type: "hierarchy" },  // Required for setParent()
  },
  actionToRelations: {
    delete: ["owner"],
    edit: ["owner", "editor"],
    view: ["owner", "editor", "viewer"],
  },
  hierarchyPropagation: {
    view: ["view"],  // CRITICAL: Without this, no inheritance
    edit: ["edit"],
  },
});
```

### Full-Featured Schema
```typescript
const schema = defineSchema({
  relations: {
    // Direct permissions
    owner: { type: "direct" },
    editor: { type: "direct" },
    viewer: { type: "direct" },
    commenter: { type: "direct" },

    // Group membership
    member: { type: "group" },

    // Hierarchy
    parent: { type: "hierarchy" },
  },
  actionToRelations: {
    // Destructive
    delete: ["owner"],
    transfer: ["owner"],

    // Modification
    edit: ["owner", "editor"],
    comment: ["owner", "editor", "commenter"],

    // Read
    view: ["owner", "editor", "viewer", "commenter"],
  },
  hierarchyPropagation: {
    view: ["view"],
    edit: ["edit"],
    comment: ["comment"],
  },
});
```

## Decision Guide: Which Relation Type?

```
Need to grant access to a specific user on a specific resource?
  → Use "direct" relation (owner, editor, viewer)

Need users to inherit access from a team/department?
  → Use "group" relation (member)
  → Add users to groups with addMember()
  → Grant group access with allow()

Need child resources to inherit parent permissions?
  → Use "hierarchy" relation (parent)
  → Set parent with setParent()
  → Configure hierarchyPropagation
```

## Multiple Group / Hierarchy Relations

A schema can declare **more than one** `group` relation and/or **more than
one** `hierarchy` relation. `check()` traverses all of them. This lets you model
distinct membership/containment axes — e.g. team membership *and* org
membership, or a document's folder parent *and* its owning org.

```typescript
const schema = defineSchema({
  relations: {
    owner: { type: "direct" },
    viewer: { type: "direct" },

    // Two group axes
    member: { type: "group" },       // user → team
    orgMember: { type: "group" },    // user → organization

    // Two hierarchy axes
    folderParent: { type: "hierarchy" },  // document → folder
    orgParent: { type: "hierarchy" },     // folder/document → org
  },
  actionToRelations: {
    view: ["owner", "viewer", "member", "orgMember"],
    edit: ["owner"],
  },
  hierarchyPropagation: {
    view: ["view"],
  },
});
```

**Disambiguating writes with `as`.** Specify a relation with `as` or configure
`defaultGroupRelation` and `defaultHierarchyRelation`. Polizy infers a single
eligible relation and throws `SchemaError` if the choice is ambiguous.

```typescript
// Ambiguous → must specify which group/hierarchy relation
await authz.addMember({ member: user, group: team, as: "member" });
await authz.addMember({ member: user, group: org,  as: "orgMember" });
await authz.setParent({ child: doc, parent: folder, as: "folderParent" });
await authz.setParent({ child: folder, parent: org, as: "orgParent" });

// removeMember / removeParent take `as` too
await authz.removeMember({ member: user, group: team, as: "member" });
```

TypeScript checks the declared relation name. Polizy validates the relation kind at runtime and throws `SchemaError` on a mismatch.

## Runtime Custom Roles (withRoleScaffold)

Reserve distinct names for the assignee group and each generated capability. A collision between `assigneeRelation` and a generated `cap_<action>` raises `SchemaError`.

Runtime roles bundle actions from your schema. `withRoleScaffold` preserves
literal types and adds the following elements.

- a `role` object type,
- a reserved `assignee` **group** relation (`user --assignee--> role`),
- one `cap_<action>` **direct** relation per grantable action, appended to that
  action's `actionToRelations`.

Defaults: `roleType: "role"`, `assigneeRelation: "assignee"`, `capPrefix: "cap_"`
(all overridable). It throws `SchemaError` if the `assignee` relation name
collides, a `cap_<action>` relation collides, or a grantable action isn't already
present in `actionToRelations`.

`check()` follows assignment and capability tuples from the user through the
role to the resource. The optional `PolizyRole` catalog holds metadata and
stays off the authorization path.

Grantable actions stay **literal-typed**: `GrantableAction<S>` is the compile-time
union of scaffolded actions, so `defineRole({ can })`, `grantToRole(role, action)`,
and `check({ canThey })` reject typos at compile time. Only the role *name* is a
runtime string.

```typescript
import { defineSchema, withRoleScaffold, AuthSystem } from "polizy";

const base = defineSchema({
  objectTypes: ["document", "workspace", "role"],
  relations: {
    owner: { type: "direct" },
    editor: { type: "direct" },
    viewer: { type: "direct" },
    member: { type: "group" },       // team membership
    parent: { type: "hierarchy" },
  },
  actionToRelations: {
    delete: ["owner"],
    edit: ["owner", "editor"],
    view: ["owner", "editor", "viewer"],
  },
  hierarchyPropagation: { view: ["view"], edit: ["edit"] },
});

// Make edit/view/delete grantable via runtime roles.
const schema = withRoleScaffold(base, {
  grantable: ["edit", "view", "delete"],
});
// The scaffold defines a `role` type, an `assignee` group relation, and
// cap_edit / cap_view / cap_delete direct relations appended to those actions.

const authz = new AuthSystem({
  schema,
  storage,
  // Optional explicit default. Inference excludes the reserved assignee relation.
  defaultGroupRelation: "member",
});
```

### AuthSystem configuration

- **`defaultGroupRelation?`** — the relation `addMember` and `removeMember` use
  when `as` is omitted. Inference excludes the scaffold's reserved `assignee`
  relation. Set a default when multiple eligible group relations are present.
- **`defaultHierarchyRelation?`** — same idea for `setParent`/`removeParent` when
  there is more than one hierarchy relation.
- **`nonSubjectTypes?`** — object types that must NOT surface in `listSubjects`
  unless explicitly requested via `ofType`. The scaffold's `role` type is added
  automatically, so role objects never leak as subjects.

Passing a `defaultGroupRelation`/`defaultHierarchyRelation` that isn't a relation
of that kind throws `SchemaError` at construction.

### Wildcard membership through groups

Assigning `everyone(type)` to a group or role grants its permissions to every
subject of that type. This applies to `check()`, `explain()` and
`listAccessibleObjects`. See [Runtime roles](../polizy-patterns/references/RUNTIME-ROLES.md)
for `RoleRegistry` and catalog examples.

## Field-Level Objects

For field-enabled types, writes validate both endpoints. A malformed ID such as `#title` or `doc1#` raises `SchemaError` even when it appears as a member or child. `allowMany` validates the whole batch before writing any grant.

Field-level identifiers let an object id carry a field after the separator
(default `#`): `document:doc1#summary`. A grant on the **base** object (`doc1`)
authorizes its fields (`doc1#summary`) — via direct, group, **and** hierarchy
paths — while a grant on a specific field stays scoped to that field.

Field IDs are opt-in. Only types listed in `fieldLevelObjects` split on the separator. All other types treat `#` as a literal character.

```typescript
const schema = defineSchema({
  objectTypes: ["document", "folder"],
  relations: {
    owner: { type: "direct" },
    viewer: { type: "direct" },
    parent: { type: "hierarchy" },
  },
  actionToRelations: {
    view: ["owner", "viewer"],
    edit: ["owner"],
  },
  hierarchyPropagation: { view: ["view"] },

  fieldLevelObjects: ["document"], // only "document" ids may carry "#field"
  fieldSeparator: "#",             // default; override if "#" is meaningful in your ids
});
```

- Omit `fieldLevelObjects` to disable field ids entirely.
- Field ids are validated on write — an empty base or empty field throws.
- See [polizy-patterns](../polizy-patterns/SKILL.md) for field-level recipes.

## Conditions: Time Windows + Attribute Predicates (ABAC)

Conditions are attached to tuples **at grant time** (not in the schema), but
schema authors should know the shape because conditions decide whether a
matching tuple actually grants access. A tuple grants access only while its
condition is valid: within the optional time window **AND** with every attribute
predicate satisfied by the per-check `context`. Evaluation is **fail-closed** (a
missing context value or type mismatch fails the predicate).

```typescript
type Condition = {
  validSince?: Date;          // time window (inclusive lower bound)
  validUntil?: Date;          // time window (exclusive upper bound)
  attributes?: AttributePredicate[]; // ALL must pass (logical AND)
};

type AttributePredicate =
  | { attribute: string; operator: "eq" | "ne"; value: JsonScalar }
  | { attribute: string; operator: "in" | "nin"; value: JsonScalar[] }
  | { attribute: string; operator: "gt" | "gte" | "lt" | "lte"; value: number };
```

TypeScript checks the value against the comparison operator. Use a scalar for `eq` and `ne`, an array for `in` and `nin`, and a number for inequalities.

```typescript
// Grant engineering one hour of access.
await authz.allow({
  who: user, toBe: "viewer", onWhat: doc,
  when: {
    validUntil: new Date(Date.now() + 3_600_000),
    attributes: [{ attribute: "department", operator: "eq", value: "engineering" }],
  },
});
await authz.check({ who: user, canThey: "view", onWhat: doc,
  context: { department: "engineering" } }); // true
```

**Schema-design implication:** `allow()` is idempotent on
`(subject, relation, object)`. Supplying `when` replaces the condition. Omitting
it preserves the condition. Temporary and standing grants that differ **only** by
condition therefore can't coexist on the same triple — model "temporary +
standing" as **distinct relations** (e.g. `viewer` standing, `temp_viewer`
time-boxed). See [polizy-patterns](../polizy-patterns/SKILL.md) for the recipe.

## Common Mistakes

| Mistake | Symptom | Fix |
|---------|---------|-----|
| Action references undefined relation | `defineSchema` throws `SchemaError` at startup | Define the relation, or remove it from the action's array |
| `hierarchyPropagation` references undefined action | `defineSchema` throws `SchemaError` at startup | Use only actions that exist in `actionToRelations` |
| Action not listed in actionToRelations | `check()` returns false (unknown action denies) | Add the action and map it to relations |
| No group relation | `addMember()` throws `SchemaError` | Add a group relation to schema |
| No hierarchy relation | `setParent()` throws `SchemaError` | Add a hierarchy relation to schema |
| Several eligible group or hierarchy relations and no default | `addMember()` or `setParent()` throws `SchemaError` when `as` is omitted | Pass `as` or configure `defaultGroupRelation` or `defaultHierarchyRelation` |
| Scaffolding an action not in `actionToRelations` | `withRoleScaffold` throws `SchemaError` | Only list `grantable` actions that already exist in `actionToRelations` |
| Using `#` ids without `fieldLevelObjects` | `doc1#field` is a literal ID with no base fallback | Add the type to `fieldLevelObjects` |
| Missing hierarchyPropagation | Parent permissions don't flow to children | Add hierarchyPropagation config |
| Using generic names ("access") | Can't distinguish read/write | Use semantic names (viewer, editor) |

## Related Skills

- [polizy-patterns](../polizy-patterns/SKILL.md) - Scenario recipes: team access, folder inheritance, field-level permissions, temporary/ABAC grants, revocation
- [polizy-troubleshooting](../polizy-troubleshooting/SKILL.md) - Schema debugging

## References

- [RELATION-TYPES.md](references/RELATION-TYPES.md) - Deep dive into each relation type
- [SCHEMA-EXAMPLES.md](references/SCHEMA-EXAMPLES.md) - 10+ domain-specific schema examples
- [TYPE-SAFETY.md](references/TYPE-SAFETY.md) - TypeScript generics and type inference
