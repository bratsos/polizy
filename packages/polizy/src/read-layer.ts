import { deepEqual } from "fast-equals";
import type { ReadOnlyStorage, TupleBatch } from "./polizy.storage.ts";
import type {
  AnyObject,
  InputTuple,
  ObjectType,
  Relation,
  StoredTuple,
  Subject,
  SubjectType,
} from "./types.ts";

export type { ReadOnlyStorage };

/**
 * The read surface the engine resolves against. It mirrors the read half of
 * `StorageAdapter`, so the engine never cares whether it is talking to live
 * storage, a point-in-time snapshot, or the in-memory `ReadCache` below.
 */
export interface Reader<S extends SubjectType, O extends ObjectType> {
  identity(value: { type: string; id: string }): string;
  warm?(filters: Partial<InputTuple<S, O>>[]): Promise<void>;
  findTuples(filter: Partial<InputTuple<S, O>>): Promise<StoredTuple<S, O>[]>;
  findSubjects(
    object: AnyObject<O>,
    relation: Relation,
    options?: { subjectType?: S },
  ): Promise<Subject<S>[]>;
  findObjects(
    subject: Subject<S>,
    relation: Relation,
    options?: { objectType?: O },
  ): Promise<AnyObject<O>[]>;
}

// Length-prefix both components so arbitrary delimiters and variant suffixes
// cannot merge different principals or resources.
const objKey = (o: { type: string; id: string }) =>
  `${o.type.length}:${o.type}${o.id.length}:${o.id}`;

function matches<S extends SubjectType, O extends ObjectType>(
  t: StoredTuple<S, O>,
  f: Partial<InputTuple<S, O>>,
): boolean {
  // Full-value identity, exactly like the storage adapters' filters: a subject
  // or object carrying extra properties beyond {type,id} is NOT the same tuple
  // as a bare {type,id}. Comparing only type+id here would let a broadened
  // range read match tuples the adapter's point query would have rejected.
  if (f.subject && !deepEqual(t.subject, f.subject)) return false;
  if (f.relation && t.relation !== f.relation) return false;
  if (f.object && !deepEqual(t.object, f.object)) return false;
  return true;
}

/**
 * A fetched broad set plus secondary indexes over it, for O(matches) re-filtering.
 * `bySubject`/`byObject` are keyed by `objKey` (type:id) ONLY — never a full-value
 * serialization — so tuples that share a type:id but carry extra props still land
 * in the same bucket and are correctly accepted/rejected by `matches()`'s
 * `deepEqual`. These let a point query off a preloaded "*" set narrow to
 * O(deg(subject|object)) instead of scanning a whole relation bucket.
 */
type CachedSet<S extends SubjectType, O extends ObjectType> = {
  all: StoredTuple<S, O>[];
  byRelation?: Map<string, StoredTuple<S, O>[]>;
  bySubject?: Map<string, StoredTuple<S, O>[]>;
  byObject?: Map<string, StoredTuple<S, O>[]>;
};

export type GrantRelations = {
  names: readonly string[];
  lookup: ReadonlyMap<string, readonly string[]>;
};

type Pending<S extends string, O extends string> = {
  by: TupleBatch["by"];
  type: string;
  relations?: readonly string[];
  ranges: Map<string, PromiseWithResolvers<StoredTuple<S, O>[]>>;
};

export const isBare = (value: { type: string; id: string }) =>
  Object.keys(value).length === 2 &&
  Object.hasOwn(value, "type") &&
  Object.hasOwn(value, "id");

/**
 * One operation owns one range cache, including any in-flight promises. The
 * adapter always comes from this reader's snapshot (or live storage). Cache
 * tuples, never decisions, so callers can use different condition contexts.
 */
export class ReadCache<S extends SubjectType, O extends ObjectType>
  implements Reader<S, O>
{
  private readonly variants = new Map<string, { type: string; id: string }[]>();

  identity(value: { type: string; id: string }): string {
    const base = objKey(value);
    if (isBare(value)) return base;
    let bucket = this.variants.get(base);
    if (!bucket) {
      bucket = [];
      this.variants.set(base, bucket);
    }
    const i = bucket.findIndex((existing) => deepEqual(existing, value));
    return `${base}#${i === -1 ? bucket.push(value) - 1 : i}`;
  }

  private readonly sets = new Map<string, Promise<CachedSet<S, O>>>();
  private readonly pending = new Map<string, Pending<S, O>>();
  private readonly storage: ReadOnlyStorage<S, O>;
  private readonly contextual?: CachedSet<S, O>;
  readonly warm?: Reader<S, O>["warm"];
  private readonly grants?: GrantRelations;

  constructor(
    storage: ReadOnlyStorage<S, O>,
    contextual: StoredTuple<S, O>[] = [],
    grants?: GrantRelations,
  ) {
    this.storage = storage;
    if (storage.findTuplesBatch)
      this.warm = async (filters) => {
        await Promise.all(filters.map((f) => this.range(f)));
      };
    this.grants = grants;
    if (contextual.length) this.contextual = this.index(contextual);
  }

  // Limit simultaneous adapter calls even when a scope issues many independent
  // requests or the adapter only implements single-key reads.
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= 16)
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.active++;
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }

  // A single microtask gathers siblings from checkMany or a traversal frontier.
  // Partition rows once, preserving each ID's order, including empty buckets.
  private enqueue(
    by: TupleBatch["by"],
    value: { type: string; id: string },
    relations?: readonly string[],
  ) {
    const { type, id } = value;
    const key = JSON.stringify([
      by,
      type,
      relations && relations === this.grants?.names ? "grants" : relations,
    ]);
    let batch = this.pending.get(key);
    if (!batch) {
      const group: Pending<S, O> = { by, type, relations, ranges: new Map() };
      batch = group;
      this.pending.set(key, group);
      queueMicrotask(() => {
        if (this.pending.get(key) === group) this.pending.delete(key);
        void this.flush(group);
      });
    }
    const prior = batch.ranges.get(id);
    if (prior) return prior.promise;
    const range = Promise.withResolvers<StoredTuple<S, O>[]>();
    batch.ranges.set(id, range);
    if (batch.ranges.size === 256) this.pending.delete(key);
    return range.promise;
  }

  private async flush({ by, type, relations, ranges }: Pending<S, O>) {
    try {
      const batch = this.storage.findTuplesBatch;
      if (!batch) throw new Error("Missing findTuplesBatch on reader");
      const rows = await this.run(() =>
        batch.call(this.storage, {
          by,
          type,
          relations,
          ids: [...ranges.keys()],
        }),
      );
      const buckets = new Map<string, StoredTuple<S, O>[]>();
      for (const row of rows) {
        const id = row[by].id;
        const bucket = buckets.get(id);
        if (bucket) bucket.push(row);
        else buckets.set(id, [row]);
      }
      for (const [id, range] of ranges) range.resolve(buckets.get(id) ?? []);
    } catch (error) {
      for (const range of ranges.values()) range.reject(error);
    }
  }

  // A point check must never fetch a subject's entire grant history. Read
  // object grants together (excluding e.g. child links when "parent" grants
  // no actions), and constrain traversal edges by their relation. Adapters
  // without the optional batch method retain the broad object read.
  private range(f: Partial<InputTuple<S, O>>): Promise<CachedSet<S, O>> {
    const all = this.sets.get("*");
    if (all) return all;
    if (f.relation) {
      const relation = this.sets.get(`r:${f.relation}`);
      if (relation) return relation;
    }
    const subjectKey = f.subject ? `s:${this.identity(f.subject)}` : "";
    const subject = subjectKey && this.sets.get(subjectKey);
    if (subject) return subject;
    const value = f.object ?? f.subject;
    const by = f.object ? "object" : "subject";
    let key: string;
    let query: Partial<InputTuple<S, O>>;
    let relations: readonly string[] | undefined;
    if (f.object) {
      key = `o:${this.identity(f.object)}`;
      const existing = this.sets.get(key);
      if (existing) return existing;
      query = { object: f.object };
      if (f.relation && this.storage.findTuplesBatch && isBare(f.object)) {
        if (this.grants?.lookup.has(f.relation)) {
          key = `g:${key}`;
          relations = this.grants.names;
        } else {
          key = `or:${key}\u0000${f.relation}`;
          relations = [f.relation];
        }
      }
    } else if (f.subject) {
      key = f.relation ? `sr:${subjectKey}\u0000${f.relation}` : subjectKey;
      query = f.relation
        ? { subject: f.subject, relation: f.relation }
        : { subject: f.subject };
      if (f.relation) relations = [f.relation];
    } else {
      key = f.relation ? `r:${f.relation}` : "*";
      query = f.relation ? { relation: f.relation } : {};
    }
    let entry = this.sets.get(key);
    if (!entry) {
      const rows =
        value && this.storage.findTuplesBatch && isBare(value)
          ? this.enqueue(by, value, relations)
          : this.run(() => this.storage.findTuples(query));
      entry = rows.then((rows) => this.index(rows));
      this.sets.set(key, entry);
    }
    return entry;
  }

  /** Avoid copying and re-filtering the complete store just to prime it. */
  async preload(): Promise<void> {
    await this.range({});
  }

  async findTuples(
    filter: Partial<InputTuple<S, O>>,
  ): Promise<StoredTuple<S, O>[]> {
    const base = this.select(await this.range(filter), filter);
    if (!this.contextual) return base;
    const extra = this.select(this.contextual, filter);
    return extra.length ? base.concat(extra) : base;
  }

  // Pick the smallest available bucket. On a preload, a prolific subject or
  // public wildcard can be much larger than the requested object's entire ACL.
  private select(set: CachedSet<S, O>, filter: Partial<InputTuple<S, O>>) {
    let pool = set.all;
    if (set.bySubject && filter.subject)
      pool = set.bySubject.get(objKey(filter.subject)) ?? [];
    if (set.byObject && filter.object) {
      const bucket = set.byObject.get(objKey(filter.object)) ?? [];
      if (bucket.length < pool.length) pool = bucket;
    }
    if (set.byRelation && filter.relation) {
      const bucket = set.byRelation.get(filter.relation) ?? [];
      if (bucket.length < pool.length) pool = bucket;
    }
    return pool.length ? pool.filter((t) => matches(t, filter)) : [];
  }

  private index(all: StoredTuple<S, O>[]): CachedSet<S, O> {
    // Most ranges are empty or tiny. Avoid three Maps per key there.
    if (all.length <= 8) return { all };
    const byRelation = new Map<string, StoredTuple<S, O>[]>();
    const bySubject = new Map<string, StoredTuple<S, O>[]>();
    const byObject = new Map<string, StoredTuple<S, O>[]>();
    const push = (
      map: Map<string, StoredTuple<S, O>[]>,
      key: string,
      t: StoredTuple<S, O>,
    ) => {
      const bucket = map.get(key);
      if (bucket) bucket.push(t);
      else map.set(key, [t]);
    };
    for (const t of all) {
      push(byRelation, t.relation, t);
      push(bySubject, objKey(t.subject), t);
      push(byObject, objKey(t.object), t);
    }
    return { all, byRelation, bySubject, byObject };
  }

  async findSubjects(
    object: AnyObject<O>,
    relation: Relation,
    options?: { subjectType?: S },
  ): Promise<Subject<S>[]> {
    const tuples = await this.findTuples({
      object,
      relation: relation as InputTuple<S, O>["relation"],
    });
    const out = new Map<string, Subject<S>>();
    for (const t of tuples) {
      if (options?.subjectType && t.subject.type !== options.subjectType)
        continue;
      out.set(this.identity(t.subject), t.subject as Subject<S>);
    }
    return [...out.values()];
  }

  async findObjects(
    subject: Subject<S>,
    relation: Relation,
    options?: { objectType?: O },
  ): Promise<AnyObject<O>[]> {
    const tuples = await this.findTuples({
      subject: subject as InputTuple<S, O>["subject"],
      relation: relation as InputTuple<S, O>["relation"],
    });
    const out = new Map<string, AnyObject<O>>();
    for (const t of tuples) {
      if (options?.objectType && t.object.type !== options.objectType) continue;
      out.set(this.identity(t.object), t.object as AnyObject<O>);
    }
    return [...out.values()];
  }
}
