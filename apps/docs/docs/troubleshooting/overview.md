---
title: Troubleshooting
sidebar_position: 1
---

# Troubleshooting

If polizy isn't behaving as you expect, don't worry. This guide covers the most common gotchas, error messages, and configuration issues you might encounter.

:::tip[First Step: Use `explain()`]

When a permission check returns an unexpected result, your first tool should always be the `explain()` API. It returns a granting path on success and `via: null` on denial.

```ts
const explanation = await authz.explain({
  who: { type: "user", id: "alice" },
  canThey: "edit",
  onWhat: { type: "document", id: "doc1" }
});

console.log(explanation);
// A granting path, or null if none was found
```
For details on interpreting traces, see [Listing & Debugging](../guides/listing-and-debugging.md).

:::

---

## check() returns false but I expected true

* **Symptom:** A check returns `false` when you believe the subject should have access.
* **Cause:** The permission grant (relationship tuple) might be missing, or your schema does not map the checked action to the relation you granted.
* **Fix:** 
  1. Use the same subject, object, action and trusted context in `explain()`. A denial does not include a step-by-step trace.
  2. Verify that your schema's `actionToRelations` mapping associates the action (e.g., `edit`) with the relation you granted (e.g., `owner`).
  3. Query your storage backend or use `listTuples()` to confirm the relationship tuple actually exists in the database.

For more information, see [Listing & Debugging](../guides/listing-and-debugging.md).

---

## MaxDepthExceededError thrown

* **Symptom:** A check fails and throws a `MaxDepthExceededError`.
* **Cause:** The evaluation reached the depth limit while traversing group memberships or parent-child hierarchies. The default `defaultCheckDepth` is 20.
* **Fix:**
  * If your nested hierarchy is legitimately deeper than 20 levels, raise `defaultCheckDepth` in your `AuthSystem` configuration:
    ```ts
    const authz = new AuthSystem({
      storage,
      schema,
      defaultCheckDepth: 30, // Increase depth limit
    });
    ```
  * If you want checks to fail silently with `false` instead of throwing an error when the depth limit is reached, set `maxDepthBehavior: "deny"`:
    ```ts
    const authz = new AuthSystem({
      storage,
      schema,
      maxDepthBehavior: "deny", // Returns false instead of throwing MaxDepthExceededError
    });
    ```
  * Check your relationship graph for cyclic memberships and break the cycle.

For more information, see [How Checks Resolve](../core-concepts/how-checks-resolve.md).

---

## SchemaError at startup

* **Symptom:** The application throws a `SchemaError` when calling `defineSchema` at startup.
* **Cause:** A dangling reference in your schema configuration. This occurs when:
  * An action in `actionToRelations` maps to a relation that is not defined in `relations`.
  * A rule in `hierarchyPropagation` references an action that is not defined in `actionToRelations`.
* **Fix:** Check your schema definition and ensure that every referenced relation and action is explicitly defined.
  ```ts
  // Incorrect: "editor" is mapped to "writer", but "writer" is not defined
  const schema = defineSchema({
    relations: {
      owner: { type: "direct" }
    },
    actionToRelations: {
      edit: ["writer"] // SchemaError!
    }
  });
  ```

---

## Prisma grants duplicate / upserts fail

Compare the generated client or contract and the database against the [Prisma models](../storage/prisma.md). Check the model and field names and verify the actual unique keys.

* `PolizyTuple` requires `@@unique([subjectType, subjectId, relation, objectType, objectId])`. The condition is a property of the grant. It does not participate in the key.
* `PolizyRole` requires `@@unique([tenant, key])` when using `PrismaRoleCatalog`.

If a write fails, inspect which constraint the database reports. A repeated grant with the same key should preserve its ID and update the condition only when supplied.

---

## An id containing '#' didn't behave as expected

* **Symptom:** You use an object ID containing a `#` (e.g., `document:doc1#summary`) but permissions from the base object (`doc1`) do not flow to the field, or the ID is treated as a literal string.
* **Cause:** Field splitting is opt-in for safety. IDs containing `#` are treated as literal strings unless the object type is explicitly listed in `fieldLevelObjects`.
* **Fix:** Add the object type to the `fieldLevelObjects` array in your schema definition:
  ```ts
  const schema = defineSchema({
    // ...
    fieldLevelObjects: ["document"], // Opt-in to enable splitting for this type
  });

  const authz = new AuthSystem({
    storage,
    schema,
  });
  ```

For more information, see [Field-Level Permissions](../guides/field-level-permissions.md).

---

## addMember/setParent throws about ambiguous relation

* **Symptom:** Calling helper methods like `addMember`, `removeMember`, `setParent`, or `removeParent` throws an error.
* **Cause:** The helper cannot infer which relation to use because your schema defines multiple group or hierarchy relations.
* **Fix:** Specify `as` or configure `defaultGroupRelation` or `defaultHierarchyRelation`. Otherwise polizy infers one eligible relation. The role scaffold excludes `assignee` from inference.
  ```ts
  // If your schema defines both "member" and "admin_member" relations
  await authz.addMember({ member: user, group, as: "member" });
  ```

---

## No warnings/logs appear

* **Symptom:** The console remains completely silent when warnings or potential system configuration errors occur.
* **Cause:** By default, polizy suppresses all logs to keep your application output clean.
* **Fix:** Pass a logger (e.g., `console` or a custom logger object) to the `AuthSystem` options:
  ```ts
  const authz = new AuthSystem({
    storage,
    schema,
    logger: console, // Enables warnings and debug logs
  });
  ```

---

## check() is slow for one user who owns many objects

Compare statement counts and returned rows for a single check by a user with few grants and a user with many. Look for reads that return unrelated grants.

* Direct-grant lookups target the checked object. Membership lookups use the subject and group relation. Check that the adapter forwards these filters and that the database can use the [corresponding indexes](../storage/adapter-reference.md#key-specifications).
* `preload: true` reads every visible tuple. Keep preloading to small, bounded stores.
* If one object has thousands of individual grants for the same audience, consider [group membership](../guides/team-access.md) to represent that audience once.

## A page issues too many queries

Compare the SQL count for one row and one page. Replace individual checks with `checkMany` and use a request-local `withReadScope` for mixed operations. If counts still grow with distinct IDs, check that the adapter and any transaction or snapshot wrappers expose `findTuplesBatch`. Measure returned rows too. An unbounded preload can hide a transfer bottleneck behind one statement. See [Performance](../performance/overview.md).

## consistency: 'strong' seems ignored

* **Symptom:** You request a check with `{ consistency: "strong" }` but reads do not feel consistent, or isolated snapshots are not used.
* **Cause:** The storage adapter in use does not support snapshot reads (it does not implement `withSnapshot`). polizy transparently falls back to live reads when the adapter cannot serve a snapshot.
* **Fix:**
  * Ensure you are using a storage adapter that implements `withSnapshot` (such as `InMemoryStorageAdapter` or `PrismaStorageAdapter`).
  * On PostgreSQL, set `snapshotIsolationLevel: "RepeatableRead"` on a root-client Prisma adapter. For a transaction client, set isolation on the caller’s transaction. On SQLite, leave `snapshotIsolationLevel` unset.

For more information, see [Consistency](../performance/consistency.md).

---

## Condition predicate evaluation fails or returns false unexpectedly

* **Symptom:** Permission checks with attribute conditions return `false` even though you believe they should succeed, or some conditions are ignored.
* **Cause:** If your context values do not match the expected type, or if the stored condition JSON shape is malformed (e.g. `attributes` is not an array, predicate entries are null or non-objects, or attribute paths are not strings), polizy will fail closed (deny) instead of throwing an error mid-check.
* **Fix:**
  * Verify that the context object passed to `check` matches the expected structure and types (e.g., passing a number for `gt`/`lt`/`gte`/`lte` operators).
  * Check the database to make sure condition structures are not corrupted or malformed.
  * Remember that malformed shapes fail closed for safety.

---

## SchemaError when defining dynamic roles (tenant contains "/")

* **Symptom:** Defining a dynamic role with `defineRole` or referencing a role with `roleRef` throws a `SchemaError` at runtime.
* **Cause:** The tenant ID (e.g. `tenant.id`) contains a forward slash (`/`). To prevent potential cross-tenant authorization matrix leaks via prefix parsing, `RoleRegistry` restricts tenant IDs from containing the `/` character.
* **Fix:** Rename your tenant ID to avoid using forward slashes (use hyphens, underscores, or other characters instead).
