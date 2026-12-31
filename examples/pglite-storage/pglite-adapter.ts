import type { PGlite, Transaction } from "@electric-sql/pglite";
import type {
  AnyObject,
  Condition,
  InputTuple,
  StorageAdapter,
  StoredTuple,
  Subject,
} from "polizy";

/**
 * A polizy StorageAdapter backed by PGlite (Postgres in WASM).
 *
 * All three examples use this implementation. The five required methods
 * handle writes and simple reads. findTuplesBatch resolves many independent
 * lookups together. A snapshot holds the single PGlite connection until the
 * callback returns, so use only its reader inside the callback.
 * Every tuple is one row: (subject, relation, object) + an optional JSON
 * `condition` (time window / attribute predicates).
 */

/** The single table every polizy adapter manages. Field-level ids like
 *  `doc-payroll#summary` are just normal `object_id` values — polizy's engine
 *  handles the `#field` inheritance, the storage layer stays dumb. */
export const POLIZY_TUPLE_DDL = `
  CREATE TABLE IF NOT EXISTS polizy_tuple (
    id           TEXT PRIMARY KEY,
    subject_type TEXT NOT NULL,
    subject_id   TEXT NOT NULL,
    relation     TEXT NOT NULL,
    object_type  TEXT NOT NULL,
    object_id    TEXT NOT NULL,
    condition    JSONB,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- One fact per (subject, relation, object): makes writes idempotent.
    UNIQUE (subject_type, subject_id, relation, object_type, object_id)
  );
  -- UNIQUE covers subject lookups. Remove the redundant shorter index
  -- on databases persisted by earlier versions of the examples.
  DROP INDEX IF EXISTS polizy_tuple_subject_idx;
  CREATE INDEX IF NOT EXISTS polizy_tuple_object_idx
    ON polizy_tuple (object_type, object_id, relation);
  -- Wildcard group/field expansion can read an entire relation. The suffix
  -- also serves ordered pages without a separate sort.
  CREATE INDEX IF NOT EXISTS polizy_tuple_relation_idx
    ON polizy_tuple (relation, created_at, id);
`;

type Row = {
  id: string;
  subject_type: string;
  subject_id: string;
  relation: string;
  object_type: string;
  object_id: string;
  condition: Record<string, unknown> | null;
};

/** JSON has no Date type, so `validSince`/`validUntil` come back as ISO strings;
 *  turn them back into Dates so the engine's condition logic gets what it expects. */
export function reviveCondition(raw: unknown): Condition | undefined {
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

function toStoredTuple<S extends string, O extends string>(
  r: Row,
): StoredTuple<S, O> {
  const condition = reviveCondition(r.condition);
  return {
    id: r.id,
    subject: { type: r.subject_type as S, id: r.subject_id },
    relation: r.relation,
    object: { type: r.object_type as O, id: r.object_id },
    ...(condition ? { condition } : {}),
  };
}

const columns =
  "id, subject_type, subject_id, relation, object_type, object_id, condition";

export type Connection = PGlite | Transaction;

const keyOf = (t: InputTuple) =>
  JSON.stringify([
    t.subject.type,
    t.subject.id,
    t.relation,
    t.object.type,
    t.object.id,
  ]);

// A JSON parameter keeps the SQL shape constant. Bound the payload and the
// PostgreSQL working set too, even though there is only one bind variable.
const WRITE_BATCH = 1000;
async function upsert<S extends string, O extends string>(
  db: Connection,
  tuples: InputTuple<S, O>[],
): Promise<StoredTuple<S, O>[]> {
  const result: StoredTuple<S, O>[] = [];
  for (let start = 0; start < tuples.length; start += WRITE_BATCH) {
    const records = tuples.slice(start, start + WRITE_BATCH).map((t) => ({
      id: crypto.randomUUID(),
      subject_type: t.subject.type,
      subject_id: t.subject.id,
      relation: t.relation,
      object_type: t.object.type,
      object_id: t.object.id,
      condition: t.condition,
    }));
    const { rows } = await db.query<Row>(
      `INSERT INTO polizy_tuple (${columns})
       SELECT ${columns} FROM jsonb_to_recordset($1::jsonb) AS input(
         id text, subject_type text, subject_id text, relation text,
         object_type text, object_id text, condition jsonb)
       ON CONFLICT (subject_type, subject_id, relation, object_type, object_id)
       DO UPDATE SET condition = COALESCE(EXCLUDED.condition, polizy_tuple.condition)
       RETURNING ${columns}`,
      [JSON.stringify(records)],
    );
    for (const row of rows) result.push(toStoredTuple<S, O>(row));
  }
  return result;
}

type PGliteAdapter<S extends string, O extends string> = StorageAdapter<S, O> &
  Required<Pick<StorageAdapter<S, O>, "findTuplesBatch">>;

export function createPGliteAdapter<
  S extends string = string,
  O extends string = string,
>(
  db: Connection,
  // A per-operation observer lets an inspector display rows already read by
  // findTuples, findTuplesBatch or a full preload without another round trip.
  onRead?: (rows: StoredTuple<S, O>[]) => void,
): PGliteAdapter<S, O> {
  const adapter: PGliteAdapter<S, O> = {
    async write(tuples) {
      // A Postgres upsert cannot touch a row twice in one statement. The
      // first occurrence retrieves any existing condition. Only repeated
      // keys with explicit replacements need a second set-based write.
      const first = new Map<string, InputTuple<S, O>>();
      const changes = new Map<string, InputTuple<S, O>>();
      const keys = tuples.map((t) => {
        const key = keyOf(t);
        if (!first.has(key)) first.set(key, t);
        else if (t.condition !== undefined) changes.set(key, t);
        return key;
      });
      const write = async (conn: Connection) => {
        const initial = await upsert(conn, [...first.values()]);
        const current = new Map(initial.map((t) => [keyOf(t), t]));
        await upsert(conn, [...changes.values()]);
        // RETURNING order isn't guaranteed. Replay intermediate conditions
        // for duplicate input keys without mutating earlier results.
        return tuples.map((tuple, i) => {
          const key = keys[i] as string;
          const row = current.get(key);
          if (!row) throw new Error("Missing tuple in PGlite upsert result");
          if (!changes.has(key) || tuple.condition === undefined) return row;
          const updated = {
            ...row,
            condition: reviveCondition(tuple.condition),
          };
          current.set(key, updated);
          return updated;
        });
      };
      if ("transaction" in db && (first.size > WRITE_BATCH || changes.size))
        return db.transaction(write);
      return write(db);
    },

    /** Mirrors the in-memory contract exactly:
     *    (who? subject == who) AND (was? relation == was)
     *    AND (onWhat? object == onWhat OR (!who AND subject == onWhat))
     *  Empty filter deletes nothing (guards against wiping the table). */
    async delete(filter: {
      who?: Subject<S> | AnyObject<O>;
      was?: string;
      onWhat?: AnyObject<O>;
    }): Promise<number> {
      if (!filter.who && !filter.was && !filter.onWhat) return 0;
      const where: string[] = [];
      const params: unknown[] = [];
      const p = (v: unknown) => `$${params.push(v)}`;
      if (filter.who)
        where.push(
          `(subject_type = ${p(filter.who.type)} AND subject_id = ${p(filter.who.id)})`,
        );
      if (filter.was) where.push(`relation = ${p(filter.was)}`);
      if (filter.onWhat) {
        const ot = p(filter.onWhat.type);
        const oi = p(filter.onWhat.id);
        where.push(
          filter.who
            ? `(object_type = ${ot} AND object_id = ${oi})`
            : `((object_type = ${ot} AND object_id = ${oi}) OR (subject_type = ${ot} AND subject_id = ${oi}))`,
        );
      }
      const res = await db.query(
        `DELETE FROM polizy_tuple WHERE ${where.join(" AND ")}`,
        params,
      );
      return res.affectedRows ?? 0;
    },

    async findTuples(
      filter: Partial<InputTuple<S, O>>,
      options?: { limit?: number; offset?: number },
    ): Promise<StoredTuple<S, O>[]> {
      const where: string[] = [];
      const params: unknown[] = [];
      const p = (v: unknown) => `$${params.push(v)}`;
      if (filter.subject) {
        where.push(`subject_type = ${p(filter.subject.type)}`);
        where.push(`subject_id = ${p(filter.subject.id)}`);
      }
      if (filter.relation) where.push(`relation = ${p(filter.relation)}`);
      if (filter.object) {
        where.push(`object_type = ${p(filter.object.type)}`);
        where.push(`object_id = ${p(filter.object.id)}`);
      }
      if (filter.condition !== undefined)
        where.push(`condition = ${p(JSON.stringify(filter.condition))}::jsonb`);
      const clauses = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const limit =
        options?.limit !== undefined ? `LIMIT ${p(options.limit)}` : "";
      const offset =
        options?.offset !== undefined ? `OFFSET ${p(options.offset)}` : "";
      const { rows } = await db.query<Row>(
        `SELECT ${columns} FROM polizy_tuple ${clauses} ORDER BY created_at, id ${limit} ${offset}`,
        params,
      );
      const tuples = rows.map((r) => toStoredTuple<S, O>(r));
      onRead?.(tuples);
      return tuples;
    },

    async findTuplesBatch({ by, type, ids, relations }) {
      if (!ids.length || relations?.length === 0) return [];
      const side = by === "subject" ? "subject" : "object";
      const params: unknown[] = [type, ids];
      let filter = `${side}_type = $1 AND ${side}_id = ANY($2::text[])`;
      if (relations) {
        if (relations.length === 1) {
          params.push(relations[0]);
          filter += " AND relation = $3";
        } else {
          params.push(relations);
          filter += " AND relation = ANY($3::text[])";
        }
      }
      const { rows } = await db.query<Row>(
        `SELECT ${columns} FROM polizy_tuple WHERE ${filter} ORDER BY created_at, id`,
        params,
      );
      const tuples = rows.map((r) => toStoredTuple<S, O>(r));
      onRead?.(tuples);
      return tuples;
    },

    /** Reverse lookup: which subjects hold `relation` directly on this object. */
    async findSubjects(
      object: AnyObject<O>,
      relation: string,
      options?: { subjectType?: S },
    ): Promise<Subject<S>[]> {
      const params: unknown[] = [object.type, object.id, relation];
      let sql = `SELECT subject_type, subject_id FROM polizy_tuple
                 WHERE object_type = $1 AND object_id = $2 AND relation = $3`;
      if (options?.subjectType) {
        params.push(options.subjectType);
        sql += " AND subject_type = $4";
      }
      const { rows } = await db.query<Row>(sql, params);
      return rows.map((r) => ({ type: r.subject_type as S, id: r.subject_id }));
    },

    /** Forward lookup: which objects this subject holds `relation` on directly. */
    async findObjects(
      subject: Subject<S>,
      relation: string,
      options?: { objectType?: O },
    ): Promise<AnyObject<O>[]> {
      const params: unknown[] = [subject.type, subject.id, relation];
      let sql = `SELECT object_type, object_id FROM polizy_tuple
                 WHERE subject_type = $1 AND subject_id = $2 AND relation = $3`;
      if (options?.objectType) {
        params.push(options.objectType);
        sql += " AND object_type = $4";
      }
      const { rows } = await db.query<Row>(sql, params);
      return rows.map((r) => ({ type: r.object_type as O, id: r.object_id }));
    },
  };
  if ("transaction" in db) {
    adapter.withSnapshot = (fn) =>
      db.transaction(async (tx) => {
        await tx.exec(
          "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
        );
        return fn(createPGliteAdapter<S, O>(tx, onRead));
      });
  }
  return adapter;
}
