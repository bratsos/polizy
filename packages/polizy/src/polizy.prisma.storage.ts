/**
 * @module polizy/prisma-storage
 */

import type {
  ReadOnlyStorage,
  StorageAdapter,
  TupleBatch,
} from "./polizy.storage";
import type { RoleCatalogRecord, RoleCatalogStore } from "./role-registry";
import type {
  AnyObject,
  Condition,
  InputTuple,
  ObjectType,
  Relation,
  StoredTuple,
  Subject,
  SubjectType,
} from "./types";

/**
 * The minimal Prisma 6/7 client surface this adapter uses. Defining it
 * structurally — rather than importing `PrismaClient` from `@prisma/client` —
 * keeps the library's type-check independent of whether the consumer has run
 * `prisma generate`, and avoids coupling to a specific Prisma version. Any
 * generated client that exposes a `polizyTuple` delegate satisfies this shape,
 * including the `tx` client of an interactive transaction.
 */
type PrismaClientLike = {
  $transaction?(operations: any[]): Promise<any[]>;
  polizyTuple: {
    upsert(args: any): any;
    createManyAndReturn?(args: any): Promise<any[]>;
    deleteMany(args: any): Promise<{ count: number }>;
    findMany(args: any): Promise<any[]>;
  };
};

/**
 * A Prisma 8 client (`postgres({ contract })` from `@prisma/orm-postgres`) or
 * the `tx` that its `transaction()` callback receives. Typed loosely so any
 * contract's client fits; the contract must declare the `PolizyTuple` model (and
 * `PolizyRole` for the role catalog) in the `public` namespace.
 */
type Prisma8ClientLike = {
  orm: { public: object };
  transaction?: unknown;
};

type PrismaAdapterOptions = {
  /**
   * Isolation level for {@link StorageAdapter.withSnapshot}. With Postgres use
   * `"RepeatableRead"` — MVCC means readers never block writers and writers
   * never block readers. SQLite ignores isolation levels (its read
   * transaction is already a snapshot), so leave it unset there. For Prisma 8,
   * use `@prisma/orm-postgres` 8.0.0-rc.25 or later for configurable snapshot
   * isolation.
   */
  snapshotIsolationLevel?: string;
  /**
   * Options for the underlying interactive transaction. Prisma 6/7 defaults
   * are maxWait 2s, timeout 5s. Raise them for strong-consistency list
   * operations over large stores. Prisma 8 has no `maxWait`; only `timeout`
   * applies there.
   */
  transactionOptions?: {
    maxWait?: number;
    timeout?: number;
  };
};

/** The `findMany` delegate, available both on the client and inside a tx. */
type TupleDelegate = { findMany(args: any): Promise<any[]> };

/** Prisma's interactive (callback) transaction form. */
type InteractiveTransaction = <R>(
  fn: (tx: Pick<PrismaClientLike, "polizyTuple">) => Promise<R>,
  options?: { isolationLevel?: string; maxWait?: number; timeout?: number },
) => Promise<R>;

/**
 * Revive a condition read from a JSON column. JSON does not preserve `Date`, so
 * `validSince`/`validUntil` come back as ISO strings — convert them back to
 * `Date` so the engine's condition logic receives the contract it expects.
 */
function reviveCondition(raw: unknown): Condition | undefined {
  if (raw == null) return undefined;
  // Only a missing column means no condition. A corrupt constraint must
  // survive decoding as an invalid condition so the engine denies the row.
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { validUntil: new Date(Number.NaN) };
  }
  const c = raw as Record<string, unknown>;
  const out: Condition = {};
  for (const field of ["validSince", "validUntil"] as const) {
    const value = c[field];
    if (value !== undefined) {
      out[field] =
        value instanceof Date
          ? value
          : new Date(
              typeof value === "string" || typeof value === "number"
                ? value
                : Number.NaN,
            );
    }
  }
  if (c.attributes !== undefined) {
    if (!Array.isArray(c.attributes))
      return { validUntil: new Date(Number.NaN) };
    out.attributes = c.attributes as Condition["attributes"];
  }
  return out;
}

function mapPrismaTupleToStoredTuple<
  S extends SubjectType,
  O extends ObjectType,
>(prismaTuple: any): StoredTuple<S, O> {
  return {
    id: prismaTuple.id,
    subject: { type: prismaTuple.subjectType as S, id: prismaTuple.subjectId },
    relation: prismaTuple.relation,
    object: { type: prismaTuple.objectType as O, id: prismaTuple.objectId },
    condition: reviveCondition(prismaTuple.condition),
  };
}

/** Map a tuple filter to column equalities (both Prisma generations use them). */
function tupleWhere(filter: Partial<InputTuple>): Record<string, unknown> {
  const where: Record<string, unknown> = {};
  if (filter.subject) {
    where.subjectType = filter.subject.type;
    where.subjectId = filter.subject.id;
  }
  if (filter.relation) {
    where.relation = filter.relation;
  }
  if (filter.object) {
    where.objectType = filter.object.type;
    where.objectId = filter.object.id;
  }
  if (filter.condition !== undefined) {
    where.condition = filter.condition;
  }
  return where;
}

// The unique key fixes the opposite endpoint and relation, so each projected
// endpoint occurs just once. Avoid fetching, decoding or deduplicating full tuples.
function endpointReader<S extends SubjectType, O extends ObjectType>(
  find: (
    where: Record<string, unknown>,
    typeColumn: string,
    idColumn: string,
  ) => PromiseLike<any[]>,
): Pick<ReadOnlyStorage<S, O>, "findSubjects" | "findObjects"> {
  return {
    async findSubjects(object, relation, options) {
      const rows = await find(
        {
          objectType: object.type,
          objectId: object.id,
          relation,
          ...(options?.subjectType && { subjectType: options.subjectType }),
        },
        "subjectType",
        "subjectId",
      );
      return rows.map((r) => ({ type: r.subjectType as S, id: r.subjectId }));
    },
    async findObjects(subject, relation, options) {
      const rows = await find(
        {
          subjectType: subject.type,
          subjectId: subject.id,
          relation,
          ...(options?.objectType && { objectType: options.objectType }),
        },
        "objectType",
        "objectId",
      );
      return rows.map((r) => ({ type: r.objectType as O, id: r.objectId }));
    },
  };
}

const tupleFields = {
  id: true,
  subjectType: true,
  subjectId: true,
  relation: true,
  objectType: true,
  objectId: true,
  condition: true,
};

// Keep statements inside SQLite's conservative 999-bind limit, even if an
// adapter is called directly or a schema has an unusually large relation set.
// Split on distinct IDs only, preserving the database's order within each ID.
async function readBatch<S extends SubjectType, O extends ObjectType>(
  { ids, relations }: TupleBatch,
  query: (ids: string[], relations?: readonly string[]) => PromiseLike<any[]>,
): Promise<StoredTuple<S, O>[]> {
  if (!ids.length || relations?.length === 0) return [];
  const distinct = ids.length > 256 ? [...new Set(ids)] : ids;
  const filter =
    relations && relations.length > 512 ? new Set(relations) : undefined;
  const result: StoredTuple<S, O>[] = [];
  for (let i = 0; i < distinct.length; i += 256) {
    const rows = await query(
      distinct.slice(i, i + 256),
      filter ? undefined : relations,
    );
    for (const row of rows) {
      if (!filter || filter.has(row.relation))
        result.push(mapPrismaTupleToStoredTuple<S, O>(row));
    }
  }
  return result;
}

/** Both live reads and snapshot reads use the delegate they were handed. */
function prismaReader<S extends SubjectType, O extends ObjectType>(
  tuple: TupleDelegate,
): ReadOnlyStorage<S, O> {
  return {
    ...endpointReader<S, O>((where, type, id) =>
      tuple.findMany({
        where,
        select: { [type]: true, [id]: true },
      }),
    ),
    async findTuples(filter, options) {
      if (options?.limit === 0) return [];
      const where = tupleWhere(filter);
      // Prisma 6/7 treats JSON objects as filter expressions unless wrapped.
      if (filter.condition !== undefined)
        where.condition = { equals: filter.condition };
      const rows = await tuple.findMany({
        where,
        ...(options?.offset !== undefined ? { skip: options.offset } : {}),
        ...(options?.limit !== undefined ? { take: options.limit } : {}),
        orderBy: { id: "asc" },
        select: tupleFields,
      });
      return rows.map(mapPrismaTupleToStoredTuple<S, O>);
    },
    findTuplesBatch(batch) {
      return readBatch<S, O>(batch, (ids, relations) =>
        tuple.findMany({
          where: {
            [`${batch.by}Type`]: batch.type,
            [`${batch.by}Id`]: { in: ids },
            ...(relations && { relation: { in: relations } }),
          },
          orderBy: { id: "asc" },
          select: tupleFields,
        }),
      );
    },
  };
}

/**
 * Prisma marks the client of an interactive transaction: Prisma 6 to 7.4 with
 * `prisma.client.transaction.id`, Prisma 7.5 and later with
 * `…transaction.scope_context`. Root clients, extended clients and hand-made
 * wrappers carry neither.
 */
const PRISMA_TX_MARKS = [
  Symbol.for("prisma.client.transaction.id"),
  Symbol.for("prisma.client.transaction.scope_context"),
];
const isPrismaTransaction = (c: object) =>
  PRISMA_TX_MARKS.some((mark) => mark in c);

/** An unmarked client must open its own transactions, or multi-row writes could partially commit. */
function cannotWriteAtomically(): never {
  throw new Error(
    "polizy: pass PrismaAdapter a Prisma client or the `tx` of an interactive transaction. This object is neither: it has no $transaction()/transaction() method and no Prisma transaction mark, so its writes could not be atomic.",
  );
}

/** A Prisma 8 client has `orm`; a Prisma 6/7 one has model delegates (even if an extension adds `orm`). */
const isPrisma8 = (c: object): c is Prisma8ClientLike =>
  "orm" in c && !("polizyTuple" in c) && !("polizyRole" in c);

/** The (subject, relation, object) identity columns of a tuple. */
function tupleKey(tuple: InputTuple) {
  return {
    subjectType: tuple.subject.type,
    subjectId: tuple.subject.id,
    relation: tuple.relation,
    objectType: tuple.object.type,
    objectId: tuple.object.id,
  };
}

/**
 * A condition is only written when provided, so re-granting a tuple without a
 * `when` leaves any existing condition untouched (revoke to clear it).
 */
function conditionUpdate(tuple: InputTuple) {
  return tuple.condition !== undefined ? { condition: tuple.condition } : {};
}

async function upsertInOrder(
  tuples: InputTuple[],
  upsert: (tuple: InputTuple) => PromiseLike<any>,
) {
  const rows: any[] = [];
  for (const tuple of tuples) rows.push(await upsert(tuple));
  return rows;
}

type TupleKey = ReturnType<typeof tupleKey>;
type CreateRow = TupleKey & { condition?: Condition };
const identity = (key: TupleKey) =>
  JSON.stringify([
    key.subjectType,
    key.subjectId,
    key.relation,
    key.objectType,
    key.objectId,
  ]);

/**
 * Runs entirely on the caller's transaction. A bulk RETURNING clause need not
 * preserve order. Insert the first occurrence of each key once, match its row
 * by all five columns, and apply conflicts and later conditions in input order.
 * Each result retains the condition in effect at that position.
 */
async function writeReturning(
  tuples: InputTuple[],
  insert: (rows: CreateRow[]) => PromiseLike<any[]>,
  upsert: (tuple: InputTuple) => PromiseLike<any>,
  options: {
    sqlite?: TupleDelegate;
    readConflicts?: (keys: TupleKey[]) => PromiseLike<any[]>;
  },
) {
  const result: any[] = [];
  // 128 * 7 columns stays below SQLite's classic 999 variable ceiling.
  for (let i = 0; i < tuples.length; i += 128) {
    const pending = tuples.slice(i, i + 128).map((tuple) => {
      const key = tupleKey(tuple);
      // Undefined equality filters can be omitted by Prisma. Never issue a
      // broadened lookup for malformed input from an untyped caller.
      if (Object.values(key).some((value) => typeof value !== "string"))
        throw new TypeError("polizy: tuple identity fields must be strings");
      return { tuple, key, id: identity(key) };
    });
    const first = new Map<string, CreateRow>();
    for (const { tuple, key, id } of pending) {
      if (!first.has(id)) first.set(id, { ...key, ...conditionUpdate(tuple) });
    }
    const current = new Map<string, any>();
    if (options.sqlite) {
      // SQLite lacks skipDuplicates but serializes writers. Probe the unique
      // index inside the same transaction. Never use pre-read rows on Postgres.
      const existing = await options.sqlite.findMany({
        where: {
          OR: [...new Map(pending.map(({ id, key }) => [id, key])).values()],
        },
        select: tupleFields,
      });
      for (const row of existing) {
        const id = identity(row);
        first.delete(id);
        current.set(id, row);
      }
    }
    const inserted = new Map<string, any>();
    if (first.size) {
      for (const row of await insert([...first.values()])) {
        inserted.set(identity(row), row);
      }
    }
    if (options.readConflicts && inserted.size !== first.size) {
      // Only unchanged re-grants can share a lookup. Read after the INSERT
      // so even a concurrent winner is visible at READ COMMITTED.
      const skipped: TupleKey[] = [];
      for (const [id, row] of first) {
        if (!inserted.has(id) && row.condition === undefined) skipped.push(row);
      }
      if (skipped.length > 1) {
        for (const row of await options.readConflicts(skipped)) {
          current.set(identity(row), row);
        }
      }
    }
    for (const { tuple, id } of pending) {
      let row = inserted.get(id);
      if (row) inserted.delete(id);
      else if (tuple.condition === undefined) row = current.get(id);
      // Upsert changed conditions, unresolved conflicts and rows deleted
      // between ON CONFLICT DO NOTHING and the follow-up read.
      row ??= await upsert(tuple);
      current.set(id, row);
      result.push(row);
    }
  }
  return result;
}

/**
 * Storage adapter for Prisma 6, 7 and 8.
 *
 * Pass the root client, or the transaction client your own code is running in
 * (Prisma 6/7: the `tx` of `prisma.$transaction(async (tx) => …)`; Prisma 8:
 * the `tx` of `db.transaction(async (tx) => …)`). With a transaction client,
 * every read and write runs on that transaction — under its isolation level,
 * row-level-security settings and uncommitted writes — and the adapter offers
 * no `withSnapshot`, so `consistency: "strong"` reads follow your transaction.
 */
export function PrismaAdapter<
  S extends SubjectType = SubjectType,
  O extends ObjectType = ObjectType,
>(
  prisma: PrismaClientLike | Prisma8ClientLike,
  options?: PrismaAdapterOptions,
): StorageAdapter<S, O> {
  if (isPrisma8(prisma)) return prisma8Adapter<S, O>(prisma, options);
  const p = prisma;
  const snapshotIsolationLevel = options?.snapshotIsolationLevel;
  // On an interactive-transaction client, run on the caller's transaction:
  // Prisma 7's tx keeps a `$transaction` whose batch form would commit apart.
  const inTransaction = isPrismaTransaction(p);
  // Captured once: the adapter's mode cannot change after construction.
  const transaction =
    !inTransaction && typeof p.$transaction === "function"
      ? p.$transaction.bind(p)
      : undefined;
  if (!inTransaction && !transaction) cannotWriteAtomically();
  const adapter: StorageAdapter<S, O> = {
    ...prismaReader<S, O>(p.polizyTuple),
    async write(tuples: InputTuple<S, O>[]): Promise<StoredTuple<S, O>[]> {
      if (!tuples.length) return [];
      type Delegate = PrismaClientLike["polizyTuple"];
      const upsert = (delegate: Delegate, tuple: InputTuple) => {
        const key = tupleKey(tuple);
        const condition = conditionUpdate(tuple);
        return delegate.upsert({
          where: { subjectType_subjectId_relation_objectType_objectId: key },
          create: { ...key, ...condition },
          update: condition,
        });
      };
      // Prisma exposes a provider hint on generated clients. Unknown providers,
      // unmarked wrappers and delegates without RETURNING use ordered upserts.
      const provider = (p as { _activeProvider?: unknown })._activeProvider;
      let rows: any[];
      if (
        tuples.length > 1 &&
        (provider === "postgresql" || provider === "sqlite") &&
        typeof p.polizyTuple.createManyAndReturn === "function"
      ) {
        const run = ({ polizyTuple: model }: { polizyTuple: Delegate }) => {
          const create = model.createManyAndReturn?.bind(model);
          if (!create)
            return upsertInOrder(tuples, (tuple) => upsert(model, tuple));
          return writeReturning(
            tuples,
            (data) =>
              create({
                data,
                ...(provider === "postgresql" && { skipDuplicates: true }),
                select: tupleFields,
              }),
            (tuple) => upsert(model, tuple),
            // An empty-update Prisma 6/7 upsert reads an existing row with
            // plain SELECTs. Combine those reads for unchanged Postgres grants.
            provider === "sqlite"
              ? { sqlite: model }
              : {
                  readConflicts: (keys) =>
                    model.findMany({
                      where: { OR: keys },
                      select: tupleFields,
                    }),
                },
          );
        };
        rows = transaction
          ? await (transaction as unknown as InteractiveTransaction)(
              run,
              options?.transactionOptions,
            )
          : await run(p);
      } else if (transaction) {
        rows = await transaction(
          tuples.map((tuple) => upsert(p.polizyTuple, tuple)),
        );
      } else {
        // The caller's transaction provides atomicity.
        rows = await upsertInOrder(tuples, (tuple) =>
          upsert(p.polizyTuple, tuple),
        );
      }
      return rows.map(mapPrismaTupleToStoredTuple) as StoredTuple<S, O>[];
    },

    async delete(filter: {
      who?: Subject<S> | AnyObject<O>;
      was?: Relation;
      onWhat?: AnyObject<O>;
    }): Promise<number> {
      if (!filter.who && !filter.was && !filter.onWhat) {
        // Guard against accidental full deletion (AuthSystem also guards).
        return 0;
      }

      const where: any = {};
      if (filter.who) {
        where.subjectType = filter.who.type;
        where.subjectId = filter.who.id;
      }
      if (filter.was) {
        where.relation = filter.was;
      }
      if (filter.onWhat && filter.who) {
        where.objectType = filter.onWhat.type;
        where.objectId = filter.onWhat.id;
      } else if (filter.onWhat) {
        where.OR = [
          { objectType: filter.onWhat.type, objectId: filter.onWhat.id },
          { subjectType: filter.onWhat.type, subjectId: filter.onWhat.id },
        ];
      }

      const result = await p.polizyTuple.deleteMany({ where });
      return result.count;
    },
  };
  if (!transaction) return adapter;

  /**
   * Run `fn` inside one interactive transaction so every read sees the same
   * snapshot. Postgres with `snapshotIsolationLevel: "RepeatableRead"` gives
   * true MVCC point-in-time reads without blocking writers; SQLite's read
   * transaction is a snapshot already.
   */
  return {
    ...adapter,
    withSnapshot<T>(fn: (reader: ReadOnlyStorage<S, O>) => Promise<T>) {
      // `transaction` is bound to the client; the cast only selects the
      // interactive overload.
      let txOpts:
        | { isolationLevel?: string; maxWait?: number; timeout?: number }
        | undefined = undefined;
      if (snapshotIsolationLevel || options?.transactionOptions) {
        txOpts = {
          ...(snapshotIsolationLevel
            ? { isolationLevel: snapshotIsolationLevel }
            : {}),
          ...options?.transactionOptions,
        };
      }
      return (transaction as unknown as InteractiveTransaction)(
        (tx) => fn(prismaReader<S, O>(tx.polizyTuple)),
        txOpts,
      );
    },
  };
}

/**
 * Alias for {@link PrismaAdapter}. Provided so the documented
 * `PrismaStorageAdapter` name resolves; both are the same factory.
 */
export const PrismaStorageAdapter = PrismaAdapter;

// --- Prisma 8 (`@prisma/orm-postgres`) ---------------------------------------

/** The slice of a Prisma 8 ORM collection (`db.orm.public.<Model>`) used here. */
type OrmCollection = {
  where(
    filter:
      | Record<string, unknown>
      | ((row: any, helpers: { fns: any }) => unknown),
  ): OrmCollection;
  select(...fields: string[]): OrmCollection;
  forUpdate(): OrmCollection;
  orderBy(order: (row: any) => unknown): OrmCollection;
  limit(n: number): OrmCollection;
  offset(n: number): OrmCollection;
  all(): PromiseLike<any[]>;
  first(): PromiseLike<any>;
  createAll?(
    rows: object[],
    options: { onConflict: "skip"; conflictOn: string[] },
  ): PromiseLike<any[]>;
  upsert(input: {
    create: object;
    update: object;
    conflictOn: object;
  }): PromiseLike<any>;
  deleteAndCount(): PromiseLike<number>;
};

type OrmScope = { orm: { public: Record<string, OrmCollection | undefined> } };

/**
 * A Prisma 8 client that can open transactions. The `tx` of
 * `db.transaction()` carries an `invalidated` flag that root clients lack; on
 * it, polizy runs every query on the caller's transaction.
 */
type OrmRoot = OrmScope & {
  transaction<R>(
    fn: (tx: OrmScope) => PromiseLike<R>,
    options?: { isolationLevel?: string; timeout?: number },
  ): Promise<R>;
};

const isOrmTransaction = (c: OrmScope) =>
  typeof (c as { invalidated?: unknown }).invalidated === "boolean";

const isOrmRoot = (c: OrmScope): c is OrmRoot =>
  !isOrmTransaction(c) &&
  typeof (c as Partial<OrmRoot>).transaction === "function";

function ormModel(client: OrmScope, name: string): OrmCollection {
  const model = client.orm.public[name];
  if (!model) {
    throw new Error(
      `polizy: the Prisma 8 client has no '${name}' model in the 'public' namespace. Add it to your contract and run \`prisma contract emit\`.`,
    );
  }
  return model;
}

/** The read surface over a Prisma 8 client or transaction. */
function ormReader<S extends SubjectType, O extends ObjectType>(
  client: OrmScope,
): ReadOnlyStorage<S, O> {
  const model = ormModel(client, "PolizyTuple");
  return {
    ...endpointReader<S, O>((where, type, id) =>
      model.where(where).select(type, id).all(),
    ),
    async findTuples(filter, options) {
      if (options?.limit === 0) return [];
      let query = model.where(tupleWhere(filter)).orderBy((t) => t.id.asc());
      if (options?.offset !== undefined) query = query.offset(options.offset);
      if (options?.limit !== undefined) query = query.limit(options.limit);
      const rows = await query.select(...Object.keys(tupleFields)).all();
      return rows.map(mapPrismaTupleToStoredTuple<S, O>);
    },
    findTuplesBatch(batch) {
      return readBatch<S, O>(batch, (ids, relations) => {
        let query = model
          .where({ [`${batch.by}Type`]: batch.type })
          .where((t) => t[`${batch.by}Id`].in(ids));
        if (relations) query = query.where((t) => t.relation.in(relations));
        return query
          .orderBy((t) => t.id.asc())
          .select(...Object.keys(tupleFields))
          .all();
      });
    },
  };
}

/** Lock in a consistent order when grants overlap across transactions. */
function lockExistingTuples(model: OrmCollection, keys: TupleKey[]) {
  return model
    .where((r, { fns }) =>
      fns.or(
        ...keys.map((k) =>
          fns.and(
            r.subjectType.eq(k.subjectType),
            r.subjectId.eq(k.subjectId),
            r.relation.eq(k.relation),
            r.objectType.eq(k.objectType),
            r.objectId.eq(k.objectId),
          ),
        ),
      ),
    )
    .orderBy((t) => t.id.asc())
    .forUpdate()
    .select(...Object.keys(tupleFields))
    .all();
}

function prisma8Adapter<S extends SubjectType, O extends ObjectType>(
  prisma: Prisma8ClientLike,
  options?: PrismaAdapterOptions,
): StorageAdapter<S, O> {
  const client = prisma as OrmScope;
  // Captured once: the adapter's mode cannot change after construction.
  const transaction = isOrmRoot(client)
    ? client.transaction.bind(client)
    : undefined;
  if (!transaction && !isOrmTransaction(client)) cannotWriteAtomically();
  // Keep the transaction for a single upsert too. Depending on the contract
  // and runtime an ORM mutation may read its row back in a second statement.
  const atomically = <R>(fn: (scope: OrmScope) => Promise<R>) =>
    transaction
      ? transaction(
          fn,
          options?.transactionOptions?.timeout !== undefined
            ? { timeout: options.transactionOptions.timeout }
            : undefined,
        )
      : fn(client);

  const adapter: StorageAdapter<S, O> = {
    ...ormReader<S, O>(client),

    async write(tuples: InputTuple<S, O>[]): Promise<StoredTuple<S, O>[]> {
      if (!tuples.length) return [];
      const rows = await atomically(async (scope) => {
        const model = ormModel(scope, "PolizyTuple");
        const upsert = (tuple: InputTuple) => {
          const key = tupleKey(tuple);
          const condition = conditionUpdate(tuple);
          return model.upsert({
            create: { ...key, ...condition },
            update: condition,
            conflictOn: key,
          });
        };
        const create = model.createAll?.bind(model);
        if (create && tuples.length > 1) {
          return writeReturning(
            tuples,
            (data) =>
              create(data, {
                onConflict: "skip",
                conflictOn: [
                  "subjectType",
                  "subjectId",
                  "relation",
                  "objectType",
                  "objectId",
                ],
              }),
            upsert,
            {
              readConflicts:
                typeof model.forUpdate === "function"
                  ? (keys) => lockExistingTuples(model, keys)
                  : undefined,
            },
          );
        }
        return upsertInOrder(tuples, upsert);
      });
      return rows.map(mapPrismaTupleToStoredTuple) as StoredTuple<S, O>[];
    },

    async delete(filter: {
      who?: Subject<S> | AnyObject<O>;
      was?: Relation;
      onWhat?: AnyObject<O>;
    }): Promise<number> {
      const { who, was, onWhat } = filter;
      if (!who && !was && !onWhat) return 0; // never delete everything
      const base: Record<string, unknown> = {};
      if (who) {
        base.subjectType = who.type;
        base.subjectId = who.id;
      }
      if (was) base.relation = was;
      if (who && onWhat) {
        base.objectType = onWhat.type;
        base.objectId = onWhat.id;
      }
      const matching = ormModel(client, "PolizyTuple").where(base);
      if (!onWhat || who) return matching.deleteAndCount();
      // One statement: `onWhat` matches the object OR the subject position.
      // The combinators come from the callback, so polizy imports no Prisma.
      return matching
        .where((t, { fns }) =>
          fns.or(
            fns.and(t.objectType.eq(onWhat.type), t.objectId.eq(onWhat.id)),
            fns.and(t.subjectType.eq(onWhat.type), t.subjectId.eq(onWhat.id)),
          ),
        )
        .deleteAndCount();
    },
  };
  if (!transaction) return adapter;

  const txOptions = {
    ...(options?.snapshotIsolationLevel
      ? { isolationLevel: options.snapshotIsolationLevel }
      : {}),
    ...(options?.transactionOptions?.timeout !== undefined
      ? { timeout: options.transactionOptions.timeout }
      : {}),
  };
  return {
    ...adapter,
    withSnapshot: (fn) =>
      transaction((tx) => fn(ormReader<S, O>(tx)), txOptions),
  };
}

/** The minimal `polizyRole` delegate the role catalog uses. */
type PrismaRoleClientLike = {
  polizyRole: {
    upsert(args: any): Promise<any>;
    deleteMany(args: any): Promise<{ count: number }>;
    findUnique(args: any): Promise<any>;
    findMany(args: any): Promise<any[]>;
  };
};

const roleFields = { tenant: true, key: true, label: true, actions: true };

/** Coerce a stored JSON `actions` column back into a string[]. */
function reviveActions(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((a): a is string => typeof a === "string")
    : [];
}

function mapRoleRecord(row: any): RoleCatalogRecord {
  return {
    tenant: row.tenant,
    key: row.key,
    label: row.label ?? undefined,
    actions: reviveActions(row.actions),
  };
}

/**
 * A persistent {@link RoleCatalogStore} backed by the `PolizyRole` table. Pass
 * it to a {@link RoleRegistry} so empty roles are listable and `assignRole` can
 * verify a role exists. The authorization engine never reads it — capabilities
 * and assignments live in `PolizyTuple` via the {@link PrismaAdapter}.
 *
 * Accepts a Prisma 6/7 client or a Prisma 8 client (or either one's
 * transaction client), like {@link PrismaAdapter}.
 *
 * @example
 * const roles = new RoleRegistry(authz, schema, {
 *   catalog: PrismaRoleCatalog(new PrismaClient()),
 * });
 */
export function PrismaRoleCatalog(
  prisma: PrismaRoleClientLike | Prisma8ClientLike,
): RoleCatalogStore {
  if (isPrisma8(prisma)) return prisma8RoleCatalog(prisma as OrmScope);
  const p = prisma;
  return {
    async upsert(record: RoleCatalogRecord): Promise<void> {
      await p.polizyRole.upsert({
        select: { key: true },
        where: { tenant_key: { tenant: record.tenant, key: record.key } },
        create: {
          tenant: record.tenant,
          key: record.key,
          label: record.label ?? null,
          actions: record.actions,
        },
        update: {
          label: record.label ?? null,
          actions: record.actions,
        },
      });
    },
    async remove(tenant: string, key: string): Promise<void> {
      await p.polizyRole.deleteMany({ where: { tenant, key } });
    },
    async get(tenant: string, key: string): Promise<RoleCatalogRecord | null> {
      const row = await p.polizyRole.findUnique({
        select: roleFields,
        where: { tenant_key: { tenant, key } },
      });
      return row ? mapRoleRecord(row) : null;
    },
    async list(tenant: string): Promise<RoleCatalogRecord[]> {
      const rows = await p.polizyRole.findMany({
        select: roleFields,
        where: { tenant },
        orderBy: { key: "asc" },
      });
      return rows.map(mapRoleRecord);
    },
  };
}

function prisma8RoleCatalog(client: OrmScope): RoleCatalogStore {
  const roles = () => ormModel(client, "PolizyRole");
  roles(); // fail fast on a contract without the model
  return {
    async upsert(record: RoleCatalogRecord): Promise<void> {
      const key = { tenant: record.tenant, key: record.key };
      const fields = { label: record.label ?? null, actions: record.actions };
      await roles()
        .select("key")
        .upsert({
          create: { ...key, ...fields },
          update: fields,
          conflictOn: key,
        });
    },
    async remove(tenant: string, key: string): Promise<void> {
      await roles().where({ tenant, key }).deleteAndCount();
    },
    async get(tenant: string, key: string): Promise<RoleCatalogRecord | null> {
      const row = await roles()
        .where({ tenant, key })
        .select(...Object.keys(roleFields))
        .first();
      return row ? mapRoleRecord(row) : null;
    },
    async list(tenant: string): Promise<RoleCatalogRecord[]> {
      const rows = await roles()
        .where({ tenant })
        .orderBy((r) => r.key.asc())
        .select(...Object.keys(roleFields))
        .all();
      return rows.map(mapRoleRecord);
    },
  };
}
