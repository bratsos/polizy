# Prisma Setup for Polizy

Import `PrismaAdapter` (also exported as `PrismaStorageAdapter`) and the optional `PrismaRoleCatalog` from `polizy/prisma-storage`. The factories select the backend from the client. `@prisma/client` (`^6.0.0 || ^7.0.0`) is an optional peer dependency for Prisma 6 and 7. Prisma 8 uses `@prisma/orm-postgres`.

## Prerequisites

**Prisma 6 or 7:**

```bash
# Prisma 6
npm install @prisma/client@6
npm install -D prisma@6
# Or Prisma 7 with PostgreSQL
npm install @prisma/client@7 @prisma/adapter-pg@7 pg
npm install -D prisma@7 @types/pg
```

Prisma 7 requires Node 22.12+ or 24+, puts the datasource URL in `prisma.config.ts`,
and passes a driver adapter (such as `@prisma/adapter-pg`) to `PrismaClient`.

**Prisma 8** (release candidates tested in this repository, TypeScript >= 5.9)

```bash
npm install @prisma/orm-postgres@8.0.0-rc.25 pg temporal-polyfill
npm install -D prisma@8.0.0-rc.35 @prisma/cli-engine@0.10.4 @types/pg
```

## Prisma model for Prisma 6 and 7

Define `PolizyTuple` in `prisma/schema.prisma`. The compound `@@unique` key is required for idempotent grants. If you use `PrismaRoleCatalog`, also define [the optional role model](../../polizy-storage/references/PRISMA-ADAPTER.md#optional-role-catalog). Prisma 8 uses the contract shown below.

```prisma
model PolizyTuple {
  id          String  @id @default(cuid())
  subjectType String  // e.g. 'user', 'team'
  subjectId   String  // e.g. 'alice', 'team-alpha'
  relation    String  // e.g. 'owner', 'member', 'parent'
  objectType  String  // e.g. 'document', 'folder'
  objectId    String  // e.g. 'doc1', 'folder-a'
  condition   Json?   // optional: time window and/or attribute predicates

  // REQUIRED: each relationship is unique; enables idempotent upserts.
  @@unique([subjectType, subjectId, relation, objectType, objectId])

  // The unique key covers subject lookups. Index the other directions.
  @@index([objectType, objectId, relation])
  @@index([relation, id])
}
```

Keep these model and field names. Check that the database has the same columns and indexes. Generate the client with the compound unique key.

```bash
npx prisma generate
```

## Using the adapter

Call `PrismaStorageAdapter(prisma)` with your shared client. The following initialization uses Prisma 6.

```typescript
import { AuthSystem } from "polizy";
import { PrismaStorageAdapter } from "polizy/prisma-storage"; // alias of PrismaAdapter
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const storage = PrismaStorageAdapter(prisma); // no `new`

const authz = new AuthSystem({ storage, schema });
```

For an extended client (`prisma.$extends(...)`), test tenant restrictions and logging on bulk writes, batch reads and transactions.

### Prisma 7 Client

Prisma 7 uses the same `PolizyTuple` (and optional `PolizyRole`) schema as Prisma 6,
with the datasource URL in `prisma.config.ts` and a driver adapter on `PrismaClient`.
Both `prisma-client` and `prisma-client-js` generators work:

```typescript
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client"; // or "@prisma/client"
import { PrismaStorageAdapter } from "polizy/prisma-storage";

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }),
});
const storage = PrismaStorageAdapter(prisma);
```

`PrismaAdapter(prisma)` and `PrismaAdapter(tx)` type-check against generated
Prisma 7 types with no casts.

### Prisma 8 Setup (`@prisma/orm-postgres`)

Start `contract.prisma` with `// use prisma-8`. Use `Jsonb` for `condition` and `actions` to support equality filters.

```prisma
// use prisma-8

model PolizyTuple {
  id          String @id @onCreate(cuid(2))
  subjectType String
  subjectId   String
  relation    String
  objectType  String
  objectId    String
  condition   Jsonb?

  @@unique([subjectType, subjectId, relation, objectType, objectId])
  @@index([objectType, objectId, relation])
  @@index([relation, id])
}

// Only for PrismaRoleCatalog
model PolizyRole {
  id      String  @id @onCreate(cuid(2))
  tenant  String
  key     String
  label   String?
  actions Jsonb

  @@unique([tenant, key])
}
```

Keep both models in the default `public` namespace. The adapter reads `db.orm.public.PolizyTuple` and `db.orm.public.PolizyRole`. Configure the contract path and PostgreSQL connection in `prisma.config.ts`.

```typescript
import { definePrismaConfig } from "@prisma/cli-engine";
import { defineConfig as ormConfig } from "@prisma/orm-postgres/config";

export default definePrismaConfig({
  orm: ormConfig({
    contract: "./src/prisma/contract.prisma",
    db: { connection: process.env.DATABASE_URL! },
  }),
});
```

Generate the contract types and JSON.

```bash
npx prisma contract emit
```

Use these files to instantiate the client. Create a catalog only when the database includes `PolizyRole`.

```typescript
import postgres from "@prisma/orm-postgres/runtime";
import { contractFromJson } from "@prisma/orm-postgres/static";
import { PrismaAdapter, PrismaRoleCatalog } from "polizy/prisma-storage";
import type { Contract } from "./prisma/contract.d.ts";
import contractJson from "./prisma/contract.json" with { type: "json" };

const db = postgres({
  contract: contractFromJson<Contract>(contractJson),
  url: process.env.DATABASE_URL,
});
const storage = PrismaAdapter(db, { snapshotIsolationLevel: "RepeatableRead" });
const catalog = PrismaRoleCatalog(db);
```

Prisma 8 accepts `transactionOptions.timeout` and ignores `maxWait`. Use `@prisma/orm-postgres` `8.0.0-rc.25` for the snapshot isolation option shown here.

## Choosing Root Client vs Transaction Client

Pass the **root client** (`PrismaAdapter(prisma)` / `PrismaAdapter(db)`) for
general requests:

- `write()` is atomic. Prefer `allowMany` to individual grants for bulk work.
- `consistency: "strong"` runs in `withSnapshot`, opening a new interactive
  transaction on a separate connection using `snapshotIsolationLevel` and
  `transactionOptions`. For PostgreSQL set `snapshotIsolationLevel: "RepeatableRead"` for a stable view across statements. For SQLite leave it unset.

Pass a **transaction client** (`PrismaAdapter(tx)` / `PrismaRoleCatalog(tx)`)
inside an interactive transaction when authorization must share that
transaction's uncommitted writes, isolation level, or session-local RLS
settings (`SET LOCAL` / `set_config(..., true)`). The examples assume a `share` action in your schema.

```typescript
// Prisma 6 / 7
await prisma.$transaction(async (tx) => {
  const authz = new AuthSystem({ storage: PrismaAdapter(tx), schema });
  if (!(await authz.check({ who, canThey: "share", onWhat, consistency: "strong" }))) {
    throw new Error("forbidden");
  }
  await authz.allow({ who: otherUser, toBe: "viewer", onWhat });
});

// Prisma 8
await db.transaction(async (tx) => {
  const authz = new AuthSystem({ storage: PrismaAdapter(tx), schema });
  if (!(await authz.check({ who, canThey: "share", onWhat }))) {
    throw new Error("forbidden");
  }
  // ... your writes on tx
}, { isolationLevel: "RepeatableRead" });
```

With a transaction client:

- Every read and write runs directly on `tx`.
- The adapter omits `withSnapshot`, so `consistency: "strong"` runs on `tx` (no separate connection).
- `write()` runs on `tx`, rolling back atomically with it.
- Pass Prisma's transaction client directly. A wrapper that hides transaction identity can lose transaction-local behavior. Verify rollback and tenant isolation with integration tests.

## Multiple Databases

For tenant databases, route an authenticated tenant to its own client and verify the schema and indexes on each database. Reuse clients from a bounded pool or registry. Cap total connections across tenants and workers. Close retired pools after requests finish. Creating a client per request or retaining an unbounded client map can exhaust database connections.

## Index Recommendations

The compound unique key covers subject and membership reads through its leading columns. Keep the reverse `(objectType, objectId, relation)` index for grants and hierarchy links. The `(relation, id)` index helps selective relation-only reads and stable pages. The optional role catalog's unique `(tenant, key)` already supports tenant lists.

Inspect representative read plans and measure write cost before adding indexes that duplicate a leading prefix. See [query plans and batch measurements](../../polizy-storage/references/PERFORMANCE.md).

## Troubleshooting

- **Adapter import or construction fails.** Import the factory from `polizy/prisma-storage` and pass the configured client directly.
- **Missing model or unique key.** Verify the target database and schema, the exact model and field names, and the compound key in the database and generated client.
- **Client import fails.** Match the Prisma CLI and client major, check the generator's output path and import from that path.
- **Unexpected condition result.** Check that `validSince` and `validUntil` round-trip as `Date` values. Preserve all attribute predicates and pass trusted context to the check. Malformed restrictions deny access.
- **Slow queries.** Compare representative database plans, statement counts and rows returned per request. See the [performance playbook](../../polizy-storage/references/PERFORMANCE.md).
