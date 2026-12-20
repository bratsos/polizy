---
"polizy": minor
---

Keep role IDs unique across tenant types and restrict permission matrices to grants on the selected tenant. Registries that share a catalog instance now serialize assignment and deletion for the same role. Separate instances and processes still require database coordination.

**Before upgrading**, if any tenant type contains `:` or `/`, audit the affected catalog entries, assignments and capabilities against trusted tenant records. Rebuild affected roles using `roleRef` and remove obsolete grants and memberships. Old IDs can be ambiguous. All other tenant types retain their existing IDs.

- Deny missing or incompatible values in negative attribute checks. Reject malformed conditions, including invalid restrictions read from Prisma and the PGlite examples.
- Keep cached decisions separate for distinct object identities. Align listings with checks for disabled actions, field inheritance, depth limits and nested groups.
- Preserve other outgoing links when revoking a self-link. Custom storage adapters should match `onWhat` only against the object when `who` is supplied. Without `who`, match either endpoint.
- Validate field IDs on both ends of a relationship. Require explicitly declared schema names and reject collisions between assignee and capability relations.
