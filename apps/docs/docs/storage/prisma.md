---
title: Prisma Storage
sidebar_position: 2
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Prisma Storage

The **Prisma Storage Adapter** persists relationship facts (tuples) in a SQL database. `PrismaAdapter` (also exported as `PrismaStorageAdapter`) and `PrismaRoleCatalog` from `polizy/prisma-storage` accept Prisma 6, Prisma 7, and Prisma 8 clients, as well as transaction clients from any of them.

The core `polizy` package does not depend on `@prisma/client`. `@prisma/client` (`^6.0.0 || ^7.0.0`) is an optional peer dependency of `polizy`, and Prisma 8 requires no polizy peer dependency because the adapter does not import Prisma packages.

---

## 1. Install dependencies

<Tabs>
  <TabItem value="prisma6" label="Prisma 6" default>

```bash
npm install @prisma/client@6
npm install --save-dev prisma@6
```

  </TabItem>
  <TabItem value="prisma7" label="Prisma 7">

Prisma 7 requires Node.js `22.12+` or `24+` and a driver adapter such as `@prisma/adapter-pg`:

```bash
npm install @prisma/client@7 @prisma/adapter-pg@7 pg
npm install --save-dev prisma@7 @types/pg
```

  </TabItem>
  <TabItem value="prisma8" label="Prisma 8">

Use TypeScript `>= 5.9` with this tested combination of Prisma 8 packages.

```bash
npm install @prisma/orm-postgres@8.0.0-rc.25 pg temporal-polyfill
npm install --save-dev prisma@8.0.0-rc.35 @prisma/cli-engine@0.10.4 @types/pg
```

  </TabItem>
</Tabs>

---

## 2. Define the model in your schema

<Tabs>
  <TabItem value="prisma6-7" label="Prisma 6 & 7 (schema.prisma)" default>

Add `PolizyTuple` to `schema.prisma`. Add `PolizyRole` as well if you use `PrismaRoleCatalog`.

:::warning

Use the exact field names and compound `@@unique` constraint. Rewriting a grant updates its condition only when one is supplied.

:::

```prisma
model PolizyTuple {
  id          String  @id @default(cuid())
  subjectType String
  subjectId   String
  relation    String
  objectType  String
  objectId    String
  condition   Json?

  @@unique([subjectType, subjectId, relation, objectType, objectId])
  @@index([objectType, objectId, relation])
  @@index([relation, id])
}

// Only needed for PrismaRoleCatalog
model PolizyRole {
  id      String  @id @default(cuid())
  tenant  String
  key     String
  label   String?
  actions Json

  @@unique([tenant, key])
}
```

  </TabItem>
  <TabItem value="prisma8" label="Prisma 8 (contract.prisma)">

Create `contract.prisma`. The `// use prisma-8` header is required. Both models must live in the default `public` namespace with these exact model and field names (the adapter reads `db.orm.public.PolizyTuple` and `db.orm.public.PolizyRole`).

Use `Jsonb` for `condition` and `actions` to support JSON equality filters.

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

  </TabItem>
</Tabs>

---

### Index design

The tuple's compound unique key enforces one grant per subject, relation and object. Its leading columns serve subject and membership lookups. The role catalog's unique key also serves tenant lookups.

Use `(objectType, objectId, relation)` for direct grants and reverse traversal, and `(relation, id)` for relation-wide traversal and ordered raw pages. Verify query plans and write costs on representative data. See [index design](./adapter-reference.md#key-specifications).

## 3. Generate the client or contract

The database must contain the tables, fields and constraints defined above. Client or contract generation only prepares the application code.

<Tabs>
  <TabItem value="prisma6-7" label="Prisma 6 & 7" default>

For Prisma 7, put the datasource URL in `prisma.config.ts`. Both the `prisma-client` and `prisma-client-js` generators work.

```bash
npx prisma generate
```

  </TabItem>

  <TabItem value="prisma8" label="Prisma 8">

Configure `prisma.config.ts`:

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

Emit `contract.json` and `contract.d.ts` next to the contract.

```bash
npx prisma contract emit
```

  </TabItem>
</Tabs>

---

## 4. Import and configure the adapter

:::important

Call the factory as `PrismaAdapter(prisma)` or `PrismaStorageAdapter(prisma)` without `new`.

:::

<Tabs>
  <TabItem value="prisma6" label="Prisma 6" default>

```ts
import { AuthSystem } from "polizy";
import { PrismaAdapter } from "polizy/prisma-storage";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const storage = PrismaAdapter(prisma);

const authz = new AuthSystem({
  schema,
  storage,
});
```

  </TabItem>
  <TabItem value="prisma7" label="Prisma 7">

Prisma 7 takes a driver adapter on `PrismaClient`. `PrismaAdapter(prisma)` and `PrismaAdapter(tx)` type-check against generated Prisma 7 types without casts.

```ts
import { AuthSystem } from "polizy";
import { PrismaAdapter } from "polizy/prisma-storage";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client";

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }),
});
const storage = PrismaAdapter(prisma);

const authz = new AuthSystem({
  schema,
  storage,
});
```

  </TabItem>
  <TabItem value="prisma8" label="Prisma 8">

```ts
import { AuthSystem } from "polizy";
import postgres from "@prisma/orm-postgres/runtime";
import { contractFromJson } from "@prisma/orm-postgres/static";
import { PrismaAdapter } from "polizy/prisma-storage";
import type { Contract } from "./prisma/contract.d.ts";
import contractJson from "./prisma/contract.json" with { type: "json" };

const db = postgres({
  contract: contractFromJson<Contract>(contractJson),
  url: process.env.DATABASE_URL,
});
const storage = PrismaAdapter(db);

const authz = new AuthSystem({
  schema,
  storage,
});
```

  </TabItem>
</Tabs>

---

## 5. Enable Strong Consistency (PostgreSQL)

By default, queries in polizy run as live reads. When you pass `consistency: "strong"`, a root-client adapter runs the operation inside `withSnapshot`, opening an interactive transaction using the configured isolation level. PostgreSQL needs repeatable reads or stronger isolation for a single snapshot across statements.

On PostgreSQL, configure `snapshotIsolationLevel: "RepeatableRead"` to keep a consistent view throughout the operation.

```ts
const storage = PrismaAdapter(prisma, {
  snapshotIsolationLevel: "RepeatableRead",
});
```

On Prisma 8, `snapshotIsolationLevel` requires `@prisma/orm-postgres` `8.0.0-rc.25` or later.

For SQLite, leave `snapshotIsolationLevel` unset because SQLite read transactions are already snapshots.

### Customizing Transaction Timeouts

On a root client, use `transactionOptions` to configure interactive transactions for `withSnapshot` and bulk writes.

```ts
const storage = PrismaAdapter(prisma, {
  snapshotIsolationLevel: "RepeatableRead",
  transactionOptions: {
    maxWait: 5000, // Prisma 6/7 only: time (in ms) to wait for a connection (default: 2000)
    timeout: 10000, // Transaction timeout (in ms) (default: 5000 in Prisma 6/7)
  },
});
```

- **Prisma 6 and 7**: Both `maxWait` and `timeout` are passed to `prisma.$transaction`.
- **Prisma 8**: `timeout` is passed to `db.transaction`. Prisma 8 has no `maxWait`, so `maxWait` is ignored.

For more details on read scopes and strong consistency, see **[Consistency & Read-After-Write](../performance/consistency.md)**.

---

## 6. Passing a Transaction Client

Both `PrismaAdapter` and `PrismaRoleCatalog` accept an active transaction client instead of a root client:

- **Prisma 6 and 7**: the `tx` from `prisma.$transaction(async (tx) => ...)`.
- **Prisma 8**: the `tx` from `db.transaction(async (tx) => ...)`.

When given a transaction client:

1. Every read and write runs on that transaction, using its isolation level, its RLS / `set_config` settings, and its uncommitted writes.
2. The adapter does **not** expose `withSnapshot`, so `consistency: "strong"` reads also run on the caller's transaction instead of opening a separate connection.
3. All writes, including `allowMany` batches, commit or roll back with the caller’s transaction. Bind the role catalog to that same transaction when updating role metadata and capability tuples together.

Prisma marks its own transaction clients (Prisma 6/7: an internal transaction symbol; Prisma 8: the `invalidated` flag on `tx`), and polizy treats a client with that mark as a transaction client. Any other client (a root client, an `$extends` client, or your own wrapper) is a root client: writes run in one transaction through its `$transaction` / `transaction()`, and it gets `withSnapshot`. Pass Prisma's `tx` itself, not a wrapper around it. An object that is neither (no transaction mark and no `$transaction` / `transaction()` method) is rejected when the adapter is created, because its writes could not be atomic.

<Tabs>
  <TabItem value="prisma6-7-tx" label="Prisma 6 & 7" default>

```ts
await prisma.$transaction(async (tx) => {
  const authz = new AuthSystem({ storage: PrismaAdapter(tx), schema });
  if (!(await authz.check({ who, canThey: "edit", onWhat }))) {
    throw new Error("forbidden");
  }
  // ... your writes on tx
});
```

  </TabItem>
  <TabItem value="prisma8-tx" label="Prisma 8">

```ts
await db.transaction(
  async (tx) => {
    const authz = new AuthSystem({ storage: PrismaAdapter(tx), schema });
    if (!(await authz.check({ who, canThey: "edit", onWhat }))) {
      throw new Error("forbidden");
    }
    // ... your writes on tx
  },
  { isolationLevel: "RepeatableRead", timeout: 10000 },
);
```

  </TabItem>
</Tabs>

---

### Keeping transactions short

Reuse the root client or pool for the lifetime of the process. Create transaction-bound adapters inside their callbacks only. Avoid per-row transactions and unrelated network calls while holding a connection.

Use `allowMany` for a bounded batch. Generated Prisma 6/7 clients with supported PostgreSQL or SQLite bulk operations and the Prisma 8 PostgreSQL adapter can insert new tuples in chunks of up to 128. Conflicts, repeated keys and other clients can require individual upserts. Results follow input order. A single call remains atomic across chunks. Measure initial imports, re-grants with no condition and explicit condition replacements separately. Repeating a grant with an explicit condition can issue a per-key upsert even if the values match. Verify client extensions cover bulk operations as well as individual upserts. For transaction-bound adapters, the caller controls transaction timeouts.

## 7. Role Catalog (`PrismaRoleCatalog`)

If you use `RoleRegistry` with a persistent catalog, `PrismaRoleCatalog` accepts the same Prisma 6, 7, and 8 root and transaction clients as `PrismaAdapter` and reads/writes the `PolizyRole` table:

```ts
import { AuthSystem, RoleRegistry } from "polizy";
import { PrismaAdapter, PrismaRoleCatalog } from "polizy/prisma-storage";

const storage = PrismaAdapter(client);
const catalog = PrismaRoleCatalog(client);
const authz = new AuthSystem({ storage, schema });

const roles = new RoleRegistry(authz, schema, { catalog });
```
