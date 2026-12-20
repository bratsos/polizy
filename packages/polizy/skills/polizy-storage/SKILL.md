---
name: polizy-storage
description: Storage adapter setup for polizy authorization. Use when configuring InMemory, Prisma, or custom storage adapters, database setup, or performance optimization.
license: MIT
metadata:
  author: bratsos
  version: "0.8.1"
  repository: https://github.com/bratsos/polizy
---

# Polizy Storage

Storage adapters handle persistence of authorization tuples.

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
| Idempotent writes | Yes | Yes (upsert in a transaction) |
| Pagination | Yes (`limit`/`offset`) | Yes (`take`/`skip`) |
| Performance | Fastest | Good with indexes |
| Use case | Testing, dev | Production |

## Quick Setup

### InMemory (Development/Testing)

```typescript
import { AuthSystem, InMemoryStorageAdapter } from "polizy";

const storage = new InMemoryStorageAdapter();
const authz = new AuthSystem({ storage, schema });
```

### Prisma (Production)

Supports Prisma 6, Prisma 7 (`@prisma/adapter-pg`), and Prisma 8 (`@prisma/orm-postgres`), and accepts either a root client or a transaction client (`tx`):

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

**Requires Prisma model** (and `contract.prisma` on Prisma 8) - see [PRISMA-ADAPTER.md](references/PRISMA-ADAPTER.md)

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
- Fastest possible reads
- Returns live references — treat results as immutable; use `withSnapshot` for an isolated copy.

### Testing Example

```typescript
import { describe, it, beforeEach } from "node:test";
import { AuthSystem, InMemoryStorageAdapter, defineSchema } from "polizy";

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
- Need audit trail
- Data must survive restarts

### Setup Steps

1. **Install dependencies**
   - Prisma 6 or 7:
     ```bash
     npm install @prisma/client
     npm install -D prisma
     ```
     (`@prisma/client` `^6.0.0 || ^7.0.0` is an optional peer dependency; Prisma 7 also uses a driver adapter such as `@prisma/adapter-pg` and Node 22.12+ or 24+.)
   - Prisma 8 (no polizy peer dependency required):
     ```bash
     npm install @prisma/orm-postgres pg temporal-polyfill
     npm install -D prisma @types/pg
     ```

2. **Add Prisma model** (see [PRISMA-ADAPTER.md](references/PRISMA-ADAPTER.md) for Prisma 6/7 `schema.prisma` and Prisma 8 `contract.prisma`)

3. **Run migrations**
   ```bash
   npx prisma migrate dev --name add_polizy
   # Prisma 8: npx prisma contract emit && npx prisma db update
   ```

4. **Use adapter**
   ```typescript
   import { PrismaAdapter } from "polizy/prisma-storage";
   const storage = PrismaAdapter(prisma); // or PrismaAdapter(db), or PrismaAdapter(tx)
   ```

## Storage Interface

Match `onWhat` against the object when `who` is supplied, even if both identify the same group. With no `who`, it can match either endpoint. The 0.8 [adapter tests](references/CUSTOM-ADAPTERS.md#testing-your-adapter) cover self-links. Preserve malformed restrictions on read so the engine denies them.

All adapters implement the same contract. You can validate any custom adapter using the published contract test suite `polizy/storage-tests`.
The bundled `InMemoryStorageAdapter` and `PrismaAdapter` are both held to this contract, so they behave identically:

```typescript
interface StorageAdapter<S, O> {
  // Idempotent on (subject, relation, object). Re-writing updates the
  // condition, never duplicates. Returns stored tuples in input order.
  write(tuples: InputTuple<S, O>[]): Promise<StoredTuple<S, O>[]>;

  // (who? subject==who) AND (was? relation==was)
  //   AND (onWhat? object==onWhat OR (!who AND subject==onWhat)).
  // An explicit `who` is never dropped — the subject-position arm of `onWhat`
  // only fires when `who` is absent. Returns the number deleted.
  delete(filter: {
    who?: Subject<S> | AnyObject<O>;
    was?: Relation;
    onWhat?: AnyObject<O>;
  }): Promise<number>;

  // Supports { limit, offset } pagination in stable order.
  findTuples(
    filter: Partial<InputTuple<S, O>>,
    options?: { limit?: number; offset?: number },
  ): Promise<StoredTuple<S, O>[]>;

  findSubjects(object, relation, options?: { subjectType?: S }): Promise<Subject<S>[]>;
  findObjects(subject, relation, options?: { objectType?: O }): Promise<AnyObject<O>[]>;

  // Optional: pin a read operation to a single point-in-time snapshot.
  withSnapshot?<T>(fn: (reader: ReadOnlyStorage<S, O>) => Promise<T>): Promise<T>;
}
```

Since 0.6.1, the engine reads storage exclusively through `findTuples`; `findSubjects` and `findObjects` remain part of `StorageAdapter` and the contract suite. `ReadOnlyStorage` is exported as a type from `polizy`. See [CUSTOM-ADAPTERS.md](references/CUSTOM-ADAPTERS.md) for the exact idempotent-write, delete, pagination, and snapshot semantics every adapter must honor.

## Role catalog (runtime roles)

When you use `RoleRegistry` for runtime custom roles, an optional
`RoleCatalogStore` tracks role **existence + labels**. This is metadata only —
**the engine never reads the catalog**. Capabilities (`cap_<action>` tuples) and
assignments (`assignee` membership tuples) live as ordinary tuples in the
`StorageAdapter`, so a role is fully functional even with no catalog at all. The
catalog exists so permission-less roles stay listable (e.g. a freshly-created
role with no caps yet still shows up in `listRoles`/`permissionMatrix`).

Note that `InMemoryRoleCatalog` composite key separator is written as the unicode escape sequence `\u0000` in source (never as an actual control character).

```typescript
// Dev / tests: in-memory catalog
import { AuthSystem, InMemoryStorageAdapter, InMemoryRoleCatalog, RoleRegistry } from "polizy";

const authz = new AuthSystem({ storage: new InMemoryStorageAdapter(), schema });
const roles = new RoleRegistry(authz, schema, { catalog: new InMemoryRoleCatalog() });
```

```typescript
// Production: Prisma-backed catalog
import { AuthSystem, RoleRegistry } from "polizy";
import { PrismaAdapter, PrismaRoleCatalog } from "polizy/prisma-storage";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const authz = new AuthSystem({ storage: PrismaAdapter(prisma), schema });
const roles = new RoleRegistry(authz, schema, { catalog: PrismaRoleCatalog(prisma) });
```

`PrismaRoleCatalog` needs the optional `PolizyRole` Prisma model — see
[PRISMA-ADAPTER.md](references/PRISMA-ADAPTER.md). Like `PrismaAdapter`, it works
with Prisma 6, 7, and 8 clients as well as transaction clients (`tx`). The catalog
is independent of the tuple `StorageAdapter`: you can pair an in-memory catalog
with a Prisma adapter or vice versa, since the engine resolves roles purely from
tuples.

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
| Slow reads | Add indexes on `(subjectType, subjectId, relation)` and `(objectType, objectId, relation)` |
| Too many queries | Reduce group nesting depth |
| Large tuple counts | Periodic cleanup of expired tuples |
| Large `listTuples`/`listAccessibleObjects` results | Page with `{ limit, offset }` |
| Bulk grants | Use `allowMany(grants[])` or `storage.write(tuples[])` |

Use `withReadScope` to share reads across a request. Without field-level types, listings follow the reachable graph. With field-level types, the engine gathers candidates and verifies them individually. If an object listing reaches a field-enabled parent, it can read all links for each hierarchy relation once to find children linked through fields. See
[PERFORMANCE.md](references/PERFORMANCE.md).

## Common Issues

| Issue | Solution |
|-------|----------|
| Data lost on restart | Switch from InMemory to Prisma |
| "Table doesn't exist" | Run `npx prisma migrate deploy` |
| `new PrismaStorageAdapter(...)` fails | It's a factory from `polizy/prisma-storage` — call it, don't `new` it |
| Upsert/idempotent write errors | Add `@@unique([subjectType, subjectId, relation, objectType, objectId])` and migrate |
| Migration fails on the new `@@unique` | Dedupe 0.2.x and earlier duplicate rows first (see migration guide) |
| Time-based grants threw on Prisma | Fixed in 0.3.0 — conditions revive `validSince`/`validUntil` to `Date` on read |
| Revocation removed too much | Fixed in 0.3.0 — both adapters keep an explicit `who` and no longer over-delete |
| Strong check in transaction misses writes / RLS | Root `withSnapshot` opens a new connection; pass `PrismaAdapter(tx)` instead |
| `PrismaAdapter(tx)` escaped rollback on Prisma 7 | Fixed in 0.7.0 — `write()` runs sequentially on `tx` (and Prisma 6 no longer throws) |
| Slow checks | Reduce group/hierarchy depth; index the two hot paths |
| Memory growing | Clean up expired conditional tuples |

## References

- [PRISMA-ADAPTER.md](references/PRISMA-ADAPTER.md) - Full Prisma setup (with `transactionOptions` config)
- [CUSTOM-ADAPTERS.md](references/CUSTOM-ADAPTERS.md) - Building custom adapters & testing with `polizy/storage-tests`
- [PERFORMANCE.md](references/PERFORMANCE.md) - Optimization strategies

## Related Skills

- [polizy-setup](../polizy-setup/SKILL.md) - Initial setup
- [polizy-troubleshooting](../polizy-troubleshooting/SKILL.md) - Debugging
