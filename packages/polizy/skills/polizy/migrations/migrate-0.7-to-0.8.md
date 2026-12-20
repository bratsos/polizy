# Migrating from 0.7 to 0.8

## Summary

Polizy 0.8.0 changes how it identifies roles for certain tenant types, evaluates conditions, lists permissions and removes relationships. The Prisma tables stay the same. **If a tenant type contains `:` or `/`, review persisted roles before deploying the upgrade.** Applications with custom adapters should also check their deletion logic.

This guide first shipped with 0.8.1. If you already installed 0.8.0, check for outstanding steps below. The patch itself changes documentation and skills only.

## Required actions

### Review stored roles for affected tenant types

Check the tenant **type**, such as `workspace` or `org:team`. A colon in the tenant ID alone does not change the encoding. Polizy continues to reject slashes in tenant IDs and role names.

In 0.7, type `a` with ID `b:c` and type `a:b` with ID `c` both produced the role ID `a:b:c/ops` for a role named `ops`. In 0.8 the first tenant keeps that ID. The second gets an encoded tenant key. Leaving old assignments in place could give the first tenant an assignment intended for the second.

If you have affected types, take these steps before switching traffic.

1. Back up the role catalog and relationship tuples. Coordinate writers so the two versions cannot write different IDs during the transition.
2. Identify each affected role and any tenant that could share its old key. Use trusted tenant, membership and grant records to establish ownership. The old key alone cannot resolve a collision. Leave ambiguous grants disabled pending review.
3. Recreate confirmed roles, capabilities and memberships through `RoleRegistry`. Use `roleRef(tenant, name)` for references. Preserve resource scopes, conditions and labels. Reconcile old catalog entries and tuples on both sides of a collision before retiring obsolete records. Do not blindly rename or delete a shared key.
4. Verify each tenant’s expected access and cross-tenant denials with `check()`. Verify memberships and resource grants separately. The tenant matrix only shows grants on the tenant itself.

### Check custom storage adapters

Apply every supplied filter to `delete`. With `who` present, match `who` against the subject and `onWhat` against the object. Without `who`, `onWhat` may match either endpoint. An empty filter deletes nothing.

Run `defineStorageAdapterTestSuite` from `polizy/storage-tests` against a disposable database. With both `g → g` and `g → other` stored under the same relation, removing the self-link must preserve `g → other`. Removing the same self-link again must delete zero rows.

When decoding stored conditions, preserve invalid restrictions so the engine can deny them. Dropping a malformed restriction can turn a conditional grant into unrestricted access.

### Check existing inputs and error handling

- Negative predicates require a present context value. Each segment in a dotted path must be an own property. For `ne`, the two scalar types must match. For a nonempty `nin` list, at least one entry must have the context value’s type. Every list entry must be a JSON scalar.
- For field-enabled types, validate field IDs in both subject and object positions. Empty bases or field names fail writes, including batch writes.
- Explicitly declare every action and relation. Inherited JavaScript properties do not count. Use distinct names for the assignee relation and generated capability relations.
- With the default `maxDepthBehavior: "throw"`, subject queries can now raise `MaxDepthExceededError` when a valid parent path extends beyond the limit. Review callers that previously treated a partial result as complete.

## New features

No new API is required for this upgrade.

## Behavior / bug fixes

- `permissionMatrix(tenant)` excludes resource-only capabilities. Use `getRolePermissions(role)` for the broader view.
- Role assignment and deletion are serialized per role within a shared catalog instance. Coordinate separate instances and processes in the database.
- Listings respect disabled actions, include children linked through parent fields, and revisit nested groups reached by shorter paths.
- Cached reads distinguish object identities with separators or differing metadata. If you maintain an application cache, review its key construction and invalidation rules. Prefer `withReadScope` for reuse within one operation.

## Deprecations

None in this release.

## Quick checklist

- [ ] Audit and reconcile affected role data, including any colliding tenant.
- [ ] Run custom adapter tests and check stored conditions.
- [ ] Test negative predicates, schema names, field IDs and depth handling.
- [ ] Compare expected permissions with checks and listings across tenant and resource scopes.
