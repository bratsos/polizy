import { PGlite } from "@electric-sql/pglite";
import {
  type Connection,
  createPGliteAdapter,
  POLIZY_TUPLE_DDL,
} from "example-pglite-storage";
import { AuthSystem, defineSchema, everyone, type StoredTuple } from "polizy";

/**
 * THE AUTHORIZATION MODEL
 * -----------------------
 * Polizy is a ReBAC (relationship-based) library, à la Google Zanzibar. Every
 * permission is a *tuple*: (subject, relation, object). The tuple
 *   (user:alice, owner, document:doc-arch)
 * reads "alice is an owner of doc-arch". There are no permission columns on your
 * models — authorization is just these relationship facts, queried on demand.
 *
 * `defineSchema` declares the shape of that graph:
 *  - `relations` are the edges you may store. Each has a `type`:
 *      • "direct"    — a plain grant on an object (owner / editor / viewer).
 *      • "group"     — membership; a subject inherits whatever the group can do.
 *      • "hierarchy" — containment; an object inherits from its parent.
 *  - `actionToRelations` maps a high-level action to the relations that satisfy
 *    it. A `check` for an action passes if the subject holds ANY of them
 *    (directly, or inherited through groups / hierarchy).
 *  - `hierarchyPropagation` says which actions flow from parent to child.
 *  - `fieldLevelObjects` opts a type into `#field` ids (e.g. `doc-payroll#summary`)
 *    that inherit from their base object. Off by default — a safe default.
 */
export const docSchema = defineSchema({
  subjectTypes: ["user", "team"],
  objectTypes: ["document", "folder", "team"],
  relations: {
    owner: { type: "direct" },
    editor: { type: "direct" },
    viewer: { type: "direct" },
    member: { type: "group" }, //  user --member--> team
    parent: { type: "hierarchy" }, //  document --parent--> folder
  },
  actionToRelations: {
    view: ["owner", "editor", "viewer", "member"],
    edit: ["owner", "editor"],
    delete: ["owner"],
    share: ["owner", "editor"],
    manage_members: ["owner"],
  },
  // `view`/`edit` on a folder reach the documents inside it; `delete` etc. do not.
  hierarchyPropagation: {
    view: ["view"],
    edit: ["edit"],
    delete: [],
    share: [],
    manage_members: [],
  },
  // Opt `document` into field-level ids like `doc-payroll#summary`.
  fieldLevelObjects: ["document"],
});

export type DocSchema = typeof docSchema;

/** Domain tables (the app's own data) + the polizy tuple table. */
const SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS users     (id TEXT PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS folders   (id TEXT PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT);
  CREATE TABLE IF NOT EXISTS teams     (id TEXT PRIMARY KEY, name TEXT NOT NULL);
  ${POLIZY_TUPLE_DDL}
`;

export async function migrate(db: PGlite): Promise<void> {
  await db.exec(SCHEMA_DDL);
}

/** Wire the polizy engine to this database via the PGlite storage adapter. */
export function makeAuthz(
  db: Connection,
  onRead?: (rows: StoredTuple[]) => void,
) {
  return new AuthSystem({
    schema: docSchema,
    storage: createPGliteAdapter<
      "user" | "team",
      "document" | "folder" | "team"
    >(db, onRead),
  });
}

export type Authz = ReturnType<typeof makeAuthz>;

const DOCUMENTS = [
  {
    id: "doc-arch",
    title: "Architecture Spec",
    content:
      "# Architecture Spec\n\nEvery permission is a fact: (subject, relation, object).\n\nAlice owns this; Bob can edit it. The Engineering team can view the whole folder, so its members inherit access here through group + hierarchy.",
  },
  {
    id: "doc-api",
    title: "API Reference",
    content:
      "# API Reference\n\ncheck · explain · checkMany · listSubjects · listAccessibleObjects.\n\nThis document lives in the Engineering folder and inherits its permissions through the `parent` hierarchy relation.",
  },
  {
    id: "doc-brand",
    title: "Brand Guidelines",
    content: "# Brand Guidelines\n\nColors, type, and tone. Owned by Charlie.",
  },
  {
    id: "doc-roadmap",
    title: "Public Roadmap",
    content:
      '# Public Roadmap\n\nShared with **everyone** via `everyone("user")`. Switch persona — they can all read it.',
  },
  {
    id: "doc-payroll",
    title: "Payroll 2026",
    content:
      "# Payroll 2026 (confidential)\n\nFull salary, equity, and bonus tables for every employee.\n\nOnly Alice (owner) sees this body. Bob was granted just the `#summary` field — a field-level grant — so he sees the summary, not this.",
    summary:
      "Total comp budget grew 12% YoY. Headcount +8. No individual figures here.",
  },
  {
    id: "doc-nda",
    title: "Contractor NDA",
    content:
      "# Contractor NDA\n\nBob has a 7-day grant to review it; Charlie's grant doesn't start until next week.",
  },
  {
    id: "doc-eu",
    title: "EU Market Strategy",
    content:
      '# EU Market Strategy\n\nVisible to the Engineering team only when the request context says `region = "eu"` — an attribute (ABAC) condition.',
  },
];

/** Public summary fields, keyed by `document#field` id (see field-level grant below). */
export const FIELD_CONTENT: Record<string, string> = {
  "doc-payroll#summary": DOCUMENTS[4]?.summary ?? "",
};

/** Seed domain data and grants on the same transaction. */
export async function seedWorld(db: Connection): Promise<void> {
  await db.exec(`
    INSERT INTO users (id, name) VALUES
      ('alice', 'Alice'), ('bob', 'Bob'), ('charlie', 'Charlie'), ('david', 'David');
    INSERT INTO folders (id, name) VALUES
      ('folder-engineering', 'Engineering'), ('folder-design', 'Design');
    INSERT INTO teams (id, name) VALUES
      ('team-eng', 'Engineering Team'), ('team-design', 'Design Team');
  `);
  await db.query(
    `INSERT INTO documents (id, title, content)
     SELECT id, title, content FROM jsonb_to_recordset($1::jsonb)
       AS input(id text, title text, content text)`,
    [JSON.stringify(DOCUMENTS)],
  );

  const authz = makeAuthz(db);
  // allowMany also accepts the edges that addMember and setParent create.
  await authz.allowMany([
    // 1) DIRECT grants — the simplest tuple. `allow` writes (subject, relation, object).
    {
      who: { type: "user", id: "alice" },
      toBe: "owner",
      onWhat: { type: "folder", id: "folder-engineering" },
    },
    {
      who: { type: "user", id: "alice" },
      toBe: "owner",
      onWhat: { type: "document", id: "doc-arch" },
    },
    {
      who: { type: "user", id: "alice" },
      toBe: "owner",
      onWhat: { type: "document", id: "doc-api" },
    },
    {
      who: { type: "user", id: "alice" },
      toBe: "owner",
      onWhat: { type: "document", id: "doc-payroll" },
    },
    {
      who: { type: "user", id: "alice" },
      toBe: "owner",
      onWhat: { type: "document", id: "doc-nda" },
    },
    {
      who: { type: "user", id: "bob" },
      toBe: "editor",
      onWhat: { type: "document", id: "doc-arch" },
    },
    {
      who: { type: "user", id: "charlie" },
      toBe: "owner",
      onWhat: { type: "folder", id: "folder-design" },
    },
    {
      who: { type: "user", id: "charlie" },
      toBe: "owner",
      onWhat: { type: "document", id: "doc-brand" },
    },
    {
      who: { type: "user", id: "charlie" },
      toBe: "owner",
      onWhat: { type: "document", id: "doc-eu" },
    },

    // 2) HIERARCHY — `setParent` links a child object to a parent. Because
    //    hierarchyPropagation sends `view`/`edit` downward, whoever can view the
    //    folder can view the documents inside it.
    {
      who: { type: "document", id: "doc-arch" },
      toBe: "parent",
      onWhat: { type: "folder", id: "folder-engineering" },
    },
    {
      who: { type: "document", id: "doc-api" },
      toBe: "parent",
      onWhat: { type: "folder", id: "folder-engineering" },
    },
    {
      who: { type: "document", id: "doc-brand" },
      toBe: "parent",
      onWhat: { type: "folder", id: "folder-design" },
    },

    // 3) GROUPS — `addMember` makes a user a member of a team; a grant to the TEAM
    //    is then inherited by every member. The Engineering team can view the
    //    Engineering folder, so charlie & david (members) inherit view on the
    //    folder AND, via the hierarchy above, on its documents.
    {
      who: { type: "user", id: "charlie" },
      toBe: "member",
      onWhat: { type: "team", id: "team-eng" },
    },
    {
      who: { type: "user", id: "david" },
      toBe: "member",
      onWhat: { type: "team", id: "team-eng" },
    },
    {
      who: { type: "user", id: "bob" },
      toBe: "member",
      onWhat: { type: "team", id: "team-design" },
    },
    {
      who: { type: "user", id: "alice" },
      toBe: "owner",
      onWhat: { type: "team", id: "team-eng" },
    },
    {
      who: { type: "user", id: "charlie" },
      toBe: "owner",
      onWhat: { type: "team", id: "team-design" },
    },
    {
      who: { type: "team", id: "team-eng" },
      toBe: "viewer",
      onWhat: { type: "folder", id: "folder-engineering" },
    },

    // 4) PUBLIC — `everyone("user")` is a wildcard subject; one tuple grants view
    //    to every user, present or future.
    {
      who: everyone("user"),
      toBe: "viewer",
      onWhat: { type: "document", id: "doc-roadmap" },
    },

    // 5) TIME-LIMITED — a `when` validity window. Bob can view the NDA for 7 days;
    //    Charlie's grant doesn't start until next week, so it denies right now.
    {
      who: { type: "user", id: "bob" },
      toBe: "viewer",
      onWhat: { type: "document", id: "doc-nda" },
      when: { validUntil: new Date(Date.now() + 7 * 86_400_000) },
    },
    {
      who: { type: "user", id: "charlie" },
      toBe: "viewer",
      onWhat: { type: "document", id: "doc-nda" },
      when: { validSince: new Date(Date.now() + 7 * 86_400_000) },
    },

    // 6) ABAC — a `when.attributes` predicate, checked against the `context` you
    //    pass to `check()` at request time. The Engineering team can view the EU
    //    strategy only when region === "eu". Fail-closed: no context ⇒ denied.
    {
      who: { type: "team", id: "team-eng" },
      toBe: "viewer",
      onWhat: { type: "document", id: "doc-eu" },
      when: {
        attributes: [{ attribute: "region", operator: "eq", value: "eu" }],
      },
    },

    // 7) FIELD-LEVEL — `document` is a fieldLevelObject, so an id can carry a
    //    `#field` suffix. Granting `doc-payroll#summary` exposes only that field:
    //    Bob can read the payroll summary but NOT the confidential base document.
    {
      who: { type: "user", id: "bob" },
      toBe: "viewer",
      onWhat: { type: "document", id: "doc-payroll#summary" },
    },
  ]);
}

// --- per-visitor instance (browser only) -----------------------------------
// `idb://` persists this visitor's Postgres in their own IndexedDB. Nothing is
// shared between visitors, and tinkering survives a refresh. `resetWorld()`
// rebuilds the seed.
let ready: Promise<{ db: PGlite; authz: Authz }> | null = null;

export function getDb(): Promise<{ db: PGlite; authz: Authz }> {
  if (!ready) ready = boot();
  return ready;
}

async function boot() {
  const db = new PGlite("idb://polizy-demo");
  await db.waitReady;
  await migrate(db);
  // Grant revocations can leave the tuple table empty. Users are seeded
  // once and cannot be removed in the demo.
  const { rows } = await db.query("SELECT 1 FROM users LIMIT 1");
  if (!rows.length) await db.transaction(seedWorld);
  return { db, authz: makeAuthz(db) };
}

export async function resetWorld(): Promise<void> {
  const { db } = await getDb();
  await db.transaction(async (tx) => {
    await tx.exec("TRUNCATE polizy_tuple, documents, folders, teams, users");
    await seedWorld(tx);
  });
}

export { everyone };
