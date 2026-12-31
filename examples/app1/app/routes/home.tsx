import type { ExplainNode, StoredTuple } from "polizy";
import {
  type ClientActionFunctionArgs,
  type ClientLoaderFunctionArgs,
  data,
  redirect,
  useActionData,
  useLoaderData,
  useSearchParams,
} from "react-router";
import Inspector from "../components/Inspector";
import TopBar from "../components/TopBar";
import { TooltipProvider } from "../components/ui/tooltip";
import Workspace from "../components/Workspace";
import {
  type DocSchema,
  everyone,
  FIELD_CONTENT,
  getDb,
  makeAuthz,
  resetWorld,
} from "../lib/db.client";

export type ObjType = "document" | "folder" | "team";
export type Action = keyof DocSchema["actionToRelations"];

const ACTIONS: Action[] = ["view", "edit", "delete", "share", "manage_members"];
const USERS = ["alice", "bob", "charlie", "david"];

export type Entity = {
  key: string;
  type: ObjType;
  id: string;
  name: string;
  parentKey?: string;
  actions: Action[];
  accessible: boolean;
};

export type TupleRow = {
  id: string;
  subjectType: string;
  subjectId: string;
  relation: string;
  objectType: string;
  objectId: string;
  condition: string | null;
};

export type DocField = {
  id: string;
  field: string;
  canView: boolean;
  content: string | null;
};

export type Opened = {
  key: string;
  type: ObjType;
  id: string;
  name: string;
  actions: Action[];
  canView: boolean;
  content?: string | null;
  fields?: DocField[];
  children?: Array<{ key: string; type: ObjType; id: string; name: string }>;
  members?: Array<{ id: string; name: string }>;
};

export type Inspect = {
  action: Action;
  target: { type: ObjType; id: string; name: string };
  allowed: boolean;
  via: ExplainNode | null;
  matrix: Array<{ user: string; actions: Record<string, boolean> }>;
  whoCanView: string[];
  whoCanEdit: string[];
  tuples: TupleRow[];
};

export type HomeLoaderData = {
  persona: string;
  users: Array<{ id: string; name: string }>;
  region: string | null;
  entities: Entity[];
  opened: Opened | null;
  inspect: Inspect | null;
  allTuples: TupleRow[];
};

// --- tiny form/URL helpers (not polizy abstractions) -----------------------
const keyOf = (type: string, id: string) => `${type}:${id}`;
const baseId = (id: string) => id.split("#")[0] ?? id;
const slug = (s: string) =>
  s
    .toLowerCase()
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "");
const str = (fd: FormData, k: string) => (fd.get(k) ?? "").toString().trim();
const ok = (message: string) => data({ ok: true, message });
const fail = (error: string, status = 400) =>
  data({ ok: false, error }, { status });
const parseTarget = (key: string): { type: ObjType; id: string } => {
  const idx = key.indexOf(":");
  const type = key.slice(0, idx);
  const id = key.slice(idx + 1);
  if (idx <= 0 || !id || !["document", "folder", "team"].includes(type))
    throw new Error(`Invalid resource key: "${key}".`);
  return { type: type as ObjType, id };
};

const toRow = (t: StoredTuple): TupleRow => ({
  id: t.id,
  subjectType: t.subject.type,
  subjectId: t.subject.id,
  relation: t.relation,
  objectType: t.object.type,
  objectId: t.object.id,
  condition: t.condition ? JSON.stringify(t.condition) : null,
});

export async function clientLoader({ request }: ClientLoaderFunctionArgs) {
  // The whole authorization story runs right here in the browser: a real
  // Postgres (PGlite) in this visitor's IndexedDB, with the polizy engine on
  // top. Nothing is shared with anyone else.
  const { db } = await getDb();
  // This tiny demo displays every grant. Capture the preload on a
  // loader-local adapter, so the inspector shows the same data as checks.
  let allTuples: TupleRow[] = [];
  const engine = makeAuthz(db, (rows) => {
    allTuples = rows.map(toRow);
  });

  const url = new URL(request.url);
  const persona = USERS.includes(url.searchParams.get("as") ?? "")
    ? (url.searchParams.get("as") as string)
    : "alice";
  const region = url.searchParams.get("region");
  // ABAC context: passed to every check() below; the EU-strategy grant requires region="eu".
  const context = region ? { region } : undefined;
  const openKey = url.searchParams.get("open");
  const inspectKey = url.searchParams.get("inspect");
  const inspectAction = (url.searchParams.get("action") as Action) ?? "view";

  const who = { type: "user" as const, id: persona };

  const [usersRes, resources] = await Promise.all([
    db.query<{ id: string; name: string }>(
      "SELECT id, name FROM users ORDER BY id",
    ),
    db.query<{ type: ObjType; id: string; name: string }>(
      `SELECT type, id, name FROM (
          SELECT 1 AS sort, 'folder' AS type, id, name FROM folders
          UNION ALL SELECT 2, 'document', id, title FROM documents
          UNION ALL SELECT 3, 'team', id, name FROM teams
        ) AS resources ORDER BY sort, name, id`,
    ),
  ]);

  // Run the whole page's read checks in ONE read scope: every check / checkMany
  // / explain / listSubjects below shares a single reader, and `preload` loads
  // the tuple set once so they all resolve in memory — no per-operation
  // round-trips to PGlite. PGlite stays the source of truth for writes.
  return engine.withReadScope(
    async (authz) => {
      // Hierarchy edges (document -> folder) come straight from the `parent` tuples.
      const parentOf = new Map<string, string>();
      for (const t of allTuples) {
        if (t.relation === "parent") {
          parentOf.set(
            keyOf(t.subjectType, t.subjectId),
            keyOf(t.objectType, t.objectId),
          );
        }
      }

      // One batch for all rows and actions, including explicit field and
      // wildcard grants. Checks keep the caller's context.
      const decisions = await authz.checkMany(
        resources.rows.flatMap(({ type, id }) =>
          ACTIONS.map((canThey) => ({
            who,
            canThey,
            onWhat: { type, id },
            context,
          })),
        ),
      );
      const entities = resources.rows.map((e, index): Entity => {
        const actions = ACTIONS.filter(
          (_, i) => decisions[index * ACTIONS.length + i],
        );
        const key = keyOf(e.type, e.id);
        return {
          ...e,
          key,
          parentKey: parentOf.get(key),
          actions,
          accessible: actions.includes("view"),
        };
      });

      // --- opened resource detail ---
      let opened: Opened | null = null;
      if (openKey) {
        const { type, id } = parseTarget(openKey);
        const ent = entities.find((e) => e.key === openKey);
        if (ent) {
          const canView = ent.accessible;
          const base: Opened = {
            key: openKey,
            type,
            id,
            name: ent.name,
            actions: ent.actions,
            canView,
          };
          if (type === "document") {
            if (canView) {
              const res = await db.query<{ content: string | null }>(
                "SELECT content FROM documents WHERE id = $1",
                [id],
              );
              base.content = res.rows[0]?.content ?? null;
            } else {
              base.content = null;
            }
            // Field-level: a doc may expose individual `#field` ids the persona can
            // see even when the base document is locked (and vice-versa).
            const fieldIds = Object.keys(FIELD_CONTENT).filter(
              (fid) => baseId(fid) === id,
            );
            const fields = await authz.checkMany(
              fieldIds.map((fid) => ({
                who,
                canThey: "view",
                onWhat: { type: "document", id: fid },
                context,
              })),
            );
            base.fields = fieldIds.map(
              (fid, i): DocField => ({
                id: fid,
                field: fid.slice(id.length + 1),
                canView: fields[i] ?? false,
                content: fields[i] ? (FIELD_CONTENT[fid] ?? null) : null,
              }),
            );
          } else if (type === "folder") {
            base.children = entities
              .filter((e) => e.parentKey === openKey)
              .map((e) => ({
                key: e.key,
                type: e.type,
                id: e.id,
                name: e.name,
              }));
          } else {
            const names = new Map(
              usersRes.rows.map((u) => [u.id, u.name] as const),
            );
            base.members = allTuples
              .filter(
                (t) =>
                  t.relation === "member" &&
                  t.objectType === "team" &&
                  t.objectId === id,
              )
              .map((t) => ({
                id: t.subjectId,
                name: names.get(t.subjectId) ?? t.subjectId,
              }));
          }
          opened = base;
        }
      }

      // --- inspector ---
      let inspect: Inspect | null = null;
      if (inspectKey) {
        const { type, id } = parseTarget(inspectKey);
        const ent = entities.find((e) => e.key === inspectKey);
        const target = { type, id };

        // explain(): the path that grants (or null when denied).
        const explained = await authz.explain({
          who,
          canThey: inspectAction,
          onWhat: target,
          context,
        });

        // checkMany(): a users × actions matrix for this resource.
        const usersToCheck = USERS.filter((u) => u !== persona || !ent);
        const matrixDecisions = await authz.checkMany(
          usersToCheck.flatMap((u) =>
            ACTIONS.map((canThey) => ({
              who: { type: "user" as const, id: u },
              canThey,
              onWhat: target,
              context,
            })),
          ),
        );
        const matrix = usersToCheck.map((user, index) => {
          const actions: Record<string, boolean> = {};
          ACTIONS.forEach((a, i) => {
            actions[a] = matrixDecisions[index * ACTIONS.length + i] ?? false;
          });
          return { user, actions };
        });
        if (ent)
          matrix.splice(USERS.indexOf(persona), 0, {
            user: persona,
            actions: Object.fromEntries(
              ACTIONS.map((a) => [a, ent.actions.includes(a)]),
            ),
          });

        // listSubjects(): the reverse question — who can view / edit this?
        const [whoCanView, whoCanEdit] = await Promise.all([
          authz.listSubjects({
            onWhat: target,
            canThey: "view",
            ofType: "user",
            context,
          }),
          authz.listSubjects({
            onWhat: target,
            canThey: "edit",
            ofType: "user",
            context,
          }),
        ]);

        // Tuples on this object, its field-base, and its hierarchy ancestors.
        const relevant = new Set<string>([
          keyOf(type, id),
          keyOf(type, baseId(id)),
        ]);
        let ancestor =
          parentOf.get(keyOf(type, baseId(id))) ??
          parentOf.get(keyOf(type, id));
        while (ancestor && !relevant.has(ancestor)) {
          relevant.add(ancestor);
          ancestor = parentOf.get(ancestor);
        }
        const tuples = allTuples.filter(
          (t) =>
            relevant.has(keyOf(t.objectType, t.objectId)) ||
            (t.subjectType === type && t.subjectId === baseId(id)),
        );

        inspect = {
          action: inspectAction,
          target: { type, id, name: ent?.name ?? id },
          allowed: explained.allowed,
          via: explained.via,
          matrix,
          whoCanView: whoCanView.map((s) => s.id),
          whoCanEdit: whoCanEdit.map((s) => s.id),
          tuples,
        };
      }

      return data<HomeLoaderData>({
        persona,
        users: usersRes.rows,
        region,
        entities,
        opened,
        inspect,
        allTuples,
      });
    },
    { preload: true },
  );
}

export async function clientAction({ request }: ClientActionFunctionArgs) {
  const { db, authz } = await getDb();
  const fd = await request.formData();
  const intent = str(fd, "intent");

  if (intent === "reset") {
    await resetWorld();
    return ok("World reset to the seeded state.");
  }

  const actingUserId = str(fd, "actingUserId");
  if (!actingUserId) return fail("Missing acting user.");
  // The acting subject — every check below asks "can THIS user do X?".
  const me = { type: "user" as const, id: actingUserId };

  // Conferring or removing ownership requires a second permission.
  // Both questions share one reader and all overlapping database reads.
  const sharingRights = (
    onWhat: { type: ObjType; id: string },
    owner: boolean,
  ) =>
    authz.checkMany([
      { who: me, canThey: "share", onWhat },
      ...(owner ? [{ who: me, canThey: "delete" as const, onWhat }] : []),
    ]);

  try {
    switch (intent) {
      case "createDocument":
      case "createFolder":
      case "createTeam": {
        const name = str(fd, "name") || str(fd, "title");
        if (!name) return fail("A name is required.");
        const id = slug(name);
        if (!id) return fail("Name produced an empty id.");
        // Commit the new resource and its ownership together.
        const type =
          intent === "createDocument"
            ? "document"
            : intent === "createFolder"
              ? "folder"
              : "team";
        await db.transaction(async (tx) => {
          if (type === "document") {
            await tx.query(
              "INSERT INTO documents (id, title, content) VALUES ($1, $2, $3)",
              [id, name, `# ${name}\n\n`],
            );
          } else if (type === "folder") {
            await tx.query("INSERT INTO folders (id, name) VALUES ($1, $2)", [
              id,
              name,
            ]);
          } else {
            await tx.query("INSERT INTO teams (id, name) VALUES ($1, $2)", [
              id,
              name,
            ]);
          }
          await makeAuthz(tx).allow({
            who: me,
            toBe: "owner",
            onWhat: { type, id },
          });
        });
        return ok(
          `Created ${intent.replace("create", "").toLowerCase()} "${name}". You are its owner.`,
        );
      }

      case "share": {
        const target = parseTarget(str(fd, "resourceKey"));
        const targetUserId = str(fd, "targetUserId");
        const relation = str(fd, "relation") || "viewer";
        if (!targetUserId) return fail("Pick someone to share with.");
        if (
          relation !== "viewer" &&
          relation !== "editor" &&
          relation !== "owner"
        )
          return fail("Role must be viewer, editor, or owner.");
        const [canShare, canTransfer] = await sharingRights(
          target,
          relation === "owner",
        );
        if (!canShare) return fail(`${actingUserId} can't share this.`, 403);
        if (relation === "owner" && !canTransfer)
          return fail("Only an owner can grant ownership.", 403);
        await authz.allow({
          who: { type: "user", id: targetUserId },
          toBe: relation,
          onWhat: target,
        });
        return ok(`Shared ${target.id} with ${targetUserId} as ${relation}.`);
      }

      case "sharePublic": {
        const target = parseTarget(str(fd, "resourceKey"));
        if (!(await authz.check({ who: me, canThey: "share", onWhat: target })))
          return fail(`${actingUserId} can't share this.`, 403);
        // everyone("user") is a wildcard subject — one grant for all users.
        await authz.allow({
          who: everyone("user"),
          toBe: "viewer",
          onWhat: target,
        });
        return ok(`${target.id} is now public — everyone can view it.`);
      }

      case "shareTimed": {
        const target = parseTarget(str(fd, "resourceKey"));
        const targetUserId = str(fd, "targetUserId");
        const days = Math.max(1, Number.parseInt(str(fd, "days") || "7", 10));
        if (!targetUserId) return fail("Pick someone to share with.");
        if (!(await authz.check({ who: me, canThey: "share", onWhat: target })))
          return fail(`${actingUserId} can't share this.`, 403);
        // `when.validUntil` is a time condition stored on the tuple itself.
        await authz.allow({
          who: { type: "user", id: targetUserId },
          toBe: "viewer",
          onWhat: target,
          when: { validUntil: new Date(Date.now() + days * 86_400_000) },
        });
        return ok(
          `Granted ${targetUserId} ${days}-day access to ${target.id}.`,
        );
      }

      case "shareField": {
        const target = parseTarget(str(fd, "resourceKey"));
        const field = str(fd, "field");
        const targetUserId = str(fd, "targetUserId");
        if (!field || !targetUserId)
          return fail("Field and recipient are required.");
        if (target.type !== "document")
          return fail("Field grants are for documents.");
        if (!(await authz.check({ who: me, canThey: "share", onWhat: target })))
          return fail(`${actingUserId} can't share this.`, 403);
        // Grant a single `#field` id — exposes only that field of the document.
        await authz.allow({
          who: { type: "user", id: targetUserId },
          toBe: "viewer",
          onWhat: { type: "document", id: `${target.id}#${field}` },
        });
        return ok(
          `Granted ${targetUserId} the "${field}" field of ${target.id}.`,
        );
      }

      case "addMember":
      case "removeMember": {
        const team = parseTarget(str(fd, "teamKey"));
        const userId = str(fd, "userId");
        if (team.type !== "team")
          return fail("Members can only be managed on teams.");
        if (!userId) return fail("Pick a user.");
        if (
          !(await authz.check({
            who: me,
            canThey: "manage_members",
            onWhat: team,
          }))
        )
          return fail(`${actingUserId} can't manage this team.`, 403);
        const member = { type: "user" as const, id: userId };
        if (intent === "addMember") {
          await authz.addMember({
            member,
            group: { type: "team", id: team.id },
          });
          return ok(`Added ${userId} to ${team.id}.`);
        }
        await authz.removeMember({
          member,
          group: { type: "team", id: team.id },
        });
        return ok(`Removed ${userId} from ${team.id}.`);
      }

      case "setParent": {
        const child = parseTarget(str(fd, "childKey"));
        const parent = parseTarget(str(fd, "parentKey"));
        const [canMove, canFile] = await authz.checkMany([
          { who: me, canThey: "edit", onWhat: child },
          { who: me, canThey: "edit", onWhat: parent },
        ]);
        if (!canMove) return fail(`${actingUserId} can't move this.`, 403);
        if (!canFile)
          return fail(`${actingUserId} can't file into that folder.`, 403);
        await authz.setParent({ child, parent });
        return ok(`Moved ${child.id} into ${parent.id}.`);
      }

      case "saveEdit": {
        const target = parseTarget(str(fd, "resourceKey"));
        const content = (fd.get("content") ?? "").toString();
        if (!(await authz.check({ who: me, canThey: "edit", onWhat: target })))
          return fail(`${actingUserId} can't edit this.`, 403);
        await db.query("UPDATE documents SET content = $1 WHERE id = $2", [
          content,
          target.id,
        ]);
        return ok(`Saved ${target.id}.`);
      }

      case "delete": {
        const target = parseTarget(str(fd, "resourceKey"));
        if (
          !(await authz.check({ who: me, canThey: "delete", onWhat: target }))
        )
          return fail(`${actingUserId} can't delete this.`, 403);
        const table =
          target.type === "document"
            ? "documents"
            : target.type === "folder"
              ? "folders"
              : "teams";
        await db.transaction(async (tx) => {
          await tx.query(`DELETE FROM ${table} WHERE id = $1`, [target.id]);
          await makeAuthz(tx).disallowAllMatching({ onWhat: target });
        });
        return redirect(`/?as=${actingUserId}`);
      }

      case "revoke": {
        const onWhat = {
          type: str(fd, "objectType") as ObjType,
          id: str(fd, "objectId"),
        };
        const was = str(fd, "relation");
        const [canShare, canTransfer] = await sharingRights(
          onWhat,
          was === "owner",
        );
        if (!canShare)
          return fail(`${actingUserId} can't change sharing here.`, 403);
        const subjectType = str(fd, "subjectType") as "user" | "team";
        const subjectId = str(fd, "subjectId");
        if (was === "owner" && !canTransfer)
          return fail("Only an owner can revoke an ownership grant.", 403);
        await authz.disallowAllMatching({
          who: { type: subjectType, id: subjectId },
          was: was as "owner" | "editor" | "viewer" | "member" | "parent",
          onWhat,
        });
        return ok(
          `Revoked ${subjectType}:${subjectId} ${was} on ${onWhat.id}.`,
        );
      }

      default:
        return fail(`Unknown intent "${intent}".`);
    }
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    // Postgres unique-violation = duplicate id.
    if (code === "23505")
      return fail("That name is already taken — pick another.", 409);
    return fail(error instanceof Error ? error.message : "Action failed.", 500);
  }
}

export default function Home() {
  const ld = useLoaderData<HomeLoaderData>();
  const flash = useActionData() as
    | { ok?: boolean; message?: string; error?: string }
    | undefined;
  const [params] = useSearchParams();

  return (
    <TooltipProvider>
      <div className="min-h-screen bg-zinc-50 text-zinc-900">
        <TopBar
          persona={ld.persona}
          users={ld.users}
          region={ld.region}
          tupleCount={ld.allTuples.length}
        />
        {flash?.message && (
          <div className="border-b border-emerald-200 bg-emerald-50 px-4 py-2 text-center text-sm text-emerald-700">
            {flash.message}
          </div>
        )}
        {flash?.error && (
          <div className="border-b border-rose-200 bg-rose-50 px-4 py-2 text-center text-sm text-rose-700">
            {flash.error}
          </div>
        )}
        <div
          className={`mx-auto grid max-w-[1400px] grid-cols-1 gap-0 lg:grid-cols-[300px_1fr] ${
            ld.inspect ? "sm:pr-[440px]" : ""
          }`}
        >
          <Workspace
            persona={ld.persona}
            entities={ld.entities}
            opened={ld.opened}
            openKey={params.get("open")}
          />
        </div>
        {ld.inspect && (
          <Inspector
            persona={ld.persona}
            inspect={ld.inspect}
            region={ld.region}
          />
        )}
      </div>
    </TooltipProvider>
  );
}
