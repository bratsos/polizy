import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { defineStorageAdapterTestSuite } from "polizy/storage-tests";
import { createPGliteAdapter, POLIZY_TUPLE_DDL } from "./pglite-adapter.ts";

const db = new PGlite();
before(async () => {
  await db.exec(POLIZY_TUPLE_DDL);
});
after(() => db.close());

defineStorageAdapterTestSuite("PGlite", {
  async getAdapter() {
    await db.exec("TRUNCATE polizy_tuple");
    return createPGliteAdapter(db);
  },
});

const tuple = (id: string) => ({
  subject: { type: "user", id },
  relation: "viewer",
  object: { type: "document", id: "doc" },
});

it("upserts distinct grants as a set and restores input order", async (t) => {
  const storage = createPGliteAdapter(db);
  const query = t.mock.method(db, "query");
  const grants = Array.from({ length: 100 }, (_, i) => tuple(String(i)));
  assert.deepEqual(await storage.write([]), []);
  const rows = await storage.write(grants);
  assert.equal(query.mock.callCount(), 1);
  assert.deepEqual(
    rows.map((r) => r.subject.id),
    grants.map((r) => r.subject.id),
  );
  assert.equal(new Set(rows.map((r) => r.id)).size, grants.length);
});

it("preserves repeated-key and omitted-condition semantics, including preexisting grants", async () => {
  const storage = createPGliteAdapter(db);
  const a = tuple("a");
  const b = tuple("b");
  const old = { validUntil: new Date("2020-01-01") };
  const next = { validSince: new Date("2022-02-02") };
  const [prior] = await storage.write([{ ...a, condition: old }]);
  const rows = await storage.write([
    a,
    b,
    { ...a, condition: next },
    a,
    { ...b, condition: old },
    b,
  ]);
  assert.deepEqual(
    rows.map((r) => r.condition),
    [old, undefined, next, next, old, old],
  );
  assert.deepEqual(
    rows.map((r) => r.id),
    [prior?.id, rows[1]?.id, prior?.id, prior?.id, rows[1]?.id, rows[1]?.id],
  );
  assert.deepEqual(
    (await storage.findTuples({ condition: next })).map((t) => t.subject.id),
    ["a"],
  );
  assert.deepEqual(
    (await storage.findTuples({ subject: b.subject }))[0]?.condition,
    old,
  );
});

it("rolls back earlier chunks when a later row violates a database constraint", async () => {
  const storage = createPGliteAdapter(db);
  await db.exec("TRUNCATE polizy_tuple");
  const many = Array.from({ length: 2500 }, (_, i) => tuple(String(i)));
  await assert.rejects(storage.write([...many, tuple("invalid\u0000id")]));
  assert.deepEqual((await storage.findTuples({})).length, 0);
});

it("batches either direction in one query and preserves conditions, stable order and filters", async (t) => {
  await db.exec("TRUNCATE polizy_tuple");
  const storage = createPGliteAdapter(db);
  const a = tuple("a,b");
  const b = tuple("NULL");
  const c = tuple("a'b");
  await storage.write([
    a,
    { ...b, condition: { validUntil: new Date("2022-02-02") } },
    c,
    { ...a, relation: "editor" },
    { ...b, object: { ...b.object, id: "d2" } },
    { ...a, object: { type: "folder", id: "doc" } },
  ]);
  const expected = await storage.findTuples({
    object: a.object,
    relation: "viewer",
  });
  const query = t.mock.method(db, "query");
  assert.ok(storage.findTuplesBatch);
  assert.deepEqual(
    await storage.findTuplesBatch({ by: "object", type: "document", ids: [] }),
    [],
  );
  assert.deepEqual(
    await storage.findTuplesBatch({
      by: "object",
      type: "document",
      ids: ["doc"],
      relations: [],
    }),
    [],
  );
  assert.equal(query.mock.callCount(), 0);
  assert.deepEqual(
    await storage.findTuplesBatch({
      by: "object",
      type: "document",
      ids: ["doc", "doc", "missing"],
      relations: ["viewer"],
    }),
    expected,
  );
  assert.equal(query.mock.callCount(), 1);
  const all = await storage.findTuplesBatch({
    by: "subject",
    type: "user",
    ids: [a.subject.id, b.subject.id],
  });
  assert.equal(query.mock.callCount(), 2);
  for (const { subject } of [a, b]) {
    assert.deepEqual(
      all.filter((t) => t.subject.id === subject.id),
      await storage.findTuples({ subject }),
    );
  }
  const allRelations = await storage.findTuplesBatch({
    by: "object",
    type: "document",
    ids: ["doc"],
    relations: ["viewer", "editor"],
  });
  assert.deepEqual(
    allRelations,
    await storage.findTuples({ object: a.object }),
  );
  assert.ok(storage.withSnapshot);
  await storage.withSnapshot(async (reader) => {
    assert.ok(reader.findTuplesBatch);
    assert.deepEqual(
      await reader.findTuplesBatch({
        by: "object",
        type: "document",
        ids: ["doc"],
        relations: ["viewer"],
      }),
      expected,
    );
  });
});

it("matrix refreshes read only the selected workspace, regardless of role count", async (t) => {
  const { AuthStore } = await import(
    "../permissions-matrix/src/authz/store.ts"
  );
  await db.exec("TRUNCATE polizy_tuple");
  const transaction = db.transaction.bind(db);
  const statements: string[] = [];
  t.mock.method(db, "transaction", (run: Parameters<typeof transaction>[0]) =>
    transaction(async (tx) => {
      const query = tx.query.bind(tx);
      tx.query = async <R>(...args: Parameters<typeof query>) => {
        statements.push(args[0]);
        return query<R>(...args);
      };
      return run(tx);
    }),
  );
  const store = await AuthStore.boot(db);
  assert.equal(statements.length, 2, "bulk seed writes grants and roles");
  await store.addRole("acme", "accountant");
  await store.assign("acme", "accountant", "frank");
  statements.length = 0;
  const snapshot = await store.snapshot("acme");
  assert.equal(snapshot.roles.length, 6);
  assert.equal(
    statements.length,
    4,
    "capabilities, catalog, assignments and parent edges",
  );
  assert.ok(statements.every((sql) => sql.includes("WHERE")));
  assert.ok(snapshot.roles.find((r) => r.name === "guide")?.everyone);
  assert.deepEqual(
    snapshot.roles
      .find((r) => r.name === "accountant")
      ?.members.map((m) => m.id),
    ["frank"],
  );
  assert.equal(
    snapshot.tuples.filter((row) => row.relation === "parent").length,
    2,
  );
  assert.equal(
    snapshot.tuples.filter((row) => row.relation === "assignee").length,
    7,
  );
  assert.equal(
    snapshot.tuples.filter((row) => row.relation.startsWith("cap_")).length,
    16,
  );
  assert.ok(
    snapshot.tuples.every(
      (row) =>
        row.object.id === "acme" || row.object.id.startsWith("workspace:acme/"),
    ),
  );
  const [allowed, why] = await store.inspect(
    "acme",
    "alice",
    "view_bookings",
    "bk-101",
  );
  assert.equal(allowed, true);
  assert.equal(why.allowed, true);
  await store.reset();
  assert.equal((await store.snapshot("acme")).roles.length, 5);
});

it("the document demo seeds in bulk and reuses its only preload for decisions and inspection", async (t) => {
  const { makeAuthz, migrate, seedWorld } = await import(
    "../app1/app/lib/db.client.ts"
  );
  await migrate(db);
  await db.exec("TRUNCATE polizy_tuple");
  await db.transaction(seedWorld);
  const query = t.mock.method(db, "query");
  let tupleCount = 0;
  const engine = makeAuthz(db, (rows) => {
    tupleCount += rows.length;
  });
  const user = { type: "user" as const, id: "bob" };
  const view = (id: string) => ({
    who: user,
    canThey: "view" as const,
    onWhat: { type: "document" as const, id },
  });
  await engine.withReadScope(
    async (scope) => {
      assert.equal(tupleCount, 23);
      const checks = await scope.checkMany(
        ["doc-payroll", "doc-payroll#summary", "doc-roadmap", "doc-brand"].map(
          view,
        ),
      );
      assert.deepEqual(checks, [false, true, true, false]);
      assert.equal((await scope.explain(view("doc-arch"))).allowed, true);
    },
    { preload: true },
  );
  assert.equal(query.mock.callCount(), 1);
});

it("the small scale fixture bounds SQL traffic and preserves list sizes", async (t) => {
  const { generate, makeAuthz, handlesFor } = await import(
    "../scale-benchmark/src/authz/db.ts"
  );
  const size = await generate(db, "small");
  assert.equal(size, 7192);
  const authz = makeAuthz(db, "deny");
  const h = handlesFor("small");
  const query = t.mock.method(db, "query");
  assert.ok((await authz.checkMany(h.batch)).every(Boolean));
  assert.equal(
    (await authz.listSubjects({ canThey: "view", onWhat: h.listDoc })).length,
    382,
  );
  assert.equal(
    (await authz.listAccessibleObjects({ who: h.listUser, ofType: "document" }))
      .accessible.length,
    300,
  );
  // Allow room for harmless changes to graph traversal. A per-key fallback
  // would produce hundreds of reads for each operation.
  assert.ok(
    query.mock.callCount() < 50,
    `Observed ${query.mock.callCount()} SQL queries`,
  );
  assert.ok(
    query.mock.calls.every((call) => call.arguments[0].includes(" WHERE ")),
  );
});
