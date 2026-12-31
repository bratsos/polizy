---
title: Quickstart
sidebar_position: 3
---

# Quickstart

Build a document sharing system where users can view, edit or delete documents based on their relationships. The in-memory adapter lets you run the example without a database.

## The Complete Example

Save this code as `quickstart.mjs` and run `node quickstart.mjs` from the directory where you installed polizy.

```typescript
import { defineSchema, AuthSystem, InMemoryStorageAdapter } from "polizy";

async function main() {
  // 1. Describe your permission model.
  const schema = defineSchema({
    subjectTypes: ["user"],
    objectTypes: ["document"],
    relations: {
      owner: { type: "direct" },
      editor: { type: "direct" },
      viewer: { type: "direct" },
    },
    actionToRelations: {
      view: ["viewer", "editor", "owner"],
      edit: ["editor", "owner"],
      delete: ["owner"],
    },
  });

  // 2. Create the AuthSystem with in-memory storage.
  const authz = new AuthSystem({ storage: new InMemoryStorageAdapter(), schema });
  const alice = Object.freeze({ type: "user", id: "alice" });
  const bob = Object.freeze({ type: "user", id: "bob" });
  const readme = Object.freeze({ type: "document", id: "readme" });

  // 3. Grant both relationships.
  await authz.allowMany([
    { who: alice, toBe: "owner", onWhat: readme },
    { who: bob, toBe: "viewer", onWhat: readme },
  ]);

  // 4. Ask related questions in one call.
  const [aliceCanEdit, bobCanEdit, bobCanView] = await authz.checkMany([
    { who: alice, canThey: "edit", onWhat: readme },
    { who: bob, canThey: "edit", onWhat: readme },
    { who: bob, canThey: "view", onWhat: readme },
  ]);
  console.log("Can Alice edit?", aliceCanEdit); // true
  console.log("Can Bob edit?", bobCanEdit); // false
  console.log("Can Bob view?", bobCanView); // true
}

main().catch(console.error);
```

Let's break down how this works step-by-step.

---

## Step 1: Describe your permission model

First, we define a **schema**. The schema represents the rules of your application's world: what kinds of things exist, how they relate to one another, and what actions those relationships allow.

```typescript
const schema = defineSchema({
  subjectTypes: ["user"],
  objectTypes: ["document"],
  relations: {
    owner: { type: "direct" },
    editor: { type: "direct" },
    viewer: { type: "direct" },
  },
  actionToRelations: {
    view: ["viewer", "editor", "owner"],
    edit: ["editor", "owner"],
    delete: ["owner"],
  },
});
```

- **`subjectTypes` & `objectTypes`**: We define our actors (`user`) and the resources they act upon (`document`).
- **`relations`**: These are the basic facts we can store. In this example, we define three direct relationships: `owner`, `editor`, and `viewer`.
- **`actionToRelations`**: This maps the actions you want to check (like `view`, `edit`, or `delete`) to the relations that grant them. For example, editing a document requires someone to be either its `editor` or `owner`.

:::tip[Schema Safety]

If you reference a relation in `actionToRelations` that is not defined in `relations`, `defineSchema` will immediately throw a `SchemaError` at startup. This prevents typos and keeps your authorization rules consistent!

:::

---

## Step 2: Create the AuthSystem

Once the schema is defined, we initialize the `AuthSystem`. The `AuthSystem` is the primary interface you will interact with in your codebase to grant permissions and check access.

```typescript
const authz = new AuthSystem({ storage: new InMemoryStorageAdapter(), schema });
```

Here, we pass in the schema we created in Step 1, along with the `InMemoryStorageAdapter` we selected during installation.

---

## Step 3: Grant relationships

Use `authz.allow` for one grant. When you know several grants at once, `authz.allowMany` lets the adapter write them together. In this example Alice owns the readme and Bob can view it. Repeating the same grants does not create duplicates.

```typescript
await authz.allowMany([
  { who: alice, toBe: "owner", onWhat: readme },
  { who: bob, toBe: "viewer", onWhat: readme },
]);
```

---

## Step 4: Ask questions

For one question use `authz.check({ who: alice, canThey: "edit", onWhat: readme })`. For several, use `checkMany` to share reads and return answers in input order.

```typescript
const [aliceCanEdit, bobCanEdit, bobCanView] = await authz.checkMany([
  { who: alice, canThey: "edit", onWhat: readme },
  { who: bob, canThey: "edit", onWhat: readme },
  { who: bob, canThey: "view", onWhat: readme },
]);
```

The result is `[true, false, true]`. Owners can edit. Viewers can view, but cannot edit. See [performance guidance](../performance/overview.md) for larger batches and database-backed readers.

:::note[Raising Errors Instead]

If you prefer throwing an error instead of returning a boolean when a check fails, you can use `await authz.checkOrThrow(...)` which will throw a `NotAuthorizedError`.

:::

---

## What You Learned

In this quickstart, you successfully:
* Defined a type-safe **Schema** mapping actions to relationships.
* Initialized an **AuthSystem** using an in-memory storage adapter.
* Created relationship facts with **`authz.allowMany`**.
* Checked permissions using **`authz.checkMany`** and observed how rules mapped in the schema are enforced.

## Where to Next?

* **[Core Concepts](../core-concepts/overview.md)** — Dive deeper into subjects, objects, relations, and how polizy resolves checks.
* **[Guides Overview](../guides/overview.md)** — Learn how to model real-world patterns like nested folders, user groups, and temporary access.
