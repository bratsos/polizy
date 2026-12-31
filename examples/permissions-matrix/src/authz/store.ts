import { PGlite } from "@electric-sql/pglite";
import {
  AuthSystem,
  type ExplainNode,
  type ExplainResult,
  everyone,
  InMemoryRoleCatalog,
  InMemoryStorageAdapter,
  type RoleCatalogRecord,
  RoleRegistry,
  type SchemaObjectTypes,
  type SchemaSubjectTypes,
  type StoredTuple,
} from "polizy";
import {
  type Connection,
  createPGliteAdapter,
  POLIZY_TUPLE_DDL,
} from "./pglite-adapter.ts";
import {
  createPGliteRoleCatalog,
  POLIZY_ROLE_DDL,
  upsertRoles,
} from "./pglite-role-catalog.ts";
import { type Action, GRANTABLE, schema } from "./schema.ts";
import { SEED, type SeedUser } from "./seed.ts";

export type WorkspaceId = string;

export interface RoleColumn {
  name: string;
  label: string;
  can: Set<Action>;
  members: SeedUser[];
  everyone: boolean;
}

export interface MatrixSnapshot {
  permissions: Action[];
  roles: RoleColumn[];
  bookings: { id: string; label: string }[];
  users: SeedUser[];
  tuples: StoredTuple[];
}

const ws = (id: WorkspaceId) => ({ type: "workspace" as const, id });
const EVERYONE = everyone("user");

type SubjectType = SchemaSubjectTypes<typeof schema>;
type ObjectType = SchemaObjectTypes<typeof schema>;

function connect(db: Connection, onRead?: (rows: StoredTuple[]) => void) {
  const storage = createPGliteAdapter<SubjectType, ObjectType>(db, onRead);
  const authz = new AuthSystem({
    storage,
    schema,
    defaultGroupRelation: "member",
  });
  const roles = new RoleRegistry(authz, schema, {
    catalog: createPGliteRoleCatalog(db),
  });
  return { storage, authz, roles };
}

// Stage the fixture through the same typed role APIs as live edits. This
// preserves the registry's validation and role key format without one SQL
// statement per parent, role, catalog lookup, or membership.
class SeedCatalog extends InMemoryRoleCatalog {
  readonly recordsToInsert: RoleCatalogRecord[] = [];
  override async upsert(record: RoleCatalogRecord) {
    await super.upsert(record);
    this.recordsToInsert.push(record);
  }
}

/**
 * A thin, framework-agnostic facade over polizy's RoleRegistry for the demo.
 *
 * Everything is persisted to a real Postgres running **in the browser** via
 * PGlite (WASM): the relationship tuples go through a PGlite `StorageAdapter`,
 * and the role catalog through a PGlite `RoleCatalogStore`. Nothing in this class
 * is demo-specific authorization logic — the polizy engine does the resolving.
 */
export class AuthStore {
  private readonly db: PGlite;
  readonly authz: AuthSystem<typeof schema>;
  readonly roles: RoleRegistry<typeof schema>;

  private constructor(db: PGlite) {
    this.db = db;
    const { authz, roles } = connect(db);
    this.authz = authz;
    this.roles = roles;
  }

  /**
   * Boot PGlite, migrate, and seed if empty. Pass `dataDir` (e.g.
   * `"idb://polizy-matrix"`) to persist per-visitor in IndexedDB; omit it for an
   * in-memory database (used by the headless demo / Node).
   */
  static async boot(source?: string | PGlite): Promise<AuthStore> {
    const db =
      typeof source === "string"
        ? new PGlite(source)
        : (source ?? new PGlite());
    await db.waitReady;
    await db.exec(`${POLIZY_TUPLE_DDL}\n${POLIZY_ROLE_DDL}`);
    const store = new AuthStore(db);
    const { rows } = await db.query("SELECT 1 FROM polizy_tuple LIMIT 1");
    if (!rows.length) await store.seed();
    return store;
  }

  /** Wipe and re-seed (the demo's "Reset" button). */
  async reset(): Promise<void> {
    await this.seed(true);
  }

  /** Seed two workspaces with divergent roles, members, and bookings. */
  async seed(reset = false): Promise<void> {
    const catalog = new SeedCatalog();
    const authz = new AuthSystem({
      schema,
      storage: new InMemoryStorageAdapter<SubjectType, ObjectType>(),
      defaultGroupRelation: "member",
    });
    const roles = new RoleRegistry(authz, schema, { catalog });
    for (const workspace of SEED.workspaces) {
      for (const booking of workspace.bookings) {
        await authz.setParent({
          child: { type: "booking", id: booking.id },
          parent: ws(workspace.id),
        });
      }
      for (const role of workspace.roles) {
        const ref = await roles.defineRole({
          tenant: ws(workspace.id),
          name: role.name,
          label: role.label,
          can: role.can,
        });
        for (const userId of role.members) {
          await roles.assignRole({ type: "user", id: userId }, ref);
        }
        if (role.everyone) {
          await roles.assignRole(EVERYONE, ref);
        }
      }
    }
    const tuples = await authz.listTuples({});
    await this.db.transaction(async (tx) => {
      if (reset) await tx.exec("TRUNCATE polizy_tuple, polizy_role");
      await createPGliteAdapter(tx).write(tuples);
      await upsertRoles(tx, catalog.recordsToInsert);
    });
  }

  private ref(workspace: WorkspaceId, name: string) {
    return this.roles.roleRef(ws(workspace), name);
  }

  // --- mutations -----------------------------------------------------------

  async addRole(workspace: WorkspaceId, name: string, label?: string) {
    await this.roles.defineRole({
      tenant: ws(workspace),
      name,
      label: label ?? name,
      can: [],
    });
  }

  async deleteRole(workspace: WorkspaceId, name: string) {
    // Keep tuple and catalog changes in one transaction for multi-step edits.
    const ref = this.ref(workspace, name);
    await this.db.transaction((tx) => connect(tx).roles.deleteRole(ref));
  }

  async toggle(
    workspace: WorkspaceId,
    role: string,
    action: Action,
    on: boolean,
  ) {
    const ref = this.ref(workspace, role);
    await this.db.transaction(async (tx) => {
      const { roles } = connect(tx);
      if (on) await roles.grantToRole(ref, action);
      else await roles.revokeFromRole(ref, action);
    });
  }

  async assign(workspace: WorkspaceId, role: string, userId: string) {
    const ref = this.ref(workspace, role);
    await this.db.transaction((tx) =>
      connect(tx).roles.assignRole({ type: "user", id: userId }, ref),
    );
  }

  async unassign(workspace: WorkspaceId, role: string, userId: string) {
    await this.roles.unassignRole(
      { type: "user", id: userId },
      this.ref(workspace, role),
    );
  }

  async setEveryone(workspace: WorkspaceId, role: string, on: boolean) {
    if (on) await this.assign(workspace, role, EVERYONE.id);
    else await this.unassign(workspace, role, EVERYONE.id);
  }

  // --- reads ---------------------------------------------------------------

  /** Real authorization check — what the app would call to gate an action. */
  check(
    workspace: WorkspaceId,
    userId: string,
    action: Action,
    bookingId?: string,
  ) {
    return this.authz.check({
      who: { type: "user", id: userId },
      canThey: action,
      onWhat: bookingId ? { type: "booking", id: bookingId } : ws(workspace),
    });
  }

  explain(
    workspace: WorkspaceId,
    userId: string,
    action: Action,
    bookingId?: string,
  ): Promise<ExplainResult> {
    return this.authz.explain({
      who: { type: "user", id: userId },
      canThey: action,
      onWhat: bookingId ? { type: "booking", id: bookingId } : ws(workspace),
    });
  }

  /** The live tester needs both the decision and path. Share the reads. */
  inspect(
    workspace: WorkspaceId,
    userId: string,
    action: Action,
    bookingId?: string,
  ) {
    const request = {
      who: { type: "user" as const, id: userId },
      canThey: action,
      onWhat: bookingId
        ? { type: "booking" as const, id: bookingId }
        : ws(workspace),
    };
    return this.authz.withReadScope((scope) =>
      Promise.all([scope.check(request), scope.explain(request)]),
    );
  }

  /** Read each part of this workspace in bulk, independent of the role count. */
  async snapshot(workspace: WorkspaceId): Promise<MatrixSnapshot> {
    const seed = SEED.workspaces.find((w) => w.id === workspace);
    const users = SEED.users;
    const tenant = ws(workspace);
    return this.db.transaction(async (tx) => {
      // Collect the tenant capabilities and assignments already read for the
      // matrix. Only the inspector needs the extra booking parent links.
      const tuples = new Map<string, StoredTuple>();
      const { storage, roles: registry } = connect(tx, (rows) => {
        for (const row of rows) tuples.set(row.id, row);
      });
      const matrix = await registry.permissionMatrix(tenant);
      const columns = matrix.roles.map((role) => ({
        ...role,
        id: registry.roleRef(tenant, role.name).id,
      }));
      const assignments = await storage.findTuplesBatch({
        by: "object",
        type: schema.roleScaffold.roleType,
        ids: columns.map((role) => role.id),
        relations: [schema.roleScaffold.assigneeRelation],
      });
      await storage.findTuples({ object: tenant, relation: "parent" });
      const byRole = new Map<string, Set<string>>();
      for (const { subject, object } of assignments) {
        if (subject.type !== "user") continue;
        const members = byRole.get(object.id) ?? new Set<string>();
        members.add(subject.id);
        byRole.set(object.id, members);
      }
      const roles: RoleColumn[] = columns.map((role) => {
        const memberIds = byRole.get(role.id);
        return {
          name: role.name,
          label: role.label ?? role.name,
          can: role.can,
          members: users.filter((u) => memberIds?.has(u.id)),
          everyone: memberIds?.has(EVERYONE.id) ?? false,
        };
      });
      roles.sort((a, b) => a.label.localeCompare(b.label));
      return {
        permissions: [...GRANTABLE],
        roles,
        bookings: seed?.bookings ?? [],
        users,
        tuples: [...tuples.values()],
      };
    });
  }
}

/** Render an explain() path as a readable, role-aware chain of steps. */
export function describeExplain(result: ExplainResult): string[] {
  if (!result.allowed || !result.via) return ["No granting path — denied."];
  const steps: string[] = [];
  const friendlyRel = (r: string) =>
    r.startsWith("cap_")
      ? `grants "${r.slice(4)}"`
      : r === "assignee"
        ? "assigned to role"
        : r === "parent"
          ? "belongs to"
          : r;
  const walk = (node: ExplainNode) => {
    switch (node.kind) {
      case "direct":
        steps.push(`directly ${friendlyRel(node.relation)}`);
        break;
      case "wildcard":
        steps.push(`everyone ${friendlyRel(node.relation)}`);
        break;
      case "field":
        steps.push(`on field of ${node.base.type}:${node.base.id}`);
        walk(node.via);
        break;
      case "group":
        steps.push(
          node.relation === "assignee"
            ? `is assigned role ${node.through.id}`
            : `is member of ${node.through.type}:${node.through.id}`,
        );
        walk(node.via);
        break;
      case "hierarchy":
        steps.push(`via parent ${node.parent.type}:${node.parent.id}`);
        walk(node.via);
        break;
    }
  };
  walk(result.via);
  return steps;
}
