# Prisma Adapter Setup

Import `PrismaAdapter` or its alias `PrismaStorageAdapter` from `polizy/prisma-storage`. Call the factory with a shared root client or a transaction client. It selects the Prisma 6, 7 or 8 backend from the client.

```ts
import { PrismaAdapter } from "polizy/prisma-storage";
import { prisma } from "./prisma";

const storage = PrismaAdapter(prisma);
```

## Prerequisites

**Prisma 6 or 7** (`@prisma/client` `^6.0.0 || ^7.0.0`, optional peer dependency):

```bash
# Prisma 6
npm install @prisma/client@6
npm install -D prisma@6
# Or Prisma 7 with PostgreSQL
npm install @prisma/client@7 @prisma/adapter-pg@7 pg
npm install -D prisma@7 @types/pg

# Initialize Prisma if not already
npx prisma init
```

Prisma 7 requires Node 22.12+ or 24+, places the datasource URL in `prisma.config.ts`, and passes a driver adapter (such as `@prisma/adapter-pg`) to `new PrismaClient({ adapter })`. Both `prisma-client` and `prisma-client-js` generators work.

**Prisma 8** (release candidates tested in this repository, no polizy peer dependency required)

```bash
npm install @prisma/orm-postgres@8.0.0-rc.25 pg temporal-polyfill
npm install -D prisma@8.0.0-rc.35 @prisma/cli-engine@0.10.4 @types/pg
```

Requires TypeScript >= 5.9. For Prisma 8's `contract.prisma` and client setup, see [Prisma 8 Setup](#prisma-8-setup) below.

## Prisma model for Prisma 6 and 7

Define the tuple model in `prisma/schema.prisma`. For a persistent role catalog include the [optional role model](#optional-role-catalog) too.

```prisma
model PolizyTuple {
  id String @id @default(cuid())

  // Subject (who)
  subjectType String  // e.g., 'user', 'team'
  subjectId   String  // e.g., 'alice', 'team-alpha'

  // Relation (what relationship)
  relation String     // e.g., 'owner', 'member', 'parent'

  // Object (what)
  objectType String   // e.g., 'document', 'folder'
  objectId   String   // e.g., 'doc1', 'folder-a'

  // Optional conditions: { validSince?, validUntil?, attributes? }
  condition Json?

  // This key is required for idempotent writes.
  @@unique([subjectType, subjectId, relation, objectType, objectId])

  // The unique key covers subject lookups. Index the other directions.
  @@index([objectType, objectId, relation])
  @@index([relation, id])
}
```

The five-column unique constraint identifies one grant. Verify that the live database matches the model and generate the Prisma client.

```bash
npx prisma generate
```

## Configure the adapter

This example uses Prisma 6 with PostgreSQL. Use `RepeatableRead` to hold a consistent snapshot across statements on PostgreSQL. Leave `snapshotIsolationLevel` unset on SQLite.

```typescript
import { AuthSystem } from "polizy";
import { PrismaAdapter } from "polizy/prisma-storage";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const storage = PrismaAdapter(prisma, {
  // Optional configuration (root clients only)
  snapshotIsolationLevel: "RepeatableRead", // isolation level for consistency: "strong"
  transactionOptions: {
    maxWait: 5000,    // maximum wait time (Prisma 6/7 default 2000ms; ignored on Prisma 8)
    timeout: 10000,   // timeout for the transaction (Prisma 6/7 default 5000ms)
  }, // measure query and pool wait time before adjusting
});

const authz = new AuthSystem({
  storage,
  schema,
});
```

## Model Name

On Prisma 6 and 7, the adapter reads and writes the `PolizyTuple` model
(`prisma.polizyTuple`). On Prisma 8, it reads `db.orm.public.PolizyTuple` (and
`db.orm.public.PolizyRole` for `PrismaRoleCatalog`). Keep the models in the
default `public` namespace with these exact model and field names.

## Prisma 7 Setup Notes

Prisma 7 uses the same `PolizyTuple` and `PolizyRole` models as Prisma 6, with
the datasource URL configured in `prisma.config.ts` and a driver adapter passed
to `PrismaClient`:

```ts
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client"; // or "@prisma/client"
import { PrismaAdapter } from "polizy/prisma-storage";

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }),
});
const storage = PrismaAdapter(prisma);
```

Both `prisma-client` and `prisma-client-js` generators work, and `PrismaAdapter(prisma)` / `PrismaAdapter(tx)` type-check against generated Prisma 7 types with no casts.

## Prisma 8 Setup

Start `contract.prisma` with `// use prisma-8`. Keep both models in the `public` namespace and use `Jsonb` for `condition` and `actions` to support equality filtering.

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

Configure the contract path and PostgreSQL connection in `prisma.config.ts`.

```ts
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

Instantiate the client and adapter. Create the catalog only if you include `PolizyRole`.

```ts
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

## Optional role catalog

Use `PrismaRoleCatalog` to persist role metadata so `listRoles` and `permissionMatrix` can include roles with no capabilities. The engine checks capabilities (`cap_<action>`) and assignments (`assignee`) using the `PolizyTuple` table. For Prisma 8, the contract above includes the optional model. For Prisma 6 and 7 use this model in `prisma/schema.prisma`.

```prisma
model PolizyRole {
  id      String  @id @default(cuid())
  tenant  String
  key     String
  label   String?
  actions Json

  @@unique([tenant, key])
}
```

Pass the same client to both factories. Use the schema returned by `withRoleScaffold`.

```typescript
import { AuthSystem, RoleRegistry } from "polizy";
import { PrismaAdapter, PrismaRoleCatalog } from "polizy/prisma-storage";
import { prisma } from "./prisma";

const authz = new AuthSystem({
  storage: PrismaAdapter(prisma),
  schema,
});

const roles = new RoleRegistry(authz, schema, {
  catalog: PrismaRoleCatalog(prisma),
});
```

For tests, use `new InMemoryRoleCatalog()`. Omitting the catalog leaves roles discoverable only through their tuples.

## Adapter behavior

Use `allowMany` for a bounded batch. Generated Prisma 6/7 clients with supported PostgreSQL or SQLite bulk operations and the Prisma 8 PostgreSQL adapter can insert new tuples in chunks of up to 128. Conflicts, repeated keys and other clients can require individual upserts. Results follow input order. A single call remains atomic across chunks. Measure initial imports, re-grants with no condition and explicit condition replacements separately. Replaying an explicit condition on an existing key can still issue a per-key upsert even if the values match. Verify client extensions cover bulk operations as well as individual upserts. Root-client `transactionOptions` apply to interactive bulk writes as well as snapshot reads. The caller controls timeouts on an existing transaction.

- **Idempotent writes.** The full tuple key identifies a grant. Re-granting without `when` preserves any existing condition. A supplied condition replaces the entire stored condition.
- **Condition values.** The adapter restores `validSince` and `validUntil` as `Date` values from JSON and preserves attribute predicates. Malformed restrictions must deny access.
- **Revocation.** Combine every supplied filter. With `who` present, `onWhat` must match the object. Without `who`, `onWhat` can match either endpoint. Use `who`, `was` and `onWhat` together to remove one grant.
- **Pagination.** `listTuples(filter, { limit, offset })` delegates raw pagination to storage, ordered by ID, except that filters with multiple distinct relations paginate in memory. Writes between pages can shift offsets.
- **Condition filtering.** `findTuples({ condition: undefined })` leaves the condition unrestricted.

## Index Recommendations

The compound unique key covers subject and membership reads through its leading columns. Keep the reverse `(objectType, objectId, relation)` index for grants and hierarchy links. The `(relation, id)` index helps selective relation-only reads and stable pages. The optional role catalog's unique `(tenant, key)` already supports tenant lists.

Check representative read plans and measure write cost before adding shorter prefix indexes. See [query plans and batch measurements](PERFORMANCE.md).

## Schema Variations

### PostgreSQL with UUID

```prisma
model PolizyTuple {
  id String @id @default(uuid()) @db.Uuid

  subjectType String @db.VarChar(255)
  subjectId   String @db.VarChar(255)
  relation    String @db.VarChar(255)
  objectType  String @db.VarChar(255)
  objectId    String @db.VarChar(512)  // Longer for field-level IDs
  condition   Json?  @db.JsonB

  createdAt DateTime @default(now()) @db.Timestamptz

  @@unique([subjectType, subjectId, relation, objectType, objectId])
  @@index([objectType, objectId, relation])
  @@index([relation, id])
}
```

### Other providers

Use the full unique key. Check the provider's combined index width and collation against real identifiers. Distinct types, IDs and relation names must remain distinct in storage. Test condition round trips, conflict handling and batch limits on the target provider.

### SQLite (Development)

```prisma
model PolizyTuple {
  id String @id @default(cuid())

  subjectType String
  subjectId   String
  relation    String
  objectType  String
  objectId    String
  condition   Json?  // Prisma maps Json to TEXT on SQLite

  @@unique([subjectType, subjectId, relation, objectType, objectId])
  @@index([objectType, objectId, relation])
  @@index([relation, id])
}
```

Use `Json?` for `condition`. A missing condition means an unconditional grant. A malformed restriction, such as a null date inside a condition, denies access.

## Connection Management

Reuse a root client or pool per process. Keep a transaction client within its callback. Track active and waiting connections across all workers. Keep unrelated HTTP calls and retry backoff outside transactions.

For tenant databases, route an authenticated tenant to its own client and verify the schema and indexes on each database. Reuse clients from a bounded pool or registry. Cap total connections across tenants and workers. Close retired pools after requests finish. Creating a client per request or retaining an unbounded client map can exhaust database connections.

## Transactions

On a root client, `write()` is atomic (Prisma 6/7 `$transaction`; Prisma 8
`db.transaction`), and `withSnapshot` opens its own interactive transaction on
a separate connection using `snapshotIsolationLevel` and `transactionOptions`.

To run authorization reads and writes inside your **own** transaction — sharing
its isolation level, uncommitted writes, and session settings (`SET LOCAL` /
`set_config` for RLS) — pass the transaction client `tx` to `PrismaAdapter(tx)`
(and `PrismaRoleCatalog(tx)` if using runtime roles):

```typescript
// Prisma 6 / 7
await prisma.$transaction(async (tx) => {
  const authz = new AuthSystem({ storage: PrismaAdapter(tx), schema });
  const doc = await tx.document.create({ data: { /* ... */ } });
  await authz.allow({ who: user, toBe: "owner", onWhat: { type: "document", id: doc.id } });
  if (!(await authz.check({ who: user, canThey: "edit", onWhat: { type: "document", id: doc.id }, consistency: "strong" }))) {
    throw new Error("forbidden");
  }
});

// Prisma 8
await db.transaction(async (tx) => {
  const authz = new AuthSystem({ storage: PrismaAdapter(tx), schema });
  if (!(await authz.check({ who, canThey: "edit", onWhat }))) {
    throw new Error("forbidden");
  }
  // ... your writes on tx
}, { isolationLevel: "RepeatableRead", timeout: 10000 });
```

Pass Prisma's transaction client directly. The adapter omits `withSnapshot` on `tx` and runs every read and write on that transaction. Its isolation level governs `consistency: "strong"`. Verify that a rollback reverts application data, grants and catalog changes together. A wrapper that hides transaction identity can lose transaction-local behavior.

## Troubleshooting

### Missing table or generated client

Verify the target database, schema, client import path and generated models. The Prisma 6/7 client must expose `polizyTuple` and the Prisma 8 contract must expose `orm.public.PolizyTuple`. Confirm that the generator output path matches the application's import.

### Unique constraint violation on writes

Check the actual constraint name in the database error. The adapter targets `@@unique([subjectType, subjectId, relation, objectType, objectId])`. Verify the full key in both the database and generated client. Check application code for writes that bypass the adapter.

### Changing conditions

Call `allow` on the same grant to replace the entire condition. Include every restriction that should still apply. This example assumes an expiry is the only restriction.

```typescript
await authz.allow({
  who: user,
  toBe: "editor",
  onWhat: doc,
  when: { validUntil: newDate }, // overwrites the existing condition in place
});
```

For standing and temporary access on the same resource, map distinct relations to the action. For example, use `viewer` and `temp_viewer`.

### Slow queries

Compare actual statements and rows for grants, memberships, reverse reads and pages. Confirm indexes exist on the deployed database. See [PERFORMANCE.md](PERFORMANCE.md) for PostgreSQL examples and how to compare plans.
