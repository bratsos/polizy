---
name: polizy-setup
description: Setup and installation guide for the polizy authorization library. Use when adding authorization to a project, installing polizy, choosing a storage adapter (InMemory or Prisma), constructing AuthSystem, or integrating polizy for the first time, or batching authorization in framework handlers.
license: MIT
metadata:
  author: bratsos
  version: "0.9.0"
  repository: https://github.com/bratsos/polizy
---

# Polizy Setup

Guide for installing and configuring polizy in your project.

## When to Apply

- User says "add authorization to my project"
- User says "install polizy" or "set up polizy"
- User has no existing polizy configuration
- User asks about initial setup or storage selection
- User is starting a new project with authorization needs

## Priority Table

| Priority | Task | Notes |
|----------|------|-------|
| Critical | Install package | `npm install polizy` |
| Critical | Define schema | Relations, actions, mappings |
| Critical | Choose storage | InMemory (dev) or Prisma (prod) |
| Important | Test setup | Verify with a permission check |
| Optional | Configure options | Depth behavior, logger, field separator |

## Step-by-Step Setup

### Step 1: Install

```bash
npm install polizy
# or
pnpm add polizy
# or
yarn add polizy
```

Requires **Node >= 22.11.0** (Prisma 7 requires Node 22.12+ or 24+). polizy ships both ESM and CJS builds. The Prisma
adapter works with Prisma 6 or 7 via `@prisma/client` (`^6.0.0 || ^7.0.0`, an
**optional** peer dependency) or Prisma 8 via `@prisma/orm-postgres` (no polizy
peer dependency needed) — install one only if you use persistent storage:

```bash
# Prisma 6
npm install @prisma/client@6 && npm install -D prisma@6

# Prisma 7 with PostgreSQL
npm install @prisma/client@7 @prisma/adapter-pg@7 pg && npm install -D prisma@7 @types/pg

# Prisma 8
npm install @prisma/orm-postgres@8.0.0-rc.25 pg temporal-polyfill && npm install -D prisma@8.0.0-rc.35 @prisma/cli-engine@0.10.4 @types/pg
```

### Step 2: Define Schema

Create your authorization model:

```typescript
import { defineSchema } from "polizy";

const schema = defineSchema({
  // Define relationship types
  relations: {
    owner: { type: "direct" },    // Direct user → resource
    editor: { type: "direct" },
    viewer: { type: "direct" },
    member: { type: "group" },    // Group membership
    parent: { type: "hierarchy" } // Child resource → parent folder
  },

  // Map actions to relations that grant them
  actionToRelations: {
    delete: ["owner"],
    edit: ["owner", "editor"],
    view: ["owner", "editor", "viewer"]
  },

  // Optional: How permissions propagate through hierarchies
  hierarchyPropagation: {
    view: ["view"],  // view on parent → view on children
    edit: ["edit"]
  }
});
```

### Step 3: Choose Storage Adapter

**For development/testing:**
```typescript
import { InMemoryStorageAdapter } from "polizy";

const storage = new InMemoryStorageAdapter();
```

**For production with Prisma**

Use the [Prisma setup guide](references/PRISMA-SETUP.md) to define `PolizyTuple` and its compound `@@unique` key. Use `prisma generate` with Prisma 6 or 7 and `prisma contract emit` with Prisma 8. Import the shared client configured for your provider.

```typescript
import { PrismaStorageAdapter } from "polizy/prisma-storage";
import { prisma } from "./prisma";

const storage = PrismaStorageAdapter(prisma);
```

`PrismaStorageAdapter` and `PrismaAdapter` are aliases for the same factory. The core `polizy` entry keeps Prisma optional.

- Use a **root client** for general requests. Writes are atomic. With `consistency: "strong"` the adapter opens its own transaction. Configure `snapshotIsolationLevel: "RepeatableRead"` on PostgreSQL to keep a consistent snapshot across statements.
- Use **`PrismaAdapter(tx)`** inside `prisma.$transaction` (Prisma 6/7) or `db.transaction` (Prisma 8) when authorization needs uncommitted writes or transaction-local row-level security. Reads and writes share the caller's transaction and isolation. The adapter omits `withSnapshot` on `tx`.

### Step 4: Create AuthSystem

```typescript
import { AuthSystem } from "polizy";

const authz = new AuthSystem({
  storage,
  schema,
  // All of the following are optional — see "Configuration Options" below.
});
```

### Step 5: Verify Setup

```typescript
// Grant a permission
await authz.allow({
  who: { type: "user", id: "alice" },
  toBe: "owner",
  onWhat: { type: "document", id: "doc1" }
});

// Check it works
const canEdit = await authz.check({
  who: { type: "user", id: "alice" },
  canThey: "edit",
  onWhat: { type: "document", id: "doc1" }
});

console.log("Setup working:", canEdit); // true
```

## Set up efficient request handling

Share the root database client and pool. For checks inside an application transaction, bind both tuple storage and the role catalog to `tx`. Keep a `withReadScope` callback local to one request and open a new one after writes. Batch known rows with `checkMany`, independent grants with `allowMany` and matrix cells with `roles.permissionMatrix(tenant)`. Avoid per-component database requests and cross-request decision caches. Start with on-demand reads. Measure rows and statements before considering a full preload. See the [framework examples](references/FRAMEWORK-INTEGRATIONS.md) and [performance playbook](../polizy-storage/references/PERFORMANCE.md).

## Storage Decision Matrix

| Factor | InMemoryStorageAdapter | PrismaStorageAdapter |
|--------|----------------------|---------------|
| Construction | `new InMemoryStorageAdapter()` | `PrismaStorageAdapter(prisma)` (factory, no `new`) |
| Import | `from "polizy"` | `from "polizy/prisma-storage"` |
| Persistence | No (lost on restart) | Yes |
| Multi-instance | No | Yes |
| Setup | Zero config | `PolizyTuple` model with `@@unique`, indexes and generated client |
| Read cost | Local, memory-bound | Database and network dependent |
| Use case | Testing, dev | Production |

Both adapters honor an identical, contract-tested behavior, so you can develop
against `InMemoryStorageAdapter` and swap in Prisma for production without
changing your authorization logic. For custom adapters and performance tuning,
see **[polizy-storage](../polizy-storage/SKILL.md)**.

## Complete Minimal Setup

```typescript
// auth.ts
import {
  defineSchema,
  AuthSystem,
  InMemoryStorageAdapter
} from "polizy";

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

const storage = new InMemoryStorageAdapter();

export const authz = new AuthSystem({ storage, schema });
```

## Configuration Options

```typescript
const authz = new AuthSystem({
  storage,
  schema,

  // Optional: max group/hierarchy traversal depth per check (default: 20)
  defaultCheckDepth: 20,

  // Optional: what happens when a check exceeds defaultCheckDepth.
  //   "throw" (default) → throws MaxDepthExceededError
  //   "deny"            → stops the over-depth path without granting access
  maxDepthBehavior: "throw",

  // Optional: field separator for field-level permissions.
  // Overrides the schema's separator; falls back to the schema's, then "#".
  fieldSeparator: "#",

  // Optional: logger for depth/empty-filter warnings.
  // Defaults to a NO-OP — the library never writes to console on its own.
  // `console` satisfies the Logger interface { warn, error, debug? }.
  logger: console,
});
```

Keep the intended depth limit and test both successful and denied paths near it. Changing `maxDepthBehavior` affects how callers detect incomplete traversal.

## Common Issues

| Issue | Solution |
|-------|----------|
| "Cannot find module 'polizy'" | Run `npm install polizy` (Node >= 22.11.0 required) |
| TypeScript errors in schema | Ensure `defineSchema` is imported from `"polizy"` |
| Prisma adapter construction fails | Import `PrismaStorageAdapter` from `polizy/prisma-storage` and call `PrismaStorageAdapter(prisma)` |
| Prisma model or unique-constraint errors | Check the live schema, compound unique key and generated client against the [Prisma setup guide](references/PRISMA-SETUP.md) |
| `SchemaError` at startup | An action maps to an undefined relation, or `hierarchyPropagation` references an undefined action — fix the dangling reference |
| `MaxDepthExceededError` thrown | Inspect group and hierarchy paths against `defaultCheckDepth` (20 by default). Investigate unexpected nesting before changing the limit. |
| Permission check returns false | Verify the relation is listed in `actionToRelations` for that action |

## Next Steps

After setup, use these skills:
- **[polizy-schema](../polizy-schema/SKILL.md)** - Design your authorization model (relations, actions, multiple group/hierarchy relations, field-level objects)
- **[polizy-patterns](../polizy-patterns/SKILL.md)** - Implement authorization scenarios
- **[polizy-storage](../polizy-storage/SKILL.md)** - Production storage setup, custom adapters (validated with the published `polizy/storage-tests` suite), performance

## References

- [PRISMA-SETUP.md](references/PRISMA-SETUP.md) - Full Prisma configuration
- [FRAMEWORK-INTEGRATIONS.md](references/FRAMEWORK-INTEGRATIONS.md) - Next.js, Express examples
