# polizy

## 0.9.0

### Minor Changes

- e8498be: Batch graph and permission reads through an optional `findTuplesBatch` storage method. Allow multiple relations in raw `listTuples` filters. Reduce repeated hierarchy, role catalog and pagination work, use copy-on-write in-memory snapshots and batch writes on supported Prisma clients. The bundled `skills/polizy/migrations/migrate-0.8-to-0.9.md` guide covers adapter wrappers, Prisma extensions, transaction checks and optional indexes.

## 0.8.1

### Patch Changes

- e0a77c7: Ship the missing 0.7 to 0.8 migration guide and update all six bundled skills. If you already installed 0.8.0, review `skills/polizy/migrations/migrate-0.7-to-0.8.md`, especially if any tenant type contains `:` or `/`.

  Correct caching and custom adapter examples and explain role scope, condition checks, field validation and listing depth. This patch leaves runtime behavior and the Prisma schema unchanged.

## 0.8.0

### Minor Changes

- 6f5d48d: Keep role IDs unique across tenant types and restrict permission matrices to grants on the selected tenant. Registries that share a catalog instance now serialize assignment and deletion for the same role. Separate instances and processes still require database coordination.

  **Before upgrading**, if any tenant type contains `:` or `/`, audit the affected catalog entries, assignments and capabilities against trusted tenant records. Rebuild affected roles using `roleRef` and remove obsolete grants and memberships. Old IDs can be ambiguous. All other tenant types retain their existing IDs.

  - Deny missing or incompatible values in negative attribute checks. Reject malformed conditions, including invalid restrictions read from Prisma and the PGlite examples.
  - Keep cached decisions separate for distinct object identities. Align listings with checks for disabled actions, field inheritance, depth limits and nested groups.
  - Preserve other outgoing links when revoking a self-link. Custom storage adapters should match `onWhat` only against the object when `who` is supplied. Without `who`, match either endpoint.
  - Validate field IDs on both ends of a relationship. Require explicitly declared schema names and reject collisions between assignee and capability relations.

## 0.7.0

### Minor Changes

- 72d39de: - Add Prisma 7 (`@prisma/adapter-pg`) and Prisma 8 (`@prisma/orm-postgres`) support to `PrismaAdapter` and `PrismaRoleCatalog` alongside Prisma 6. Update optional `peerDependencies` to `"@prisma/client": "^6.0.0 || ^7.0.0"` (Prisma 8 requires no polizy peer dependency).
  - Support passing interactive transaction clients (`tx`) from `prisma.$transaction` (Prisma 6/7) or `db.transaction` (Prisma 8) to `PrismaAdapter(tx)` and `PrismaRoleCatalog(tx)`. Reads and sequential writes run directly on `tx` without `withSnapshot`, fixing the Prisma 6 `$transaction is not a function` throw and the Prisma 7 escaped-writes bug on rollback. Transaction clients are recognised by the mark Prisma puts on them; root clients, `$extends` clients and wrappers that can open a transaction behave as before. **Breaking:** an object that is neither a transaction client nor able to open a transaction (for example `{ polizyTuple: prisma.polizyTuple }`) now throws when the adapter is created, because its writes could not be atomic.
  - On Prisma 8 root clients, `withSnapshot` passes `transactionOptions.timeout` through (ignoring `maxWait`) and honors `snapshotIsolationLevel` from `@prisma/orm-postgres` `8.0.0-rc.25+` (earlier RCs read at `READ COMMITTED`).
  - Add `tuple: StoredTuple` to `direct`, `wildcard`, `group`, and `hierarchy` `ExplainNode` variants (contextual tuples have ids `ctx:0`, `ctx:1`, …).
  - Export `ReadOnlyStorage` and `Relation` types from `polizy`.
  - Add 6 contract tests to `defineStorageAdapterTestSuite` (`polizy/storage-tests`) covering full condition round-trips, condition preservation on re-write, stable `limit`/`offset` pagination, `findTuples({})`, `findSubjects`/`findObjects` type filters, and `withSnapshot`.
  - `InMemoryStorageAdapter`: re-writing a tuple with a new condition no longer changes tuple objects already returned (for example inside an earlier `explain()` result).
  - Prisma 8 `delete({ who/was, onWhat })` runs as one statement.

## 0.6.1

### Patch Changes

- fe02272: - `check`/`explain` no longer load a subject's entire tuple set. Direct-grant lookups are now keyed on the object (every relation and subject on that object, wildcard grants included) and membership lookups on the subject + group relation, as Zanzibar-style resolvers do. A check on a subject holding thousands of unrelated tuples now reads only the tuples on the checked object and its path. Storage reads in a batch scale with the distinct objects checked rather than with the subject's tuple count.

## 0.6.0

### Minor Changes

- facb988: - Bare `new InMemoryStorageAdapter()` / `PrismaAdapter(client)` now compose with literal-typed schemas under strict TypeScript (previously required explicit or any generics due to a variance artifact; `AuthSystem` now also accepts the wide string-typed adapter instantiation, which is semantically safe).
  - JSDoc clarifications: contextual tuples carry constraints in the stored `condition:` field (grant verbs use `when:`), and `explain` never throws on depth.
- facb988: - Added transactionOptions passthrough for withSnapshot (Prisma interactive-tx defaults abort long strong-consistency list operations)
  - Adjusted Prisma findTuples to no longer treat an explicitly-undefined condition filter as "condition IS NULL" (now matches the in-memory reference: no constraint), noting it was unreachable through the engine
  - Updated RoleRegistry to reject "/" in tenant ids (prevents cross-tenant permissionMatrix contamination via prefix parsing)
  - Documented the getRolePermissions/permissionMatrix on-scope difference and the in-memory adapter's live-reference semantics
  - The InMemoryRoleCatalog source contained a raw NUL byte as its composite-key separator, making the file binary to git; it is now the \u0000 escape sequence (identical runtime separator, valid text source).
- facb988: The shared storage-adapter contract test suite is now published as the polizy/storage-tests subpath (previously README claimed it shipped but it was not in the build); the intermediate dist/types folder is no longer published.
- facb988: - Allowed partial `hierarchyPropagation` maps in schema definitions so users do not need to pad with empty arrays for unpropagated actions. Invalid or typo'd keys and values continue to fail at compile-time.
  - Refactored `AttributePredicate` to be a discriminated union based on the comparison operator, ensuring that operators like `eq`/`ne` enforce a scalar type, `in`/`nin` enforce an array type, and inequality operators (`gt`/`gte`/`lt`/`lte`) enforce a number type at compile time.
  - Documented `maxDepth`'s group-membership expansion semantics in JSDoc, clarifying that it bounds group-membership expansion only and not hierarchy depth.
- facb988: - Standardized read options across all public and read-scope authorization APIs via a unified `ReadOptions` type (supporting `contextualTuples`, `consistency`, and `preload`). Per-request contextual tuples are intentionally not supported on `checkMany` (one reader/batch).
  - Added `someoneCan`, `countSubjects`, and `countAccessibleObjects` to the `ReadScope` interface.
  - Added pagination (`limit` and `offset`) parameters to `listSubjects`, applied after sorting.
  - Enabled `checkOrThrow` to correctly accept and forward all `ReadOptions`.

### Patch Changes

- facb988: Docs, shipped-skill corrections, and hygiene fixes.

  - Corrected troubleshooting documentation snippets (updated `addMember` to object-form, moved `fieldLevelObjects` to `defineSchema`, and renamed database model to `PolizyTuple`).
  - Corrected the stale `O(candidates × check)` performance claim for list operations in the troubleshooting skill.
  - Added the missing `0.3 → 0.4` migration guide.
  - Fixed the `@@unique` constraint attribution in the migration router documentation.
  - Documented three missing `AuthSystem` constructor options (`defaultGroupRelation`, `defaultHierarchyRelation`, and `nonSubjectTypes`) in the schema reference table.
  - Removed the `console.warn` call in the in-memory storage adapter's delete operation to respect the silent-by-default logger contract.

- facb988: - listSubjects/someoneCan/countSubjects on schemas with fieldLevelObjects now surface concrete subjects reachable through everyone(type) grants/memberships to group-acting types (previously check() allowed while the lists omitted them; field-free schemas were unaffected)
  - isConditionValid now fails closed on malformed attribute shapes instead of throwing mid-check
- facb988: Shipped-skill corrections for the 0.6 surface (published storage-tests subpath replaces copy-the-source guidance; transactionOptions; uniform read options + pagination; per-operator predicate types; malformed-condition and tenant-id behavior notes) and the new 0.5-to-0.6 migration guide.

## 0.5.0

### Minor Changes

- 951dca6: Performance: make list operations fast at scale, plus two correctness fixes.

  - **Preloaded reads are now indexed by subject and object** (not only by relation). A point query off a `withReadScope({ preload: true })` set is now `O(deg)` instead of scanning a whole relation bucket. This turns `preload` from a pessimization at scale into the recommended mode for list operations: measured at ~35k tuples, `listSubjects` runs ~30× faster (≈9.7s → ≈0.3s) and `listAccessibleObjects` ~15× faster (≈4.0s → ≈0.3s) when wrapped in a preloaded read scope.
  - **Shared positive memo for list operations** (`listSubjects` / `listAccessibleObjects`, deny mode): the upward grant path shared across candidates/objects is memoized within an operation instead of re-walked per candidate. Decision-neutral (gated to `maxDepthBehavior: "deny"`, verified against the forward-`check()` ground truth).
  - **`listAccessibleObjects` builds its parent map from the reachable set** instead of a full per-hierarchy-relation table scan — a fixed startup-cost reduction.

  Correctness fixes (both verified by a forward-`check()` differential):

  - **`listAccessibleObjects` now honors attribute (ABAC) conditions on group memberships.** Previously the group-gather dropped the check context, so an object reachable only through an attribute-conditioned membership could be omitted even when `check()` allowed it.
  - **`listAccessibleObjects` now includes objects reachable via wildcard (`everyone(type)`) direct grants.** Previously a public grant was honored by `check()` but missing from the list.

  No public API changes; `check()`/`explain()` behavior and performance are unchanged.

- 951dca6: Make list operations scale near-linearly and add existence/count + preload query options.

  `listSubjects` and `listAccessibleObjects` were super-linear in the tuple count; they are now near-linear and sub-second at scale (measured ~76× and ~23× faster at 83k tuples). All changes are decision-neutral, verified by a randomized forward-`check()` differential.

  - **Reverse expansion for `listSubjects`** and **single-pass derivation for `listAccessibleObjects`** (both depth modes): the answer is computed directly from the granting structure instead of running a forward `check()` per candidate / per (object × action). `deny` mode bounds at the depth cap; `throw` mode raises `MaxDepthExceededError` when the query's relevant subgraph is deeper than the cap (a cleaner, deterministic signal than the previous per-candidate behavior — for any graph within the cap, which is the norm, behavior is unchanged). Schemas with field-level objects keep using the gather-then-verify path.
  - **`preload?: boolean`** option on `listSubjects`, `listAccessibleObjects`, and `checkMany` — fetches the working set once and resolves in memory (equivalent to `withReadScope({ preload: true })`), for remote/slow stores.
  - **New query variants:** `someoneCan(...)` (existence; short-circuits), `countSubjects(...)`, and `countAccessibleObjects(...)`.

  Correctness fixes (caught by the differential, affect both old and new paths):

  - `listAccessibleObjects` now honors objects reachable via a **wildcard grant to a group-acting type** (e.g. `everyone("team")` is a viewer → members of any team can view), and `listSubjects` likewise surfaces those subjects. Previously `check()` allowed it but the lists omitted it.

  Custom storage adapters should index **both** read paths — `(subjectType, subjectId, relation)` and `(objectType, objectId, relation)`. Relying on a single `@@unique` covers only subject-anchored reads; object-anchored reads (the list gather) otherwise fall back to full table scans. The bundled Prisma adapter already ships both indexes; the example PGlite adapters now do too.

- 951dca6: Add runtime custom roles — let end users create and assign roles in-app, with no schema change or redeploy, while keeping the action vocabulary compile-time type-safe.

  New APIs:

  - `withRoleScaffold(schema, { grantable })` — merges a generic role scaffold (a `role` object type, a reserved `assignee` group relation, and one `cap_<action>` direct relation per grantable action) into a schema, preserving its literal types.
  - `RoleRegistry<S>` — ergonomic, typed sugar over the existing write APIs: `defineRole`, `grantToRole`, `revokeFromRole`, `assignRole`, `unassignRole`, `deleteRole`, `roleRef`, `getRolePermissions`, `listRoleMembers`, `listRoles`, and `permissionMatrix` (backs an "add role + click-to-toggle" UI in one read). Roles are pure tuples resolved by the existing group + hierarchy + direct traversal — no new engine concepts. The set of grantable actions stays a compile-time `GrantableAction<S>` union; only the role name is a runtime string, and roles are returned as a branded `RoleRef`.
  - `RoleCatalogStore` + `InMemoryRoleCatalog`, and `PrismaRoleCatalog` (from `polizy/prisma-storage`, backed by a new optional `PolizyRole` table) — track role existence and labels so permission-less roles remain listable. The engine never reads the catalog.

  Engine additions (all backward compatible):

  - `AuthSystem` now accepts `defaultGroupRelation` / `defaultHierarchyRelation`, and a schema's `assignee` scaffold relation is excluded from `addMember`/`setParent` inference — so opting into the role scaffold does not break existing single-group-relation `addMember` calls.
  - Wildcard memberships now propagate through group recursion: assigning `everyone(type)` to a group/role grants every subject of that type (previously silently ignored).
  - New `nonSubjectTypes` option (auto-populated with the scaffold's `role` type) keeps role objects from leaking into `listSubjects` results unless requested via `ofType`.

  Two new example apps (both run a real Postgres in the browser via PGlite): `examples/permissions-matrix` (runtime role CRUD, per-tenant divergence, wildcard roles, live check + explain) and `examples/scale-benchmark` (performance playground over tens of thousands of tuples, showing that `check`/`explain` stay ~constant-time while `listSubjects`/`listAccessibleObjects` scale with the reachable set).

### Patch Changes

- 951dca6: Docs, shipped-skill corrections, and hosted live demos.

  - **Hosted live demos**, embedded in the docs site under a new **Demos** section, each running a real Postgres in the browser via PGlite: the runtime-roles **permissions matrix** (`permissions.polizy.dev`) and the **scale benchmark** (`bench.polizy.dev`), alongside the existing full demo (`demo.polizy.dev`).
  - **Shipped-skill corrections** (the `skills/` directory is published to npm): the storage performance reference still described the pre-optimization list-operation algorithm (`~O(candidates × check)`, "`preload` is a pessimization at scale") — corrected to the current behavior (reverse expansion / single-pass derivation are output-linear in **both** depth modes; index both read paths; `preload` is for remote/slow stores). Documented the `someoneCan` / `countSubjects` / `countAccessibleObjects` queries and the `preload` option in the skills and the 0.4→0.5 migration guide.
  - **JSDoc corrections** for `someoneCan` and the internal list dispatch, which described the fast paths as deny-mode-only; they run in both modes (`throw` raises on depth-cap truncation).

  Documentation only — no engine or public API behavior changes.

## 0.4.1

### Patch Changes

- 59745f5: Fix the JSDoc on `check`'s `consistency` option. It previously claimed every
  check reads live and that `"default"` and `"strong"` behave identically — but
  `"strong"` already pins reads to a point-in-time snapshot when the storage
  adapter supports `withSnapshot`. The corrected comment ships in the emitted
  type declarations (and the generated API reference).

## 0.4.0

### Minor Changes

- 6f00ed3: Faster reads and new consistency primitives.

  **Read batching.** The engine used to ask storage one tiny question at a
  time — `findTuples({subject, relation, object})`, over and over, re-fetching
  invariants like a subject's group memberships on every step of recursion. A
  per-operation read layer now fetches the broadest covering query once
  (everything for that subject, object, or relation), indexes it by relation, and
  resolves in memory. On a measured workload this collapsed 177 storage reads to
  single digits with identical results.

  **`withReadScope(fn, { consistency?, preload? })`.** A new `AuthSystem` method
  that shares one read pass across many operations. Inside the scope,
  `check` / `checkMany` / `explain` / `listAccessibleObjects` / `listSubjects`
  read through a single cache, so each subject/object/relation is fetched at most
  once for the whole scope. `{ preload: true }` loads the tuple set in one read up
  front, so every check then resolves in memory — ideal when storage round-trips
  are expensive (an in-browser database) or the working set is small. A demo page
  that previously issued ~45 reads per render now issues 6–7.

  **Strong consistency.** Operations accept `consistency: "strong"`, and storage
  adapters can implement `withSnapshot` to evaluate a whole operation against a
  single point-in-time view. The built-in in-memory and Prisma adapters support
  it (Prisma via a configurable transaction isolation level).

  **Contextual tuples.** Reads accept `contextualTuples` — ephemeral tuples
  evaluated as if stored, for read-your-writes within a single check without
  persisting first.

  **Internals.** `explain` now memoizes negative resolutions, and the in-memory
  adapter indexes tuples by subject/object/relation. All changes are additive and
  backward compatible.

## 0.3.0

### Minor Changes

Hardening + capability release. Full upgrade guide:
`skills/polizy/migrations/migrate-0.2-to-0.3.md`.

**Breaking changes**

- The Prisma adapter is exported **only** from the `polizy/prisma-storage`
  subpath (was also on the main entry). Import `PrismaStorageAdapter` from there;
  it is a factory (no `new`). The `PolizyTuple` model now requires
  `@@unique([subjectType, subjectId, relation, objectType, objectId])`.
- `throwOnMaxDepth` is replaced by `maxDepthBehavior: "throw" | "deny"` (default
  `"throw"`); `defaultCheckDepth` default raised from 10 to 20.
- Field-level ids are opt-in via the schema's `fieldLevelObjects` (previously any
  id containing `#` inherited from its prefix).
- `defineSchema` throws on dangling relation/action references (was a warning).
- Multiple group/hierarchy relations require `as` on
  `addMember`/`setParent`/`removeMember`/`removeParent` (inferred when there is
  exactly one).
- The library no longer writes to `console`; pass a `logger`.

**New features**

- `checkMany`, `checkOrThrow`, `explain`, `listSubjects`, `allowMany`.
- Wildcard/public subjects via `everyone(type)`.
- Attribute-predicate (ABAC) conditions evaluated against `check()` context.
- Pagination for `listTuples` and `listAccessibleObjects`.

**Fixes**

- Prisma: time-based conditions round-trip correctly (previously threw); writes
  are idempotent (upsert); revocation no longer over-deletes.
- `check()` is memoized per call (no exponential blow-up on deep/wide graphs);
  `listAccessibleObjects` no longer does a full-table scan.
- Field access propagates through group and hierarchy relations, not only direct.

## 0.2.0

### Minor Changes

- 88f3456: Add comprehensive Agent Skills for polizy authorization library

  Create 6 specialized Agent Skills (24 markdown files, 8,765 lines) to help AI agents effectively use the polizy library:

  - **polizy**: Router skill for context-aware detection and routing
  - **polizy-setup**: Installation and initial configuration guides
  - **polizy-schema**: Schema design patterns with 10+ domain-specific examples
  - **polizy-patterns**: 7 implementation patterns (direct, groups, hierarchy, field-level, time-limited, revocation, multi-tenant)
  - **polizy-storage**: Database adapters (Prisma, custom) and performance optimization
  - **polizy-troubleshooting**: Debugging guide with check algorithm explanation and anti-patterns

  All skills follow the Agent Skills specification with progressive disclosure (SKILL.md under 500 lines, detailed content in references/).

## 0.1.1

### Patch Changes

- Fix CI build errors and improve Prisma adapter compatibility

  - Remove dependency on @prisma/client for type checking by using minimal PrismaClientLike interface
  - Fix rollup TypeScript config to handle allowImportingTsExtensions properly
  - Add npm OIDC trusted publishing with provenance
