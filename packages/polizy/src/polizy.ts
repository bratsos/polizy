import { isConditionValid } from "./conditions.ts";
import {
  ConfigurationError,
  MaxDepthExceededError,
  NotAuthorizedError,
  SchemaError,
} from "./errors.ts";
import type { StorageAdapter } from "./polizy.storage.ts";
import {
  type GrantRelations,
  isBare,
  ReadCache,
  type Reader,
} from "./read-layer.ts";
import {
  fieldSeparator,
  groupRelations,
  hierarchyRelations,
  isFieldType,
  resolveRelation,
} from "./schema.ts";
import type {
  AccessibleObject,
  AnyObject,
  AuthSchema,
  Condition,
  ExplainNode,
  ExplainResult,
  InputTuple,
  ListAccessibleObjectsArgs,
  ListAccessibleObjectsResult,
  Logger,
  ObjectType,
  SchemaObjectTypes,
  SchemaSubjectTypes,
  StoredTuple,
  Subject,
  SubjectType,
  TupleSubject,
  TypedAction,
  TypedObject,
  TypedRelation,
  TypedSubject,
} from "./types.ts";
import { PUBLIC_ID } from "./types.ts";

// Keep one frontier of independent reads in flight at a time. Promise.all by
// itself would allocate a resolution stack for every item in a large listing.
// Apply results in input order. Distinct identities can have identical type
// and ID with different metadata, so stable sorting also needs stable discovery.
async function readInOrder<T, R>(
  items: readonly T[],
  read: (item: T) => Promise<R>,
  apply: (result: R, item: T) => void,
): Promise<void> {
  for (let i = 0; i < items.length; i += 256) {
    const window = items.slice(i, i + 256);
    const results = await Promise.all(window.map(read));
    results.forEach((result, j) => apply(result, window[j] as T));
  }
}

async function mapWindows<T, R>(
  items: readonly T[],
  visit: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = [];
  await readInOrder(items, visit, (value) => out.push(value));
  return out;
}

const SIBLING_WINDOW = 128;

const noopLogger: Logger = { warn: () => {}, error: () => {} };

const cacheKey = (
  reader: Pick<Reader<string, string>, "identity">,
  s: { type: string; id: string },
  r: string,
  o: { type: string; id: string },
): string => JSON.stringify([reader.identity(s), r, reader.identity(o)]);

// Preserve the public locale sort, breaking collation and delimiter ties
// deterministically so independent I/O completion cannot reorder pages.
function compareNodes(a: Subject, b: Subject): number {
  const order = `${a.type}:${a.id}`.localeCompare(`${b.type}:${b.id}`);
  if (order) return order;
  if (a.type !== b.type) return a.type < b.type ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

/** Internal per-`check` traversal state. */
type ResolveState<Sub extends SubjectType, Obj extends ObjectType> = {
  depth: number;
  /** Cycle guard: keys currently on the recursion stack. */
  visited: Set<string>;
  /** Memo of fully-resolved, cycle-independent results for this check. */
  resolved: Map<string, boolean>;
  /**
   * Optional cross-operation memo of STABLE NEGATIVE subproblems (proven to
   * have NO granting path), scoped to one context. Shared across the checks of
   * one operation so the same dead end isn't re-walked per check. ONLY stable
   * negatives are shared, and ONLY in `deny` mode: a negative proven by full
   * exploration is path-free at every depth, and in `deny` mode the engine
   * returns false (never throws) past the cap, so reusing it is exactly what a
   * standalone check computes. Positives are never shared (the depth cap is
   * applied before grants, so a grant past the cap denies); `throw` mode is
   * never shared (it would suppress a depth-exceeded throw).
   */
  sharedNeg?: Set<string>;
  /**
   * Within one listing and context, memoize STABLE POSITIVE subproblems
   * by their minimum observed granting-path length `L` (hops from
   * the subproblem's frame to the leaf grant). Shared across the checks of one
   * operation (deny mode only, like {@link sharedNeg}) so the upward tail every
   * candidate/object reuses (`member → team → folder → grant`) isn't re-walked.
   *
   * Soundness: a granting path of length `L` exists from this subproblem, so it
   * grants from a frame at depth `d` whenever `d + L <= defaultCheckDepth` (every
   * frame on the path is then `<= cap`). Shortest granting paths are acyclic, so
   * `L` is depth/stack-independent. Storing the MIN keeps the reuse maximally
   * applicable; `L` is always an achieved length, so it can never understate a
   * path and wrongly claim a fit. On a non-fit the engine falls through to the
   * real walk — never denies. Gated to deny mode so a depth-exceeded throw is
   * never suppressed. This is strictly more conservative than the within-check
   * `resolved` memo, which already returns cached positives with no budget gate.
   */
  sharedPos?: Map<string, number>;
  /** Per-operation read layer (broadened range reads + memoization). */
  reader: Reader<Sub, Obj>;
};

/**
 * Result of one resolution step.
 * `stable` is false when the result was influenced by a cycle cutoff or a depth
 * cutoff, meaning it is only valid in the current stack context and must NOT be
 * memoized globally. `grantDepth` (set only on positive results with a known
 * path) is the absolute depth of the leaf grant, so a caller computes the
 * granting-path length from its own frame as `grantDepth - state.depth`.
 */
type ResolveOutcome = {
  value: boolean;
  stable: boolean;
  grantDepth?: number;
};

/**
 * A request to check a single authorization query.
 */
export type CheckRequest<S extends AuthSchema<any, any, any, any, any>> = {
  /** The subject or object attempting to perform the action. */
  who: Subject<SchemaSubjectTypes<S>> | AnyObject<SchemaObjectTypes<S>>;
  /** The action to check authorization for. */
  canThey: TypedAction<S>;
  /** The resource being accessed. */
  onWhat: AnyObject<SchemaObjectTypes<S>>;
  /** Optional custom attributes for dynamic policy conditions. */
  context?: Record<string, unknown>;
};

/**
 * Options controlling how read and check operations behave.
 */
export type ReadOptions<S extends AuthSchema<any, any, any, any, any>> = {
  /**
   * Consistency mode for this query (mirrors OpenFGA's naming).
   *
   * - `"default"` reads live: consistent per broadened key via the read
   *   cache, but not guaranteed across keys, with no snapshot overhead.
   * - `"strong"` pins every read in the check to one point-in-time snapshot
   *   when the adapter and isolation level support snapshots. Configure
   *   RepeatableRead on a root PostgreSQL Prisma adapter. Without
   *   `withSnapshot`, reads follow the supplied client or transaction.
   */
  consistency?: "default" | "strong";
  /**
   * Ephemeral tuples evaluated as if they were stored — the embeddable way to
   * get read-your-writes (e.g. pass the grant you just made) without a token
   * protocol. Never persisted. Note that contextual tuples are raw InputTuples,
   * so any condition constraint must be specified under `condition:` (unlike
   * the `when:` property used in grant verbs).
   */
  contextualTuples?: InputTuple<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>[];
  /**
   * Fetch the whole tuple set up front, then resolve every check in memory.
   * Use only for a measured, bounded store where the operation needs most
   * tuples. A tenant filter on an individual check does not scope preload.
   * Prefer indexed range reads for large stores, including list operations.
   */
  preload?: boolean;
};

/**
 * The read operations exposed inside {@link AuthSystem.withReadScope}. Every
 * call shares ONE read pass, so each (subject | object | relation) is fetched
 * from storage at most once for the whole scope.
 *
 * Operation-specific options like consistency, preload, or contextualTuples must
 * not be passed to scope operations, as they share the single scope-wide reader.
 */
export interface ReadScope<S extends AuthSchema<any, any, any, any, any>> {
  check(request: CheckRequest<S>): Promise<boolean>;
  checkMany(requests: CheckRequest<S>[]): Promise<boolean[]>;
  explain(request: CheckRequest<S>): Promise<ExplainResult>;
  listAccessibleObjects(
    args: ListAccessibleObjectsArgs<S> & { limit?: number; offset?: number },
  ): Promise<ListAccessibleObjectsResult<S>>;
  listSubjects(args: {
    canThey: TypedAction<S>;
    onWhat: AnyObject<SchemaObjectTypes<S>>;
    ofType?: SchemaSubjectTypes<S>;
    context?: Record<string, unknown>;
    limit?: number;
    offset?: number;
  }): Promise<Subject<SchemaSubjectTypes<S>>[]>;
  someoneCan(args: {
    canThey: TypedAction<S>;
    onWhat: AnyObject<SchemaObjectTypes<S>>;
    ofType?: SchemaSubjectTypes<S>;
    context?: Record<string, unknown>;
  }): Promise<boolean>;
  countSubjects(args: {
    canThey: TypedAction<S>;
    onWhat: AnyObject<SchemaObjectTypes<S>>;
    ofType?: SchemaSubjectTypes<S>;
    context?: Record<string, unknown>;
  }): Promise<number>;
  countAccessibleObjects(args: ListAccessibleObjectsArgs<S>): Promise<number>;
}

export class AuthSystem<S extends AuthSchema<any, any, any, any, any>> {
  private readonly storage: StorageAdapter<
    SchemaSubjectTypes<S>,
    SchemaObjectTypes<S>
  >;
  private readonly schema: S;
  private readonly defaultCheckDepth: number;
  private readonly maxDepthBehavior: "throw" | "deny";
  private readonly logger: Logger;
  private readonly fieldSep: string;
  private readonly groupRels: string[];
  private readonly hierRels: string[];
  /** Default relation for `addMember`/`removeMember` when several group relations exist. */
  private readonly defaultGroupRelation?: string;
  /** Default relation for `setParent`/`removeParent` when several hierarchy relations exist. */
  private readonly defaultHierarchyRelation?: string;
  /** Group relations eligible for `as`-less inference (excludes scaffold-reserved ones). */
  private readonly inferableGroupRels: string[];
  /** Object types that are never real subjects (e.g. the role scaffold's `role` type). */
  private readonly nonSubjectTypes: ReadonlySet<string>;
  /** relation name -> actions it grants (inverse of `actionToRelations`). */
  private readonly grantRelations: GrantRelations;
  /** parentAction -> child actions it propagates to (inverse of `hierarchyPropagation`). */
  private readonly inverseHierarchyPropagation: ReadonlyMap<string, string[]>;
  /** True when no object type uses field-level ids (enables the list fast paths). */
  private readonly fieldFree: boolean;

  constructor(config: {
    /**
     * Storage adapter for checking and writing permissions. Accepts a schema-bound
     * adapter or a wide string-typed adapter, sparing consumers a TS variance artifact.
     */
    storage:
      | StorageAdapter<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>
      | StorageAdapter<SubjectType, ObjectType>;
    schema: S;
    defaultCheckDepth?: number;
    maxDepthBehavior?: "throw" | "deny";
    logger?: Logger;
    /** Overrides the schema's field separator (defaults to the schema's, then "#"). */
    fieldSeparator?: string;
    /**
     * Group relation for `addMember` and `removeMember` when `as` is omitted.
     * Without a default, the engine infers a single eligible relation and
     * throws on ambiguity. Inference excludes the role scaffold’s reserved
     * assignee relation.
     */
    defaultGroupRelation?: TypedRelation<S>;
    /** Like `defaultGroupRelation`, for `setParent`/`removeParent`. */
    defaultHierarchyRelation?: TypedRelation<S>;
    /**
     * Object types that must never surface as subjects in `listSubjects` (unless
     * explicitly requested via `ofType`). The role scaffold's `role` type is
     * added automatically. Roles are an indirection node, not an actor.
     */
    nonSubjectTypes?: ReadonlyArray<SchemaObjectTypes<S>>;
  }) {
    if (!config.storage)
      throw new ConfigurationError("Storage adapter is required.");
    if (!config.schema)
      throw new ConfigurationError("Authorization schema is required.");

    // Cast wide storage to narrow schema-bound adapter for internal engine use
    this.storage = config.storage as StorageAdapter<
      SchemaSubjectTypes<S>,
      SchemaObjectTypes<S>
    >;
    // Index only declared names, even for actions like "constructor".
    this.schema = {
      ...config.schema,
      actionToRelations: Object.assign(
        Object.create(null),
        config.schema.actionToRelations,
      ),
      hierarchyPropagation: Object.assign(
        Object.create(null),
        config.schema.hierarchyPropagation,
      ),
    };
    this.defaultCheckDepth = config.defaultCheckDepth ?? 20;
    this.maxDepthBehavior = config.maxDepthBehavior ?? "throw";
    this.logger = config.logger ?? noopLogger;
    this.fieldSep = config.fieldSeparator ?? fieldSeparator(this.schema);
    this.groupRels = groupRelations(this.schema);
    this.hierRels = hierarchyRelations(this.schema);

    this.defaultGroupRelation = config.defaultGroupRelation as
      | string
      | undefined;
    if (
      this.defaultGroupRelation !== undefined &&
      !this.groupRels.includes(this.defaultGroupRelation)
    ) {
      throw new SchemaError(
        `defaultGroupRelation '${this.defaultGroupRelation}' is not a 'group' relation. Available: ${this.groupRels.join(", ")}.`,
      );
    }
    this.defaultHierarchyRelation = config.defaultHierarchyRelation as
      | string
      | undefined;
    if (
      this.defaultHierarchyRelation !== undefined &&
      !this.hierRels.includes(this.defaultHierarchyRelation)
    ) {
      throw new SchemaError(
        `defaultHierarchyRelation '${this.defaultHierarchyRelation}' is not a 'hierarchy' relation. Available: ${this.hierRels.join(", ")}.`,
      );
    }

    // The role scaffold reserves a dedicated `assignee` group relation for
    // user->role membership. Excluding it from inference keeps existing
    // `addMember` calls (which relied on a single group relation) working after
    // a schema opts into the scaffold — the registry always passes `as`.
    const scaffold = this.schema.roleScaffold;
    const reservedGroup = scaffold?.assigneeRelation;
    this.inferableGroupRels = reservedGroup
      ? this.groupRels.filter((r) => r !== reservedGroup)
      : this.groupRels;

    const nonSubject = new Set<string>(config.nonSubjectTypes ?? []);
    if (scaffold?.roleType) nonSubject.add(scaffold.roleType);
    this.nonSubjectTypes = nonSubject;

    // Precompute schema-derived inverse maps used by the single-pass
    // listAccessibleObjects derivation (deny mode): relation -> granting actions,
    // and parentAction -> child actions (the inverse of hierarchyPropagation).
    const relToActions = new Map<string, string[]>();
    for (const [action, rels] of Object.entries(
      this.schema.actionToRelations as Record<string, readonly string[]>,
    )) {
      for (const r of rels) {
        const list = relToActions.get(r);
        if (list) list.push(action);
        else relToActions.set(r, [action]);
      }
    }
    this.grantRelations = {
      names: [...relToActions.keys()],
      lookup: relToActions,
    };

    const inverseProp = new Map<string, string[]>();
    const prop = (this.schema.hierarchyPropagation ?? {}) as Record<
      string,
      readonly string[]
    >;
    for (const [childAction, parentActions] of Object.entries(prop)) {
      // The forward resolver stops at an action with no granting relations.
      if (!this.schema.actionToRelations[childAction]?.length) continue;
      for (const pa of parentActions) {
        const list = inverseProp.get(pa);
        if (list) list.push(childAction);
        else inverseProp.set(pa, [childAction]);
      }
    }
    this.inverseHierarchyPropagation = inverseProp;

    this.fieldFree =
      !this.schema.fieldLevelObjects ||
      (this.schema.fieldLevelObjects as readonly string[]).length === 0;
  }

  /** Resolve the group relation for a member write, honoring `as`/default/inference. */
  private resolveGroupRelation(as?: string): string {
    if (as !== undefined) {
      if (!this.groupRels.includes(as)) {
        throw new SchemaError(
          `Relation '${as}' is not a 'group' relation. Available: ${this.groupRels.join(", ")}.`,
        );
      }
      return as;
    }
    if (this.defaultGroupRelation !== undefined)
      return this.defaultGroupRelation;
    return resolveRelation(
      this.inferableGroupRels,
      undefined,
      "group",
      (m) => new SchemaError(m),
    );
  }

  /** Resolve the hierarchy relation for a parent write, honoring `as`/default/inference. */
  private resolveHierarchyRelation(as?: string): string {
    return resolveRelation(
      this.hierRels,
      as ?? this.defaultHierarchyRelation,
      "hierarchy",
      (m) => new SchemaError(m),
    );
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  async check(request: CheckRequest<S> & ReadOptions<S>): Promise<boolean> {
    return this.withReader((reader) => this.resolveCheck(request, reader), {
      contextual: this.toContextual(request.contextualTuples),
      consistency: request.consistency,
      preload: request.preload,
    });
  }

  /**
   * Run several read operations against ONE shared read pass. Inside `fn`,
   * `scope.check`/`checkMany`/`explain`/`listAccessibleObjects`/`listSubjects`
   * all share a single reader, so each subject/object/relation is fetched from
   * storage at most once for the whole scope — not once per operation. Ideal for
   * a page that asks many authorization questions (a list endpoint, a dashboard).
   *
   * `{ preload: true }` fetches the entire tuple set up front in ONE read, so
   * every check then resolves in memory — use it when the working set is small
   * or storage round-trips are expensive (e.g. an in-browser database). Omit it
   * for large stores, where the per-key range reads scale better.
   */
  async withReadScope<T>(
    fn: (scope: ReadScope<S>) => Promise<T>,
    options?: ReadOptions<S>,
  ): Promise<T> {
    return this.withReader(
      async (reader) => {
        const scope: ReadScope<S> = {
          check: (request) => this.resolveCheck(request, reader),
          checkMany: (requests) => this.checkManyWith(requests, reader),
          explain: (request) => this.explainWith(request, reader),
          listAccessibleObjects: (args) =>
            this.listAccessibleObjectsWith(args, reader),
          listSubjects: (args) => this.listSubjectsWith(args, reader),
          someoneCan: (args) => this.someoneCanWith(args, reader),
          countSubjects: (args) => this.countSubjectsWith(args, reader),
          countAccessibleObjects: (args) =>
            this.countAccessibleObjectsWith(args, reader),
        };
        return fn(scope);
      },
      {
        contextual: this.toContextual(options?.contextualTuples),
        consistency: options?.consistency,
        preload: options?.preload,
      },
    );
  }

  /** Resolve one check against a given (per-operation) reader. */
  private async resolveCheck(
    request: CheckRequest<S>,
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
    sharedNeg?: Set<string>,
    sharedPos?: Map<string, number>,
  ): Promise<boolean> {
    const state: ResolveState<SchemaSubjectTypes<S>, SchemaObjectTypes<S>> = {
      depth: 0,
      visited: new Set(),
      resolved: new Map(),
      sharedNeg,
      sharedPos,
      reader,
    };
    const outcome = await this.resolveAccess(
      request.who,
      request.canThey,
      request.onWhat,
      request.context,
      state,
    );
    return outcome.value;
  }

  /**
   * Run a read operation against a per-operation {@link Reader}. The reader
   * shares ranges across lookups. Strong mode requests one snapshot
   * when the adapter supports it.
   */
  private async withReader<T>(
    fn: (
      reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
    ) => Promise<T>,
    options: {
      contextual?: StoredTuple<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>[];
      consistency?: "default" | "strong";
      /** Fetch the entire tuple set up front so all reads resolve in memory. */
      preload?: boolean;
    } = {},
  ): Promise<T> {
    const {
      contextual = [],
      consistency = "default",
      preload = false,
    } = options;
    const storage = this.storage;
    const run = async (
      reader: ReadCache<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
    ) => {
      // Materialize the whole set once; subsequent point reads resolve in
      // memory off the cache's subject/object indexes (see ReadCache).
      if (preload) await reader.preload();
      return fn(reader);
    };
    // "strong" pins every read in the operation to one point-in-time snapshot
    // (when the adapter supports it) — full consistency at the cost of a
    // read transaction. "default" reads live: still consistent per broadened
    // key thanks to the ReadCache, just not across keys, and with no snapshot
    // overhead on the hot path.
    if (consistency === "strong" && storage.withSnapshot) {
      return storage.withSnapshot((snap) =>
        run(new ReadCache(snap, contextual, this.grantRelations)),
      );
    }
    return run(new ReadCache(storage, contextual, this.grantRelations));
  }

  /** Stamp request-scoped tuples with a synthetic id so they read like stored ones. */
  private toContextual(
    tuples?: InputTuple<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>[],
  ): StoredTuple<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>[] {
    if (!tuples || tuples.length === 0) return [];
    return tuples.map((t, i) => ({ ...t, id: `ctx:${i}` }));
  }

  /** Like {@link check}, but throws {@link NotAuthorizedError} when denied. */
  async checkOrThrow(request: CheckRequest<S> & ReadOptions<S>): Promise<void> {
    const allowed = await this.check(request);
    if (!allowed) {
      throw new NotAuthorizedError(
        request.who,
        request.canThey as string,
        request.onWhat,
      );
    }
  }

  /**
   * Resolve an ordered batch with one reader. Concurrent lookups for
   * different IDs share range reads when the adapter offers findTuplesBatch.
   * Each request keeps its own context and traversal budget. Contextual
   * tuples, consistency and preload apply to the whole batch.
   */
  async checkMany(
    requests: CheckRequest<S>[],
    options?: ReadOptions<S>,
  ): Promise<boolean[]> {
    if (!requests.length) return [];
    // One shared reader (and snapshot) across the batch: overlapping reads —
    // a subject's grants, a folder's hierarchy — are fetched once for all.
    return this.withReader((reader) => this.checkManyWith(requests, reader), {
      contextual: this.toContextual(options?.contextualTuples),
      consistency: options?.consistency,
      preload: options?.preload,
    });
  }

  /** `checkMany` against a given reader (so a read scope can share one). */
  private checkManyWith(
    requests: CheckRequest<S>[],
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
  ): Promise<boolean[]> {
    // Each request keeps its own decision memo (a check is depth-sensitive), but
    // they may share proven dead ends (stable negatives) in deny mode.
    // A JSON fingerprint is lossy (e.g. NaN and null) and serializing a
    // large context per row is expensive. Scope decisions by reference.
    const negatives = new Map<CheckRequest<S>["context"], Set<string>>();
    return mapWindows(requests, (r) => {
      let memo = negatives.get(r.context);
      if (!memo && this.maxDepthBehavior === "deny") {
        memo = new Set();
        negatives.set(r.context, memo);
      }
      return this.resolveCheck(r, reader, memo);
    });
  }

  /**
   * A cross-operation stable-negative memo, or undefined when sharing is unsafe.
   * Only enabled in `deny` mode — see {@link ResolveState.sharedNeg}.
   */
  private negMemo(): Set<string> | undefined {
    return this.maxDepthBehavior === "deny" ? new Set<string>() : undefined;
  }

  /**
   * A cross-operation stable-positive memo (path lengths), or undefined when
   * sharing is unsafe. Only enabled in `deny` mode — see
   * {@link ResolveState.sharedPos}. Used by the list operations, whose many
   * confirms share the same upward subpaths.
   */
  private posMemo(): Map<string, number> | undefined {
    return this.maxDepthBehavior === "deny"
      ? new Map<string, number>()
      : undefined;
  }

  /**
   * Explain why a check is allowed or denied, returning the granting path.
   * Unlike check, explain never raises MaxDepthExceededError on depth; past the
   * depth cap it fails soft and returns `{ allowed: false, via: null }` even under
   * maxDepthBehavior "throw".
   */
  async explain(
    request: CheckRequest<S>,
    options?: ReadOptions<S>,
  ): Promise<ExplainResult> {
    return this.withReader((reader) => this.explainWith(request, reader), {
      contextual: this.toContextual(options?.contextualTuples),
      consistency: options?.consistency,
      preload: options?.preload,
    });
  }

  /** `explain` against a given reader (so a read scope can share one). */
  private async explainWith(
    request: CheckRequest<S>,
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
  ): Promise<ExplainResult> {
    const result = await this.explainAccess(
      request.who,
      request.canThey,
      request.onWhat,
      request.context,
      0,
      new Set(),
      new Set(),
      reader,
    );
    return { allowed: result.via !== null, via: result.via };
  }

  /**
   * Reverse expansion: list the subjects that can perform `canThey` on `onWhat`.
   * Expands valid holders and memberships by depth. Field-level schemas
   * additionally confirm candidates with forward checks. Pagination follows
   * authorization and sorting.
   */
  async listSubjects(
    args: {
      canThey: TypedAction<S>;
      onWhat: AnyObject<SchemaObjectTypes<S>>;
      ofType?: SchemaSubjectTypes<S>;
      context?: Record<string, unknown>;
      limit?: number;
      offset?: number;
    } & ReadOptions<S>,
  ): Promise<Subject<SchemaSubjectTypes<S>>[]> {
    return this.withReader((reader) => this.listSubjectsWith(args, reader), {
      contextual: this.toContextual(args.contextualTuples),
      consistency: args.consistency,
      preload: args.preload,
    });
  }

  /**
   * Existence query: does ANY subject (optionally of `ofType`) hold `canThey` on
   * `onWhat`? Short-circuits the reverse expansion at the first qualifying
   * subject rather than enumerating the whole set (field-level schemas fall back
   * to the gather-then-confirm path).
   */
  async someoneCan(
    args: {
      canThey: TypedAction<S>;
      onWhat: AnyObject<SchemaObjectTypes<S>>;
      ofType?: SchemaSubjectTypes<S>;
      context?: Record<string, unknown>;
    } & ReadOptions<S>,
  ): Promise<boolean> {
    return this.withReader((reader) => this.someoneCanWith(args, reader), {
      contextual: this.toContextual(args.contextualTuples),
      consistency: args.consistency,
      preload: args.preload,
    });
  }

  private async someoneCanWith(
    args: {
      canThey: TypedAction<S>;
      onWhat: AnyObject<SchemaObjectTypes<S>>;
      ofType?: SchemaSubjectTypes<S>;
      context?: Record<string, unknown>;
    },
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
  ): Promise<boolean> {
    if (this.fieldFree) {
      const hit = await this.reverseExpandSubjects(args, reader, {
        earlyExit: true,
      });
      return hit.length > 0;
    }
    return (await this.listSubjectsViaForwardConfirm(args, reader)).length > 0;
  }

  /**
   * Count the subjects that can perform `canThey` on `onWhat`. A wildcard grant
   * (`everyone(type)`) counts as ONE entry (the `{type, "*"}` subject) — it is
   * not expanded to a per-user count. Computes the full set today (so it is
   * `O(reachable)`, not yet sub-linear); a future materialized index can
   * accelerate it without an API change.
   */
  async countSubjects(
    args: {
      canThey: TypedAction<S>;
      onWhat: AnyObject<SchemaObjectTypes<S>>;
      ofType?: SchemaSubjectTypes<S>;
      context?: Record<string, unknown>;
    } & ReadOptions<S>,
  ): Promise<number> {
    return this.withReader((reader) => this.countSubjectsWith(args, reader), {
      contextual: this.toContextual(args.contextualTuples),
      consistency: args.consistency,
      preload: args.preload,
    });
  }

  private async countSubjectsWith(
    args: {
      canThey: TypedAction<S>;
      onWhat: AnyObject<SchemaObjectTypes<S>>;
      ofType?: SchemaSubjectTypes<S>;
      context?: Record<string, unknown>;
    } & { limit?: number; offset?: number },
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
  ): Promise<number> {
    // counts are over the unpaginated set, so pagination keys are stripped defensively.
    const { limit: _limit, offset: _offset, ...rest } = args;
    const subjects = this.fieldFree
      ? await this.reverseExpandSubjects(rest, reader)
      : await this.listSubjectsViaForwardConfirm(rest, reader);
    return subjects.length;
  }

  /**
   * Count the objects of `ofType` that `who` can access (optionally filtered to a
   * single `canThey`). Computes the full set today (`O(reachable)`); a future
   * materialized index can accelerate it without an API change.
   */
  async countAccessibleObjects(
    args: ListAccessibleObjectsArgs<S> & ReadOptions<S>,
  ): Promise<number> {
    return this.withReader(
      (reader) => this.countAccessibleObjectsWith(args, reader),
      {
        contextual: this.toContextual(args.contextualTuples),
        consistency: args.consistency,
        preload: args.preload,
      },
    );
  }

  private async countAccessibleObjectsWith(
    args: ListAccessibleObjectsArgs<S> & { limit?: number; offset?: number },
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
  ): Promise<number> {
    // counts are over the unpaginated set, so pagination keys are stripped defensively.
    const { limit: _limit, offset: _offset, ...rest } = args;
    return (await this.resolveAccessibleObjects(rest, reader)).length;
  }

  /**
   * `listSubjects` against a given reader. Field-free schemas use the
   * output-linear {@link reverseExpandSubjects} in BOTH depth modes (no
   * per-candidate forward check); in `throw` mode it raises
   * `MaxDepthExceededError` when the query's relevant subgraph exceeds the cap.
   * Field-level schemas fall back to the gather-then-confirm path.
   */
  private async listSubjectsWith(
    args: {
      canThey: TypedAction<S>;
      onWhat: AnyObject<SchemaObjectTypes<S>>;
      ofType?: SchemaSubjectTypes<S>;
      context?: Record<string, unknown>;
      limit?: number;
      offset?: number;
    },
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
  ): Promise<Subject<SchemaSubjectTypes<S>>[]> {
    // Reverse expansion handles both modes (it throws on depth-cap truncation in
    // `throw` mode). Field-level schemas use the verify path, which handles
    // base/field expansion.
    let result: Subject<SchemaSubjectTypes<S>>[];
    if (this.fieldFree) {
      result = await this.reverseExpandSubjects(args, reader);
    } else {
      result = await this.listSubjectsViaForwardConfirm(args, reader);
    }
    const offset = args.offset ?? 0;
    const limit = args.limit ?? Number.POSITIVE_INFINITY;
    result.sort(compareNodes);
    return result.slice(offset, offset + limit);
  }

  /**
   * Reverse expansion (both depth modes). Compute the authorized subject set directly,
   * with no per-candidate forward check:
   *  1. walk the hierarchy UP from `onWhat`, building `(object, action)` frames
   *     with their hierarchy depth `h` (mirroring `resolveAccess` step 3:
   *     `hierarchyPropagation` remap, all hierarchy relations, field bases via
   *     `targetIdentifiers`);
   *  2. on each frame, the direct/wildcard holders of the action's relations are
   *     authorized "roots" at depth `h`;
   *  3. BFS *backward* over membership edges (a member of an authorized principal
   *     is authorized at +1) in non-decreasing combined depth, so every subject
   *     gets its SHORTEST depth and is kept iff that depth `<= defaultCheckDepth`
   *     — the same single hier+group budget the forward check enforces.
   *
   * Every read is condition-gated against `context`, and membership is read via
   * `findTuples({object, relation})` (not `findSubjects`, which drops
   * conditions). Wildcard holders/members surface verbatim as `{type, "*"}`.
   */
  private async reverseExpandSubjects(
    args: {
      canThey: TypedAction<S>;
      onWhat: AnyObject<SchemaObjectTypes<S>>;
      ofType?: SchemaSubjectTypes<S>;
      context?: Record<string, unknown>;
    },
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
    opts?: { earlyExit?: boolean },
  ): Promise<Subject<SchemaSubjectTypes<S>>[]> {
    const { canThey, onWhat, ofType, context } = args;
    const cap = this.defaultCheckDepth;
    const earlyExit = opts?.earlyExit ?? false;
    const qualifies = (c: { type: string; id: string }) =>
      ofType ? c.type === ofType : !this.nonSubjectTypes.has(c.type);
    // A direct qualifying holder settles existence before the ancestor
    // walk. On a miss the same range is available to the expansion below.
    if (earlyExit) {
      for (const relation of this.schema.actionToRelations[canThey] ?? []) {
        const holders = await reader.findTuples({ object: onWhat, relation });
        const hit = holders.find(
          (t) => qualifies(t.subject) && isConditionValid(t.condition, context),
        );
        if (hit) return [hit.subject as TypedSubject<S>];
      }
    }
    // Set when an edge would extend the relevant subgraph past the cap — i.e.
    // the result may be incomplete. In `throw` mode this raises at the end.
    let truncated = false;
    type Node = { type: string; id: string };

    // --- Phases 1+2: hierarchy frames → direct/wildcard holder roots (min h). ---
    const roots = new Map<string, { subject: Node; depth: number }>();
    const addRoot = (s: Node, depth: number) => {
      const k = reader.identity(s);
      const prev = roots.get(k);
      if (!prev || depth < prev.depth) roots.set(k, { subject: s, depth });
    };
    const ancestors = await this.ancestorFrames(
      onWhat,
      canThey,
      context,
      reader,
    );
    truncated = ancestors.truncated;
    await readInOrder(
      ancestors.frames,
      ({ obj, act }) =>
        this.readEdges(
          reader,
          { object: obj as TypedObject<S> },
          this.schema.actionToRelations[act] ?? [],
        ),
      (holders, { h }) => {
        for (const t of holders) {
          if (isConditionValid(t.condition, context)) addRoot(t.subject, h);
        }
      },
    );

    // --- Phase 3: reverse-membership BFS by combined depth (bucket queue). ---
    const authorized = new Map<string, Node>();
    const depthOf = new Map<string, number>();
    const buckets: Node[][] = Array.from({ length: cap + 1 }, () => []);
    const consider = (s: Node, depth: number) => {
      if (depth > cap) {
        truncated = true;
        return;
      }
      const k = reader.identity(s);
      const prev = depthOf.get(k);
      if (prev === undefined || depth < prev) {
        depthOf.set(k, depth);
        buckets[depth]?.push(s);
      }
    };
    for (const { subject, depth } of roots.values()) consider(subject, depth);

    for (let d = 0; d <= cap; d++) {
      const expand: Node[] = [];
      for (const principal of buckets[d] ?? []) {
        const k = reader.identity(principal);
        if (depthOf.get(k) !== d || authorized.has(k)) continue;
        authorized.set(k, principal);
        if (earlyExit && qualifies(principal)) {
          return [principal] as Subject<SchemaSubjectTypes<S>>[];
        }
        if (d < cap || this.maxDepthBehavior === "throw")
          expand.push(principal);
      }
      if (this.groupRels.length && expand.length) {
        await readInOrder(
          expand,
          (principal) => this.readMembers(principal, reader),
          (members) => {
            for (const t of members) {
              if (isConditionValid(t.condition, context))
                consider(t.subject, d + 1);
            }
          },
        );
      }
    }

    // In `throw` mode, a relevant subgraph deeper than the cap means the result
    // could be incomplete — surface it like a `check` would (mirrors the
    // forward path, which throws when a candidate's resolution exceeds the cap).
    if (this.maxDepthBehavior === "throw" && truncated) {
      throw new MaxDepthExceededError(
        `listSubjects exceeded maximum depth (${cap}): the authorization graph for this query is deeper than the cap.`,
        { type: ofType ?? onWhat.type, id: "*" },
        canThey as string,
        onWhat,
        cap + 1,
      );
    }

    // --- Phase 4: filter (sorting is only needed for list results). ---
    const out = [...authorized.values()].filter(qualifies) as Subject<
      SchemaSubjectTypes<S>
    >[];
    return out;
  }

  /** `listSubjects` via gather-then-forward-confirm (field-level fallback). */
  private async listSubjectsViaForwardConfirm(
    args: {
      canThey: TypedAction<S>;
      onWhat: AnyObject<SchemaObjectTypes<S>>;
      ofType?: SchemaSubjectTypes<S>;
      context?: Record<string, unknown>;
    },
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
  ): Promise<Subject<SchemaSubjectTypes<S>>[]> {
    const { canThey, onWhat, ofType, context } = args;
    const candidates = new Map<string, Subject<SchemaSubjectTypes<S>>>();
    const addCandidate = (s: { type: string; id: string }) => {
      candidates.set(reader.identity(s), s as Subject<SchemaSubjectTypes<S>>);
    };

    // Objects whose grantees could reach onWhat: onWhat, its base, its ancestors.
    const { frames, truncated } = await this.ancestorFrames(
      onWhat,
      canThey,
      context,
      reader,
    );
    if (truncated && this.maxDepthBehavior === "throw") {
      throw new MaxDepthExceededError(
        `listSubjects exceeded maximum depth (${this.defaultCheckDepth}): the hierarchy is deeper than the cap.`,
        { type: ofType ?? onWhat.type, id: "*" },
        canThey as string,
        onWhat,
        this.defaultCheckDepth + 1,
      );
    }
    const objectsToInspect = new Map<string, { type: string; id: string }>();
    for (const { obj } of frames) {
      for (const target of this.targetIdentifiers(obj))
        objectsToInspect.set(reader.identity(target), target);
    }

    await readInOrder(
      [...objectsToInspect.values()],
      (obj) => reader.findTuples({ object: obj as TypedObject<S> }),
      (holders) => {
        for (const tuple of holders) addCandidate(tuple.subject);
      },
    );

    // Expand all roots together. BFS gives each member the shortest path,
    // including when a diamond shares a long suffix. The forward checks below
    // still own condition evaluation, field semantics and depth errors.
    if (this.groupRels.length) {
      let frontier = [...candidates.values()];
      for (let d = 0; d <= this.defaultCheckDepth && frontier.length; d++) {
        const next: typeof frontier = [];
        await readInOrder(
          frontier,
          (principal) => this.readMembers(principal, reader),
          (members) => {
            for (const t of members) {
              if (candidates.has(reader.identity(t.subject))) continue;
              addCandidate(t.subject);
              next.push(t.subject as Subject<SchemaSubjectTypes<S>>);
            }
          },
        );
        frontier = next;
      }
    }

    // Confirm candidates concurrently (reads are shared via `reader`; each check
    // keeps its own decision memo, dead ends shared in deny mode). When no
    // `ofType` filter is given, drop non-subject types (e.g. role-scaffold
    // `role` objects) so an indirection node never leaks as an actor; an
    // explicit `ofType` is always honored verbatim.
    const toCheck = [...candidates.values()].filter((c) =>
      ofType ? c.type === ofType : !this.nonSubjectTypes.has(c.type),
    );
    const sharedNeg = this.negMemo();
    // Candidates share the upward confirm tail (member → team → folder → grant);
    // a shared positive memo collapses it instead of re-walking it per candidate.
    const sharedPos = this.posMemo();
    const decisions = await mapWindows(toCheck, (candidate) =>
      this.resolveCheck(
        { who: candidate, canThey, onWhat, context },
        reader,
        sharedNeg,
        sharedPos,
      ),
    );
    return toCheck.filter((_, i) => decisions[i]);
  }

  /**
   * List raw stored relationships in adapter order. Multiple distinct relations
   * match any of them, then paginate in memory. A bare endpoint and relation
   * set can use one batch lookup. Single relations pass pagination to storage.
   */
  async listTuples(
    filter: Partial<
      Omit<
        InputTuple<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
        "relation"
      > & {
        relation: TypedRelation<S> | readonly TypedRelation<S>[];
      }
    >,
    options?: { limit?: number; offset?: number },
  ): Promise<StoredTuple<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>[]> {
    type Filter = Partial<
      InputTuple<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>
    >;
    if (options?.limit === 0) return [];
    if (!Array.isArray(filter.relation))
      return this.storage.findTuples(filter as Filter, options);
    const { relation, ...single } = filter;
    if (!relation.length) return [];
    const endpoint = single.subject ?? single.object;
    const relations = new Set<string>(relation);
    // Keep single-relation filters in storage on every adapter.
    if (relations.size === 1)
      return this.storage.findTuples(
        { ...single, relation: relation[0] },
        options,
      );
    const rows =
      endpoint &&
      isBare(endpoint) &&
      !(single.subject && single.object) &&
      single.condition === undefined &&
      this.storage.findTuplesBatch
        ? await this.storage.findTuplesBatch({
            by: single.subject ? "subject" : "object",
            type: endpoint.type,
            ids: [endpoint.id],
            relations: [...relations],
          })
        : (await this.storage.findTuples(single)).filter((t) =>
            relations.has(t.relation),
          );
    const offset = options?.offset ?? 0;
    return options
      ? rows.slice(offset, offset + (options.limit ?? Number.POSITIVE_INFINITY))
      : rows;
  }

  async listAccessibleObjects(
    args: ListAccessibleObjectsArgs<S> & {
      limit?: number;
      offset?: number;
    } & ReadOptions<S>,
  ): Promise<ListAccessibleObjectsResult<S>> {
    return this.withReader(
      (reader) => this.listAccessibleObjectsWith(args, reader),
      {
        contextual: this.toContextual(args.contextualTuples),
        consistency: args.consistency,
        preload: args.preload,
      },
    );
  }

  /**
   * `listAccessibleObjects` against a given reader. Field-free schemas use the
   * single-pass forward derivation {@link deriveAccessibleObjects} in BOTH depth
   * modes (no per-(object × action) check); in `throw` mode it raises
   * `MaxDepthExceededError` when the reachable subgraph exceeds the cap.
   * Field-level schemas fall back to gather-then-verify, which handles
   * base/field expansion.
   */
  private async listAccessibleObjectsWith(
    args: ListAccessibleObjectsArgs<S> & { limit?: number; offset?: number },
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
  ): Promise<ListAccessibleObjectsResult<S>> {
    const result = await this.resolveAccessibleObjects(args, reader);
    result.sort((a, b) => compareNodes(a.object, b.object));
    const offset = args.offset ?? 0;
    const accessible = result.slice(
      offset,
      offset + (args.limit ?? Number.POSITIVE_INFINITY),
    );
    // Parent links are display metadata. Preserve relation order and the
    // first valid stored link, but hydrate only objects returned to the caller.
    if (this.hierRels.length) {
      await mapWindows(accessible, async (entry) => {
        for (const relation of this.hierRels) {
          const links = await reader.findTuples({
            subject: entry.object,
            relation,
          });
          const valid = links.find((t) =>
            isConditionValid(t.condition, args.context),
          );
          if (valid) {
            entry.parent = valid.object;
            break;
          }
        }
      });
    }
    return { accessible };
  }

  private resolveAccessibleObjects(
    args: ListAccessibleObjectsArgs<S>,
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
  ): Promise<AccessibleObject<S>[]> {
    return this.fieldFree
      ? this.deriveAccessibleObjects(args, reader)
      : this.listAccessibleObjectsViaVerify(args, reader);
  }

  /**
   * Visit each principal at its shortest membership distance, sharing the
   * subject read between membership discovery and grant enumeration. Every
   * reached type activates its wildcard once, even for nested groups.
   */
  private async visitGrants(
    args: ListAccessibleObjectsArgs<S>,
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
    visit: (
      tuple: StoredTuple<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
      depth: number,
    ) => void,
  ) {
    const cap = this.defaultCheckDepth;
    const requested = args.maxDepth ?? cap;
    // The field-aware path gathers a superset and relies on forward checks to
    // signal truncation. Direct derivation must enforce the total cap here.
    const maxDepth = this.fieldFree
      ? Math.floor(Math.min(requested, cap))
      : requested;
    const wildcardMemberships = new Set<string>();
    const seen = new Set<string>();
    type Principal = TupleSubject<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>;
    let frontier: Principal[] = [];
    const add = (p: Principal) => {
      const k = reader.identity(p);
      if (seen.has(k)) return;
      seen.add(k);
      frontier.push(p);
    };
    const activate = (p: Principal) => {
      add(p);
      if (p.id !== PUBLIC_ID) add({ type: p.type, id: PUBLIC_ID } as Principal);
    };
    if (this.fieldFree && !(maxDepth >= 0)) return false;
    activate(args.who);
    let truncated = false;
    for (let depth = 0; frontier.length; depth++) {
      const current = frontier;
      frontier = [];
      await readInOrder(
        current,
        (subject) => reader.findTuples({ subject }),
        (tuples, subject) => {
          // A wildcard expanded earlier also applies to a later principal
          // sitting at the cap. Its next hop must still signal truncation.
          if (depth === cap && wildcardMemberships.has(subject.type))
            truncated = true;
          for (const tuple of tuples) {
            if (!isConditionValid(tuple.condition, args.context)) continue;
            visit(tuple, depth);
            if (!this.groupRels.includes(tuple.relation)) continue;
            if (subject.id === PUBLIC_ID) wildcardMemberships.add(subject.type);
            if (depth < maxDepth) activate(tuple.object);
            else if (depth >= cap) truncated = true;
          }
        },
      );
    }
    return truncated;
  }

  /**
   * Single-pass derivation (no field-level objects). Compute each
   * accessible object's action set in one forward sweep instead of a
   * per-(object × action) `check`:
   *  1. subject closure — `who`, its `everyone(who.type)` wildcard, and the
   *     groups it belongs to (transitively, bounded by `maxDepth`), each with a
   *     min group-depth `gd`. Reaching a concrete group of type T also activates
   *     `everyone(T)` at the same depth (the wildcard a group matches);
   *  2. seed — each closure principal's direct grants give object `o` relation
   *     `r` at depth `gd`, so `o` gains every action in `grantRelations.lookup.get(r)`;
   *  3. propagate DOWN the hierarchy via the inverse of `hierarchyPropagation`,
   *     each hop +1, keeping the MIN total depth per (object, action);
   * an object grants an action iff that min depth `<= defaultCheckDepth`.
   * Conditions are evaluated at every read against `context`.
   */
  private async deriveAccessibleObjects(
    args: ListAccessibleObjectsArgs<S>,
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
  ): Promise<AccessibleObject<S>[]> {
    const { who, ofType, canThey: specificActionFilter, context } = args;
    const cap = this.defaultCheckDepth;
    let truncated = false;
    type Node = { type: string; id: string };

    // --- Phases B+C: seed object/action depths from grants, then propagate. ---
    // objActionDepth: objKey -> (action -> min total depth gd + hierarchy hops).
    const objActionDepth = new Map<string, Map<string, number>>();
    const objNode = new Map<string, Node>();
    const propBuckets: { objKey: string; action: string }[][] = Array.from(
      { length: cap + 1 },
      () => [],
    );
    const record = (obj: Node, action: string, depth: number) => {
      if (depth > cap) {
        truncated = true;
        return;
      }
      const ok = reader.identity(obj);
      objNode.set(ok, obj);
      let m = objActionDepth.get(ok);
      if (!m) {
        m = new Map();
        objActionDepth.set(ok, m);
      }
      const prev = m.get(action);
      if (prev === undefined || depth < prev) {
        m.set(action, depth);
        propBuckets[depth]?.push({ objKey: ok, action });
      }
    };

    const groupTruncated = await this.visitGrants(args, reader, (tuple, gd) => {
      if (gd > cap) return;
      const actions = this.grantRelations.lookup.get(tuple.relation);
      if (actions)
        for (const action of actions) record(tuple.object, action, gd);
    });
    truncated ||= groupTruncated;

    // Propagate down the hierarchy in non-decreasing total depth.
    for (let d = 0; d <= cap; d++) {
      if (
        !this.hierRels.length ||
        (d === cap && this.maxDepthBehavior === "deny")
      )
        break;
      // Expand each parent once per depth, even if it grants many actions.
      const propagate = new Map<string, Set<string>>();
      for (const { objKey: ok, action } of propBuckets[d] ?? []) {
        if (objActionDepth.get(ok)?.get(action) !== d) continue;
        const childActions = this.inverseHierarchyPropagation.get(action);
        if (!childActions?.length) continue;
        let actions = propagate.get(ok);
        if (!actions) {
          actions = new Set();
          propagate.set(ok, actions);
        }
        for (const child of childActions) actions.add(child);
      }
      if (!propagate.size) continue;
      await readInOrder(
        [...propagate],
        ([ok]) =>
          this.readEdges(
            reader,
            { object: objNode.get(ok) as TypedObject<S> },
            this.hierRels,
          ),
        (links, [, actions]) => {
          for (const link of links) {
            if (!isConditionValid(link.condition, context)) continue;
            for (const child of actions) record(link.subject, child, d + 1);
          }
        },
      );
    }

    // In `throw` mode, a reachable subgraph deeper than the cap means the result
    // could be incomplete — surface it like a `check` would.
    if (this.maxDepthBehavior === "throw" && truncated) {
      throw new MaxDepthExceededError(
        `listAccessibleObjects exceeded maximum depth (${cap}): the reachable graph for this subject is deeper than the cap.`,
        who,
        (specificActionFilter ?? "*") as string,
        { type: ofType, id: "*" },
        cap + 1,
      );
    }

    // --- Assemble: objects of `ofType` with at least one in-budget action. ---
    // Action order matches the verify path (schema `actionToRelations` order).
    const allActions = Object.keys(
      this.schema.actionToRelations,
    ) as TypedAction<S>[];
    const accessible: AccessibleObject<S>[] = [];
    for (const [ok, m] of objActionDepth) {
      const obj = objNode.get(ok) as Node;
      if (obj.type !== ofType) continue;
      const allowed = allActions.filter((a) => {
        const depth = m.get(a as string);
        return depth !== undefined && depth <= cap;
      });
      if (allowed.length === 0) continue;
      if (specificActionFilter && !allowed.includes(specificActionFilter))
        continue;
      // `parent` key always present (undefined when none) to match the verify path.
      accessible.push({
        object: obj as TypedObject<S>,
        actions: allowed,
        parent: undefined,
      });
    }

    return accessible;
  }

  /** `listAccessibleObjects` via gather-then-verify (field-level). */
  private async listAccessibleObjectsViaVerify(
    args: ListAccessibleObjectsArgs<S>,
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
  ): Promise<AccessibleObject<S>[]> {
    const { who, ofType, canThey: specificActionFilter, context } = args;
    const potential = new Map<string, TypedObject<S>>();
    let frontier: TypedObject<S>[] = [];
    const add = (obj: { type: string; id: string }) => {
      const k = reader.identity(obj);
      if (potential.has(k)) return;
      potential.set(k, obj as TypedObject<S>);
      frontier.push(obj as TypedObject<S>);
    };
    const addPotential = (obj: { type: string; id: string }) => {
      add(obj);
      const base = this.baseObject(obj);
      if (base) add(base);
    };
    await this.visitGrants(args, reader, (tuple) => addPotential(tuple.object));

    // A point lookup on p cannot see a child linked to p#field. Index those
    // links once on first need. The shared relation range then covers exact
    // parent and child queries too.
    let fieldChildren: Map<string, TypedObject<S>[]> | undefined;
    while (frontier.length && this.hierRels.length) {
      const current = frontier;
      frontier = [];
      if (
        !fieldChildren &&
        current.some((o) => isFieldType(this.schema, o.type))
      ) {
        fieldChildren = new Map();
        for (const relation of this.hierRels) {
          for (const link of await reader.findTuples({ relation })) {
            const base = this.baseObject(link.object);
            if (!base || !isConditionValid(link.condition, context)) continue;
            const key = reader.identity(base);
            const children = fieldChildren.get(key) ?? [];
            children.push(link.subject as TypedObject<S>);
            fieldChildren.set(key, children);
          }
        }
      }
      await readInOrder(
        current,
        (object) => this.readEdges(reader, { object }, this.hierRels),
        (links, object) => {
          for (const child of fieldChildren?.get(reader.identity(object)) ?? [])
            addPotential(child);
          for (const link of links) {
            if (isConditionValid(link.condition, context))
              addPotential(link.subject);
          }
        },
      );
    }

    const allActions = Object.keys(
      this.schema.actionToRelations,
    ) as TypedAction<S>[];

    // The (object, action) checks all share `who` and `context`, so proven
    // dead ends (e.g. "who is not owner of this folder") are reused across
    // them in deny mode — as is the shared upward grant tail of positives
    // (the same (who, ancestor-chain) subproblem recurs across actions and
    // sibling objects).
    const sharedNeg = this.negMemo();
    const sharedPos = this.posMemo();
    const accessible: AccessibleObject<S>[] = [];
    await readInOrder(
      Array.from(potential.values()).filter((obj) => obj.type === ofType),
      async (obj) => {
        const allowed: TypedAction<S>[] = [];
        for (const action of allActions) {
          if (
            await this.resolveCheck(
              { who, canThey: action, onWhat: obj, context },
              reader,
              sharedNeg,
              sharedPos,
            )
          ) {
            allowed.push(action);
          }
        }
        if (allowed.length === 0) return;
        if (specificActionFilter && !allowed.includes(specificActionFilter))
          return;
        return { object: obj, actions: allowed, parent: undefined };
      },
      (entry) => {
        if (entry) accessible.push(entry);
      },
    );
    return accessible;
  }

  // ---------------------------------------------------------------------------
  // Writes
  // ---------------------------------------------------------------------------

  async writeTuple(
    tuple: Omit<
      InputTuple<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
      "id"
    > & { relation: TypedRelation<S> },
  ): Promise<StoredTuple<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>> {
    if (!Object.hasOwn(this.schema.relations, tuple.relation)) {
      throw new SchemaError(
        `Relation '${String(tuple.relation)}' is not defined in the schema.`,
      );
    }
    this.validateFieldId(tuple.subject);
    this.validateFieldId(tuple.object);
    const results = await this.storage.write([
      tuple as InputTuple<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
    ]);
    if (!results || results.length === 0 || !results[0]) {
      throw new Error("Storage adapter failed to return the written tuple.");
    }
    return results[0] as StoredTuple<
      SchemaSubjectTypes<S>,
      SchemaObjectTypes<S>
    >;
  }

  async allow(args: {
    who: Subject<SchemaSubjectTypes<S>> | AnyObject<SchemaObjectTypes<S>>;
    toBe: TypedRelation<S>;
    onWhat: AnyObject<SchemaObjectTypes<S>>;
    when?: Condition;
  }): Promise<StoredTuple<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>> {
    return this.writeTuple({
      subject: args.who as TupleSubject<
        SchemaSubjectTypes<S>,
        SchemaObjectTypes<S>
      >,
      relation: args.toBe as string & TypedRelation<S>,
      object: args.onWhat,
      condition: args.when,
    });
  }

  /** Idempotently grant several relationships at once. */
  async allowMany(
    grants: Array<{
      who: Subject<SchemaSubjectTypes<S>> | AnyObject<SchemaObjectTypes<S>>;
      toBe: TypedRelation<S>;
      onWhat: AnyObject<SchemaObjectTypes<S>>;
      when?: Condition;
    }>,
  ): Promise<StoredTuple<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>[]> {
    if (!grants.length) return [];
    for (const g of grants) {
      if (!Object.hasOwn(this.schema.relations, g.toBe)) {
        throw new SchemaError(
          `Relation '${String(g.toBe)}' is not defined in the schema.`,
        );
      }
      this.validateFieldId(g.who);
      this.validateFieldId(g.onWhat);
    }
    const inputs = grants.map((g) => ({
      subject: g.who,
      relation: g.toBe as string,
      object: g.onWhat,
      condition: g.when,
    })) as InputTuple<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>[];
    const results = await this.storage.write(inputs);
    return results as StoredTuple<
      SchemaSubjectTypes<S>,
      SchemaObjectTypes<S>
    >[];
  }

  async disallowAllMatching(filter: {
    who?: Subject<SchemaSubjectTypes<S>> | AnyObject<SchemaObjectTypes<S>>;
    was?: TypedRelation<S>;
    onWhat?: AnyObject<SchemaObjectTypes<S>>;
  }): Promise<number> {
    return this.deleteTuple(filter);
  }

  async addMember(args: {
    member: Subject<SchemaSubjectTypes<S>> | AnyObject<SchemaObjectTypes<S>>;
    group: AnyObject<SchemaObjectTypes<S>>;
    as?: TypedRelation<S>;
    condition?: Condition;
  }): Promise<StoredTuple<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>> {
    const relation = this.resolveGroupRelation(args.as as string | undefined);
    return this.writeTuple({
      subject: args.member as TupleSubject<
        SchemaSubjectTypes<S>,
        SchemaObjectTypes<S>
      >,
      relation: relation as string & TypedRelation<S>,
      object: args.group,
      condition: args.condition,
    });
  }

  async removeMember(args: {
    member: Subject<SchemaSubjectTypes<S>> | AnyObject<SchemaObjectTypes<S>>;
    group: AnyObject<SchemaObjectTypes<S>>;
    as?: TypedRelation<S>;
  }): Promise<number> {
    const relation = this.resolveGroupRelation(args.as as string | undefined);
    return this.deleteTuple({
      who: args.member,
      was: relation as TypedRelation<S>,
      onWhat: args.group,
    });
  }

  async setParent(args: {
    child: AnyObject<SchemaObjectTypes<S>>;
    parent: AnyObject<SchemaObjectTypes<S>>;
    as?: TypedRelation<S>;
    condition?: Condition;
  }): Promise<StoredTuple<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>> {
    const relation = this.resolveHierarchyRelation(
      args.as as string | undefined,
    );
    return this.writeTuple({
      subject: args.child as TupleSubject<
        SchemaSubjectTypes<S>,
        SchemaObjectTypes<S>
      >,
      relation: relation as string & TypedRelation<S>,
      object: args.parent,
      condition: args.condition,
    });
  }

  async removeParent(args: {
    child: AnyObject<SchemaObjectTypes<S>>;
    parent: AnyObject<SchemaObjectTypes<S>>;
    as?: TypedRelation<S>;
  }): Promise<number> {
    const relation = this.resolveHierarchyRelation(
      args.as as string | undefined,
    );
    return this.deleteTuple({
      who: args.child as TupleSubject<
        SchemaSubjectTypes<S>,
        SchemaObjectTypes<S>
      >,
      was: relation as TypedRelation<S>,
      onWhat: args.parent,
    });
  }

  // ---------------------------------------------------------------------------
  // Internal engine
  // ---------------------------------------------------------------------------

  private async deleteTuple(filter: {
    who?: Subject<SchemaSubjectTypes<S>> | AnyObject<SchemaObjectTypes<S>>;
    was?: TypedRelation<S>;
    onWhat?: AnyObject<SchemaObjectTypes<S>>;
  }): Promise<number> {
    if (!filter.who && !filter.was && !filter.onWhat) {
      this.logger.warn(
        "disallowAllMatching called with an empty filter. No tuples were deleted.",
      );
      return 0;
    }
    return this.storage.delete({
      ...filter,
      was: filter.was as string | undefined,
    });
  }

  /** Request the concrete and wildcard memberships together, concrete first. */
  private async memberships(
    who: { type: string; id: string },
    relation: string,
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
  ) {
    type Principal = TupleSubject<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>;
    const direct = reader.findTuples({ subject: who as Principal, relation });
    if (who.id === PUBLIC_ID) return direct;
    const [members, wild] = await Promise.all([
      direct,
      reader.findTuples({
        subject: { type: who.type, id: PUBLIC_ID } as Principal,
        relation,
      }),
    ]);
    return wild.length ? members.concat(wild) : members;
  }

  // Keep depth-first decision and explanation order. Once the first branch
  // fails, warm the next bounded group of sibling ranges, without walking
  // speculative subtrees or sharing visited sets. Only warm batch readers.
  private async warmSiblings(
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
    links: StoredTuple<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>[],
    index: number,
    depth: number,
    context: Record<string, unknown> | undefined,
    parentActions?: readonly string[],
  ) {
    if (
      !reader.warm ||
      depth >= this.defaultCheckDepth ||
      index + 1 >= links.length
    )
      return;
    const next = links
      .slice(index, index + SIBLING_WINDOW)
      .filter((t) => isConditionValid(t.condition, context));
    const filters: Partial<
      InputTuple<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>
    >[] = [];
    if (parentActions) {
      const action = parentActions.find(
        (a) => this.schema.actionToRelations[a]?.length,
      );
      if (!action) return;
      const relation = this.schema.actionToRelations[action][0] as string;
      const propagate = parentActions.some(
        (a) => this.schema.hierarchyPropagation?.[a]?.length,
      );
      for (const { object } of next) {
        filters.push({ object, relation });
        if (propagate)
          for (const rel of this.hierRels)
            filters.push({ subject: object, relation: rel });
      }
    } else {
      for (const { object } of next)
        for (const relation of this.groupRels)
          filters.push({ subject: object, relation });
    }
    await reader.warm(filters);
  }

  /**
   * Core recursive resolution with cycle-aware memoization.
   *
   * `visited` is a stack guard: re-entering a key on the current stack is a cycle
   * and yields `false` (unstable). `resolved` memoizes results, but only those
   * not influenced by a cycle or depth cutoff (`stable`), so the memo can never
   * cache a false produced by cutting a cycle short.
   */
  private async resolveAccess(
    who: { type: string; id: string },
    action: TypedAction<S>,
    onWhat: { type: string; id: string },
    context: Record<string, unknown> | undefined,
    state: ResolveState<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
  ): Promise<ResolveOutcome> {
    const key = cacheKey(state.reader, who, action as string, onWhat);

    if (state.resolved.has(key)) {
      return { value: state.resolved.get(key) as boolean, stable: true };
    }
    // Cross-check: a subproblem proven path-free by an earlier check in this
    // operation (deny mode only — see ResolveState.sharedNeg).
    if (state.sharedNeg?.has(key)) {
      return { value: false, stable: true };
    }
    // Cross-check: a subproblem with a known granting path that fits the budget
    // from here (deny mode only — see ResolveState.sharedPos). On a non-fit we
    // fall through to the real walk; we never deny on a miss.
    if (state.sharedPos !== undefined) {
      const cachedLen = state.sharedPos.get(key);
      if (
        cachedLen !== undefined &&
        state.depth + cachedLen <= this.defaultCheckDepth
      ) {
        state.resolved.set(key, true);
        return {
          value: true,
          stable: true,
          grantDepth: state.depth + cachedLen,
        };
      }
    }
    if (state.visited.has(key)) {
      return { value: false, stable: false }; // cycle cutoff
    }
    if (state.depth > this.defaultCheckDepth) {
      if (this.maxDepthBehavior === "throw") {
        throw new MaxDepthExceededError(
          `Authorization check exceeded maximum depth (${this.defaultCheckDepth}).`,
          who,
          action as string,
          onWhat,
          state.depth,
        );
      }
      this.logger.warn(
        `Authorization check exceeded maximum depth (${this.defaultCheckDepth})`,
        { who, action, onWhat },
      );
      return { value: false, stable: false }; // depth cutoff
    }

    const requiredRelations = this.schema.actionToRelations[action];
    if (!requiredRelations || requiredRelations.length === 0) {
      return { value: false, stable: true };
    }

    const targets = this.targetIdentifiers(onWhat);
    state.visited.add(key);
    let stable = true;
    const recordPos = (len: number) => {
      if (state.sharedPos === undefined) return;
      const prev = state.sharedPos.get(key);
      if (prev === undefined || len < prev) state.sharedPos.set(key, len);
    };
    // A grant found at this very frame: path length 0, leaf depth = state.depth.
    const grantHere = (): ResolveOutcome => {
      state.resolved.set(key, true);
      recordPos(0);
      return { value: true, stable: true, grantDepth: state.depth };
    };
    // A grant found via a sub-call: propagate the leaf's absolute depth; the
    // path length from here is `sub.grantDepth - state.depth`. Skip the memo
    // write when the sub-result has no known path (a within-check `resolved`
    // hit) so the memo only ever stores achieved lengths.
    const grantVia = (sub: ResolveOutcome): ResolveOutcome => {
      state.resolved.set(key, true);
      if (sub.grantDepth !== undefined) recordPos(sub.grantDepth - state.depth);
      return { value: true, stable: true, grantDepth: sub.grantDepth };
    };
    try {
      // 1. Direct relationships (and wildcard/public grants).
      for (const target of targets) {
        for (const relation of requiredRelations) {
          const direct = await state.reader.findTuples({
            subject: who as TupleSubject<
              SchemaSubjectTypes<S>,
              SchemaObjectTypes<S>
            >,
            relation: relation as string,
            object: target as AnyObject<SchemaObjectTypes<S>>,
          });
          for (const tuple of direct) {
            if (isConditionValid(tuple.condition, context)) {
              return grantHere();
            }
          }
          if (who.id !== PUBLIC_ID) {
            const wild = await state.reader.findTuples({
              subject: { type: who.type, id: PUBLIC_ID } as TupleSubject<
                SchemaSubjectTypes<S>,
                SchemaObjectTypes<S>
              >,
              relation: relation as string,
              object: target as AnyObject<SchemaObjectTypes<S>>,
            });
            for (const tuple of wild) {
              if (isConditionValid(tuple.condition, context)) {
                return grantHere();
              }
            }
          }
        }
      }

      // 2. Group memberships (all group relations). Recurse with the original
      //    onWhat so the group's own field/hierarchy resolution applies. A
      //    wildcard membership (`everyone(type)` is a member of the group) lets
      //    every subject of that type inherit the group's access.
      for (const groupRelation of this.groupRels) {
        const links = await this.memberships(who, groupRelation, state.reader);
        for (const [i, membership] of links.entries()) {
          if (i % SIBLING_WINDOW === 1)
            await this.warmSiblings(
              state.reader,
              links,
              i,
              state.depth,
              context,
            );
          if (!isConditionValid(membership.condition, context)) continue;
          const sub = await this.resolveAccess(
            membership.object,
            action,
            onWhat,
            context,
            { ...state, depth: state.depth + 1 },
          );
          if (sub.value) {
            return grantVia(sub);
          }
          stable = stable && sub.stable;
        }
      }

      // 3. Hierarchy propagation (all hierarchy relations), per target id.
      if (this.hierRels.length > 0) {
        const parentActions = this.schema.hierarchyPropagation?.[action];
        if (parentActions && parentActions.length > 0) {
          for (const target of targets) {
            for (const hierRelation of this.hierRels) {
              const parentLinks = await state.reader.findTuples({
                subject: target as TypedObject<S>,
                relation: hierRelation,
              });
              for (const [i, link] of parentLinks.entries()) {
                if (i % SIBLING_WINDOW === 1)
                  await this.warmSiblings(
                    state.reader,
                    parentLinks,
                    i,
                    state.depth,
                    context,
                    parentActions,
                  );
                if (!isConditionValid(link.condition, context)) continue;
                for (const parentAction of parentActions) {
                  const sub = await this.resolveAccess(
                    who,
                    parentAction as TypedAction<S>,
                    link.object,
                    context,
                    { ...state, depth: state.depth + 1 },
                  );
                  if (sub.value) {
                    return grantVia(sub);
                  }
                  stable = stable && sub.stable;
                }
              }
            }
          }
        }
      }

      if (stable) {
        state.resolved.set(key, false);
        state.sharedNeg?.add(key);
      }
      return { value: false, stable };
    } finally {
      state.visited.delete(key);
    }
  }

  /** Parallel walk that returns the first granting path (for `explain`). */
  private async explainAccess(
    who: { type: string; id: string },
    action: TypedAction<S>,
    onWhat: { type: string; id: string },
    context: Record<string, unknown> | undefined,
    depth: number,
    visited: Set<string>,
    noPath: Set<string>,
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
  ): Promise<{ via: ExplainNode | null; stable: boolean }> {
    const key = cacheKey(reader, who, action as string, onWhat);
    // Stable negative memo: keys proven to have NO granting path (fully
    // explored, not cut short by a cycle or the depth cap) short-circuit, so a
    // shared subproblem isn't re-walked once per path. Without it, explain walks
    // the subproblem DAG as a tree — exponential on deep deny paths.
    if (noPath.has(key)) return { via: null, stable: true };
    if (visited.has(key)) return { via: null, stable: false };
    if (depth > this.defaultCheckDepth) return { via: null, stable: false };
    const requiredRelations = this.schema.actionToRelations[action];
    if (!requiredRelations || requiredRelations.length === 0) {
      noPath.add(key);
      return { via: null, stable: true };
    }

    const targets = this.targetIdentifiers(onWhat);
    const wrap = (
      target: { type: string; id: string },
      node: ExplainNode,
    ): ExplainNode =>
      target.id === onWhat.id
        ? node
        : { kind: "field", base: target as AnyObject, via: node };

    visited.add(key);
    let stable = true;
    try {
      for (const target of targets) {
        for (const relation of requiredRelations) {
          for (const tuple of await reader.findTuples({
            subject: who as TupleSubject<
              SchemaSubjectTypes<S>,
              SchemaObjectTypes<S>
            >,
            relation: relation as string,
            object: target as AnyObject<SchemaObjectTypes<S>>,
          })) {
            if (isConditionValid(tuple.condition, context)) {
              return {
                via: wrap(target, {
                  kind: "direct",
                  relation: relation as string,
                  tuple,
                }),
                stable: true,
              };
            }
          }
          if (who.id !== PUBLIC_ID) {
            for (const tuple of await reader.findTuples({
              subject: { type: who.type, id: PUBLIC_ID } as TupleSubject<
                SchemaSubjectTypes<S>,
                SchemaObjectTypes<S>
              >,
              relation: relation as string,
              object: target as AnyObject<SchemaObjectTypes<S>>,
            })) {
              if (isConditionValid(tuple.condition, context)) {
                return {
                  via: wrap(target, {
                    kind: "wildcard",
                    relation: relation as string,
                    tuple,
                  }),
                  stable: true,
                };
              }
            }
          }
        }
      }

      for (const groupRelation of this.groupRels) {
        const links = await this.memberships(who, groupRelation, reader);
        for (const [i, membership] of links.entries()) {
          if (i % SIBLING_WINDOW === 1)
            await this.warmSiblings(reader, links, i, depth, context);
          if (!isConditionValid(membership.condition, context)) continue;
          const child = await this.explainAccess(
            membership.object,
            action,
            onWhat,
            context,
            depth + 1,
            visited,
            noPath,
            reader,
          );
          if (child.via) {
            return {
              via: {
                kind: "group",
                relation: groupRelation,
                through: membership.object as AnyObject,
                tuple: membership,
                via: child.via,
              },
              stable: true,
            };
          }
          if (!child.stable) stable = false;
        }
      }

      if (this.hierRels.length > 0) {
        const parentActions = this.schema.hierarchyPropagation?.[action];
        if (parentActions && parentActions.length > 0) {
          for (const target of targets) {
            for (const hierRelation of this.hierRels) {
              const parentLinks = await reader.findTuples({
                subject: target as TypedObject<S>,
                relation: hierRelation,
              });
              for (const [i, link] of parentLinks.entries()) {
                if (i % SIBLING_WINDOW === 1)
                  await this.warmSiblings(
                    reader,
                    parentLinks,
                    i,
                    depth,
                    context,
                    parentActions,
                  );
                if (!isConditionValid(link.condition, context)) continue;
                for (const parentAction of parentActions) {
                  const child = await this.explainAccess(
                    who,
                    parentAction as TypedAction<S>,
                    link.object,
                    context,
                    depth + 1,
                    visited,
                    noPath,
                    reader,
                  );
                  if (child.via) {
                    return {
                      via: wrap(target, {
                        kind: "hierarchy",
                        relation: hierRelation,
                        parent: link.object as AnyObject,
                        tuple: link,
                        via: child.via,
                      }),
                      stable: true,
                    };
                  }
                  if (!child.stable) stable = false;
                }
              }
            }
          }
        }
      }

      if (stable) noPath.add(key);
      return { via: null, stable };
    } finally {
      visited.delete(key);
    }
  }

  /** onWhat plus, for field-enabled types, its base object. */
  private targetIdentifiers(object: {
    type: string;
    id: string;
  }): { type: string; id: string }[] {
    const ids: { type: string; id: string }[] = [object];
    const base = this.baseObject(object);
    if (base) ids.push(base);
    return ids;
  }

  /** The base object of a field id, or null when not a (valid) field id. */
  private baseObject(object: {
    type: string;
    id: string;
  }): { type: string; id: string } | null {
    if (!isFieldType(this.schema, object.type)) return null;
    const idx = object.id.lastIndexOf(this.fieldSep);
    if (idx <= 0) return null; // no separator, or empty base (no wildcard leak)
    return { type: object.type, id: object.id.substring(0, idx) };
  }

  /** Reject malformed field ids on write (empty base or empty field). */
  private validateFieldId(object: { type: string; id: string }): void {
    if (!isFieldType(this.schema, object.type)) return;
    const idx = object.id.indexOf(this.fieldSep);
    if (idx === -1) return;
    const last = object.id.lastIndexOf(this.fieldSep);
    const base = object.id.substring(0, last);
    const field = object.id.substring(last + this.fieldSep.length);
    if (base.length === 0 || field.length === 0) {
      throw new SchemaError(
        `Invalid field id '${object.id}': the base and field around '${this.fieldSep}' must both be non-empty.`,
      );
    }
  }

  /** BFS shared by both subject listings. A repeated frame is a cycle or
   * a longer path, so only a new frame can signal truncation. */
  private async ancestorFrames(
    onWhat: { type: string; id: string },
    canThey: TypedAction<S>,
    context: Record<string, unknown> | undefined,
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
  ) {
    type Node = { type: string; id: string };
    const cap = this.defaultCheckDepth;
    const frames: { obj: Node; act: string; h: number }[] = [];
    const seen = new Set<string>();
    let truncated = false;
    const enqueue = (obj: Node, act: string, h: number) => {
      const key = JSON.stringify([reader.identity(obj), act]);
      if (seen.has(key)) return;
      if (h > cap) {
        truncated = true;
        return;
      }
      seen.add(key);
      frames.push({ obj, act, h });
    };
    enqueue(onWhat, canThey as string, 0);
    for (let start = 0; start < frames.length; ) {
      const frontier = frames.slice(start);
      start = frames.length;
      await readInOrder(
        frontier,
        async ({ obj, act, h }) => {
          if (h === cap && this.maxDepthBehavior === "deny") return;
          if (!this.schema.actionToRelations[act]?.length) return;
          const parents = this.schema.hierarchyPropagation?.[act];
          if (!parents?.length) return;
          const links = await Promise.all(
            this.targetIdentifiers(obj).map((target) =>
              this.readEdges(
                reader,
                { subject: target as TypedObject<S> },
                this.hierRels,
              ),
            ),
          );
          return { parents, links };
        },
        (edges, { h }) => {
          if (!edges) return;
          for (const links of edges.links) {
            for (const link of links) {
              if (!isConditionValid(link.condition, context)) continue;
              for (const parentAction of edges.parents)
                enqueue(link.object, parentAction as string, h + 1);
            }
          }
        },
      );
    }
    return { frames, truncated };
  }

  /** Keep relation order, avoiding a copy for the common single edge kind. */
  private async readEdges(
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
    endpoint: Partial<InputTuple<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>>,
    relations: readonly string[],
  ) {
    if (relations.length === 1)
      return reader.findTuples({ ...endpoint, relation: relations[0] });
    const rows = await Promise.all(
      relations.map((relation) => reader.findTuples({ ...endpoint, relation })),
    );
    return rows.flat();
  }

  /** Reverse membership requires conditions, including for wildcard groups. */
  private async readMembers(
    group: { type: string; id: string },
    reader: Reader<SchemaSubjectTypes<S>, SchemaObjectTypes<S>>,
  ) {
    if (group.id !== PUBLIC_ID)
      return this.readEdges(
        reader,
        { object: group as TypedObject<S> },
        this.groupRels,
      );
    const rows = await this.readEdges(reader, {}, this.groupRels);
    return rows.filter((t) => t.object.type === group.type);
  }
}
