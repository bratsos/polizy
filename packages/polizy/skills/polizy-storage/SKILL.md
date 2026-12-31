---
name: polizy-storage
description: Storage adapter setup for polizy authorization. Use when configuring InMemory, Prisma, or custom storage adapters, database setup, performance optimization, N+1 queries, batch reads, indexes, pagination or preload decisions.
license: MIT
metadata:
  author: bratsos
  version: "0.8.1"
  repository: https://github.com/bratsos/polizy
---

# Polizy Storage

For a performance task, first read [PERFORMANCE.md](references/PERFORMANCE.md). Check the installed adapter's batch capabilities and the live database indexes. Compare statement counts, row volume and latency on one request and a full page, including denials. Verify the same decisions before and after the change.

## When to Apply

- User asks "set up database storage"
- User asks "use Prisma with polizy"
- User asks "create custom storage adapter"
- User asks about "production storage"
- User has performance concerns with authorization

## Adapter Comparison

| Feature | InMemoryStorageAdapter | PrismaAdapter |
|---------|------------------------|---------------|
| Persistence | No (RAM only) | Yes (database) |
| Multi-instance | No | Yes |
| Setup | Zero config | Prisma model + `@@unique` required |
| Idempotent writes | Yes | Yes (compound unique key and atomic writes) |
| Pagination | Yes (`limit`/`offset`) | Yes (ordered database pages) |
| Performance | Local, memory-bound | Database and network dependent |
| Use case | Testing, dev | Production |

## Quick Setup

### InMemory (Development/Testing)

```typescript
import { AuthSystem, InMemoryStorageAdapter } from "polizy";

const storage = new InMemoryStorageAdapter();
const authz = new AuthSystem({ storage, schema });
```

### Prisma (Production)

The [Prisma adapter](references/PRISMA-ADAPTER.md) accepts root and transaction clients from Prisma 6, 7 and 8. This example uses Prisma 6.

```typescript
import { AuthSystem } from "polizy";
import { PrismaAdapter } from "polizy/prisma-storage";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const storage = PrismaAdapter(prisma);
const authz = new AuthSystem({ storage, schema });

// Inside an interactive transaction (runs reads and writes on tx):
await prisma.$transaction(async (tx) => {
  const txAuthz = new AuthSystem({ storage: PrismaAdapter(tx), schema });
  // ...
});
```

Define `PolizyTuple` in `schema.prisma` for Prisma 6/7 or `contract.prisma` for Prisma 8.

## InMemoryStorageAdapter

### When to Use

- Unit tests
- Development environment
- Single-process applications
- Prototyping

### Behavior

- Data stored in JavaScript `Map`
- Lost on process restart
- No network latency
- Treat results and nested values as immutable. `withSnapshot` isolates adapter writes but shares object references.

### Testing Example

```typescript
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AuthSystem, InMemoryStorageAdapter, defineSchema } from "polizy";

const schema = defineSchema({
  relations: { owner: { type: "direct" } },
  actionToRelations: { edit: ["owner"] },
});

describe("authorization", () => {
  let authz: AuthSystem<typeof schema>;

  beforeEach(() => {
    // Fresh storage for each test
    const storage = new InMemoryStorageAdapter();
    authz = new AuthSystem({ storage, schema });
  });

  it("grants access correctly", async () => {
    await authz.allow({
      who: { type: "user", id: "alice" },
      toBe: "owner",
      onWhat: { type: "doc", id: "doc1" }
    });

    const result = await authz.check({
      who: { type: "user", id: "alice" },
      canThey: "edit",
      onWhat: { type: "doc", id: "doc1" }
    });

    assert.strictEqual(result, true);
  });
});
```

## PrismaAdapter

### When to Use

- Production environments
- Multi-instance deployments
- Shared persistent permissions across workers
- Data must survive restarts

### Setup Steps

1. **Install dependencies**
   - Prisma 6 or 7:
     ```bash
     npm install @prisma/client@6
     npm install -D prisma@6
     # Or Prisma 7 with PostgreSQL
     npm install @prisma/client@7 @prisma/adapter-pg@7 pg
     npm install -D prisma@7 @types/pg
     ```
     (`@prisma/client` `^6.0.0 || ^7.0.0` is an optional peer dependency; Prisma 7 also uses a driver adapter such as `@prisma/adapter-pg` and Node 22.12+ or 24+.)
   - Prisma 8 (no polizy peer dependency required):
     ```bash
     npm install @prisma/orm-postgres@8.0.0-rc.25 pg temporal-polyfill
     npm install -D prisma@8.0.0-rc.35 @prisma/cli-engine@0.10.4 @types/pg
     ```

2. **Add Prisma model** (see [PRISMA-ADAPTER.md](references/PRISMA-ADAPTER.md) for Prisma 6/7 `schema.prisma` and Prisma 8 `contract.prisma`)

3. **Generate the client or contract.** Use `npx prisma generate` for Prisma 6/7 or `npx prisma contract emit` for Prisma 8. Confirm that the live database has the same columns, compound unique key and indexes.

4. **Use adapter**
   ```typescript
   import { PrismaAdapter } from "polizy/prisma-storage";
   const storage = PrismaAdapter(prisma); // or PrismaAdapter(db), or PrismaAdapter(tx)
   ```

## Storage Interface

Match `onWhat` against the object when `who` is supplied, even if both identify the same group. With no `who`, it can match either endpoint. The [adapter tests](references/CUSTOM-ADAPTERS.md#testing-your-adapter) cover self-links. Preserve malformed restrictions on read so the engine denies them.

Implement `StorageAdapter<S, O>` with subject and object type names as the generic parameters. Import `StorageAdapter`, `TupleBatch` and `ReadOnlyStorage` as types from `polizy`. Check the [full interface and contract](references/CUSTOM-ADAPTERS.md#storageadapter-interface) when building or wrapping an adapter.

| Method | Required behavior |
| --- | --- |
| `write` | Store one row per subject, relation and object. Replace the condition only when supplied. Return the stored rows in input order. |
| `delete` | Combine filters, guard against an empty filter and return the number deleted. |
| `findTuples` | Apply supplied filters before stable `offset` and `limit` pagination. |
| `findSubjects` and `findObjects` | Return distinct endpoints and honor optional type filters. |
| `findTuplesBatch` (optional) | Fetch the union of matching tuples for a set of bare IDs. Preserve conditions and per-ID order. |
| `withSnapshot` (optional) | Run a callback against a read-only snapshot. Expose batch reads on that reader when supported. |

The engine uses `findTuples` and optional `findTuplesBatch`. Validate all methods with `polizy/storage-tests`.

## Role catalog (runtime roles)

When you use `RoleRegistry` with a schema from `withRoleScaffold`, an optional
`RoleCatalogStore` tracks role **existence + labels**. This is metadata only —
**the engine never reads the catalog**. Capabilities (`cap_<action>` tuples) and
assignments (`assignee` membership tuples) live as ordinary tuples in the
`StorageAdapter`, so a role is fully functional even with no catalog at all. The
catalog exists so permission-less roles stay listable (e.g. a freshly-created
role with no caps yet still shows up in `listRoles`/`permissionMatrix`).

Render an entire tenant grid from `permissionMatrix(tenant)`. It reads the tenant's capability tuples and optional catalog. Use `getRolePermissions(role)` to include capabilities across resources.

```typescript
// Dev / tests: in-memory catalog
import { AuthSystem, InMemoryStorageAdapter, InMemoryRoleCatalog, RoleRegistry } from "polizy";

const authz = new AuthSystem({ storage: new InMemoryStorageAdapter(), schema });
const roles = new RoleRegistry(authz, schema, { catalog: new InMemoryRoleCatalog() });
```

```typescript
// Use the same shared Prisma client for tuples and the catalog.
import { AuthSystem, RoleRegistry } from "polizy";
import { PrismaAdapter, PrismaRoleCatalog } from "polizy/prisma-storage";
import { prisma } from "./prisma";

const authz = new AuthSystem({ storage: PrismaAdapter(prisma), schema });
const roles = new RoleRegistry(authz, schema, { catalog: PrismaRoleCatalog(prisma) });
```

`PrismaRoleCatalog` needs the optional `PolizyRole` Prisma model — see
[PRISMA-ADAPTER.md](references/PRISMA-ADAPTER.md). Like `PrismaAdapter`, it works
with Prisma 6, 7, and 8 clients as well as transaction clients (`tx`). Keep both stores persistent for production role editors. Use the same transaction client for changes that must commit together.

## Common Patterns

### Shared Storage Instance

```typescript
// storage.ts
import { InMemoryStorageAdapter } from "polizy";
// or: import { PrismaAdapter } from "polizy/prisma-storage";

export const storage = new InMemoryStorageAdapter();
// or: export const storage = PrismaAdapter(prisma);

// auth.ts
import { AuthSystem } from "polizy";
import { storage } from "./storage";
import { schema } from "./schema";

export const authz = new AuthSystem({ storage, schema });
```

### Environment-Based Selection

This example initializes a Prisma 6 client once when the module loads.

```typescript
import { AuthSystem, InMemoryStorageAdapter } from "polizy";
import { PrismaAdapter } from "polizy/prisma-storage";
import { PrismaClient } from "@prisma/client";

function createStorage() {
  if (process.env.NODE_ENV === "test") {
    return new InMemoryStorageAdapter();
  }

  const prisma = new PrismaClient();
  return PrismaAdapter(prisma);
}

const storage = createStorage();
export const authz = new AuthSystem({ storage, schema });
```

## Performance Considerations

| Concern | Solution |
|---------|----------|
| Slow reads | Keep the tuple unique key, index `(objectType, objectId, relation)` and check plans for `(relation, id)`. The unique key already starts with the subject columns. |
| Repeated queries | `checkMany` for one bounded page, `withReadScope` for mixed reads. Implement `findTuplesBatch` on storage and snapshot readers. |
| Large tuple counts | Use selective reads. `preload: true` loads every visible tuple. Measure memory under concurrency. |
| Large results | `listTuples` delegates pagination to storage for a single distinct relation or no relation. Multiple distinct relations paginate in memory. Graph listing limits apply after resolution. Reuse returned actions. |
| Bulk grants | Use `allowMany` to validate all grants before one adapter write. |

Start a fresh scope after a write. Do not reuse final decisions across requests. For concrete examples and workload tests see [PERFORMANCE.md](references/PERFORMANCE.md).

## Common Issues

| Issue | Solution |
|-------|----------|
| Data lost on restart | Use persistent storage for data shared across workers or restarts. |
| Missing table or unique key | Compare the target database, model names and five-column identity key against the generated client. |
| Adapter construction fails | Import `PrismaAdapter` from `polizy/prisma-storage` and call `PrismaAdapter(prisma)`. |
| Conditions behave unexpectedly | Check time boundaries, attribute predicates and trusted context. Preserve malformed restrictions so the engine denies access. |
| Revocation removes too much | Supply `who`, `was` and `onWhat` for one tuple. Check the deleted count and verify unrelated links survive. |
| Transactional checks miss writes or tenant settings | Pass `PrismaAdapter(tx)` and `PrismaRoleCatalog(tx)` inside the same transaction. Verify rollback. |
| Slow checks | Measure statements, returned rows, indexes and graph depth with the [performance playbook](references/PERFORMANCE.md). |
| Memory growing | Check preload size, reader lifetimes and concurrent requests. |

## References

- [PRISMA-ADAPTER.md](references/PRISMA-ADAPTER.md) - Full Prisma setup (with `transactionOptions` config)
- [CUSTOM-ADAPTERS.md](references/CUSTOM-ADAPTERS.md) - Building custom adapters & testing with `polizy/storage-tests`
- [PERFORMANCE.md](references/PERFORMANCE.md) - Optimization strategies

## Related Skills

- [polizy-setup](../polizy-setup/SKILL.md) - Initial setup
- [polizy-troubleshooting](../polizy-troubleshooting/SKILL.md) - Debugging
