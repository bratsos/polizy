import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { InMemoryStorageAdapter } from "../polizy.in-memory.storage.ts";
import type { TupleBatch } from "../polizy.storage.ts";
import { AuthSystem } from "../polizy.ts";
import { defineSchema, type InputTuple } from "../types.ts";

const user = (id: string) => ({ type: "user", id });
const doc = (id: string) => ({ type: "doc", id });
const group = (id: string) => ({ type: "team", id });
const schema = defineSchema({
  relations: {
    viewer: { type: "direct" },
    member: { type: "group" },
    parent: { type: "hierarchy" },
  },
  actionToRelations: { view: ["viewer"] },
  hierarchyPropagation: { view: ["view"] },
});

class Ranges extends InMemoryStorageAdapter {
  batches: TupleBatch[] = [];
  singles: Partial<InputTuple>[] = [];
  rows = 0;
  override async findTuples(f: Partial<InputTuple>) {
    this.singles.push(f);
    return super.findTuples(f);
  }
  async findTuplesBatch(q: TupleBatch) {
    this.batches.push(q);
    assert.ok(q.ids.length > 0 && q.ids.length <= 256);
    const out = [];
    for (const id of new Set(q.ids)) {
      const rows = await super.findTuples({ [q.by]: { type: q.type, id } });
      for (const t of rows) {
        if (!q.relations || q.relations.includes(t.relation)) out.push(t);
      }
    }
    this.rows += out.length;
    return out;
  }
}
const alice = user("a");
const root = doc("root");
const view = (id: string) => ({
  who: alice,
  onWhat: doc(id),
  canThey: "view" as const,
});
const children = Array.from({ length: 600 }, (_, i) => ({
  subject: doc(String(i)),
  relation: "parent",
  object: root,
}));

describe("set-based reads", () => {
  it("groups and bounds distinct misses, skips child rows on check, and preserves order and contexts", async () => {
    const storage = new Ranges();
    const authz = new AuthSystem({ schema, storage });
    await storage.write([
      ...children,
      {
        subject: alice,
        relation: "viewer",
        object: root,
        condition: {
          attributes: [{ attribute: "paid", operator: "eq", value: true }],
        },
      },
    ]);
    const requests = children.map(({ subject }, i) => ({
      ...view(subject.id),
      context: { paid: !!(i % 2) },
    }));
    const got = await authz.checkMany(requests);
    assert.deepEqual(
      got,
      requests.map((q) => q.context.paid),
    );
    assert.ok(storage.batches.length <= 12 && storage.singles.length <= 2);
    assert.equal(storage.rows, 601);
  });

  it("includes parents only on the returned page, never for counts", async () => {
    const storage = new Ranges();
    const authz = new AuthSystem({ schema, storage });
    await storage.write([
      ...children,
      { subject: alice, relation: "viewer", object: root },
    ]);
    const args = { who: alice, ofType: "doc" };
    assert.equal(await authz.countAccessibleObjects(args), 601);
    const result = await authz.listAccessibleObjects({
      ...args,
      limit: 5,
      offset: 20,
    });
    assert.equal(result.accessible.length, 5);
    for (const obj of result.accessible) assert.deepEqual(obj.parent, root);
    const parents = storage.batches.filter(
      (b) => b.by === "subject" && b.type === "doc",
    );
    assert.deepEqual(
      parents.map((b) => b.ids),
      [result.accessible.map((o) => o.object.id)],
    );
    assert.ok(storage.singles.length <= 2);
  });

  for (const fields of [false, true]) {
    it(`batches nested memberships in both directions (fields=${fields})`, async () => {
      const storage = new Ranges();
      const authz = new AuthSystem({
        schema: { ...schema, fieldLevelObjects: fields ? ["doc"] : [] },
        storage,
      });
      const n = 60;
      await storage.write(
        Array.from({ length: n }, (_, i) => [
          {
            subject: user(String(i)),
            relation: "member",
            object: group(String(i)),
          },
          { subject: alice, relation: "member", object: group(String(i)) },
          { subject: group(String(i)), relation: "viewer", object: root },
        ]).flat(),
      );
      const subs = await authz.listSubjects({
        onWhat: root,
        canThey: "view",
        ofType: "user",
      });
      assert.equal(subs.length, n + 1);
      const result = await authz.listAccessibleObjects({
        who: alice,
        ofType: "doc",
      });
      assert.deepEqual(
        result.accessible.map((e) => e.object),
        [root],
      );
      assert.ok(
        storage.singles.length + storage.batches.length < 25,
        `reads: ${storage.singles.length + storage.batches.length}`,
      );
    });
  }

  it("keeps tagged identities out of batches, including misses, preloads and failed reads", async () => {
    const storage = new Ranges();
    const authz = new AuthSystem({ schema, storage });
    const tagged = { ...root, tenant: "other" };
    await storage.write([
      { subject: alice, relation: "viewer", object: tagged },
    ]);
    const checks = [
      view("root"),
      { ...view("root"), onWhat: tagged },
      view("other"),
    ];
    for (const preload of [true, false]) {
      assert.deepEqual(await authz.checkMany(checks, { preload }), [
        false,
        true,
        false,
      ]);
    }
    assert.ok(storage.singles.some((f) => f.object === tagged));
    storage.findTuplesBatch = async () => {
      throw new Error("range failed");
    };
    await assert.rejects(authz.checkMany(checks), /range failed/);
  });
  it("bounds outstanding fallback reads on adapters without batch support", async () => {
    const storage = new InMemoryStorageAdapter();
    let active = 0;
    let peak = 0;
    storage.findTuples = async () => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return [];
    };
    const authz = new AuthSystem({ schema, storage });
    await authz.checkMany(children.map((t) => view(t.subject.id)));
    assert.ok(peak <= 16, `peak concurrency: ${peak}`);
  });
});

it("batches a wide denial through groups and multiple parents without changing explanation order", async () => {
  for (const relation of ["parent", "member"]) {
    const storage = new Ranges();
    const authz = new AuthSystem({ schema, storage });
    await storage.write(
      Array.from({ length: 100 }, (_, i) => ({
        subject: relation === "member" ? alice : root,
        relation,
        object: group(String(i)),
      })),
    );
    const question = view("root");
    assert.equal(await authz.check(question), false);
    assert.ok(
      storage.batches.length <= 15,
      `${relation}: ${storage.batches.length}`,
    );
    const [first] = await storage.write(
      ["95", "98"].map((id) => ({
        subject: relation === "member" ? group(id) : alice,
        relation: "viewer",
        object: relation === "member" ? root : group(id),
      })),
    );
    const { via } = await authz.explain(question);
    assert.ok(
      via &&
        (via.kind === "group" || via.kind === "hierarchy") &&
        via.via.kind === "direct",
    );
    assert.equal(via.via.tuple.id, first?.id);
  }
});
it("does not share denials across lossy JSON context representations in separate windows", async () => {
  const storage = new Ranges();
  const authz = new AuthSystem({ schema, storage, maxDepthBehavior: "deny" });
  await storage.write([
    {
      subject: alice,
      relation: "viewer",
      object: root,
      condition: {
        attributes: [{ attribute: "number", operator: "eq", value: null }],
      },
    },
  ]);
  const got = await authz.checkMany(
    Array.from({ length: 257 }, (_, i) => ({
      ...view("root"),
      context: { number: i === 256 ? null : Number.NaN },
    })),
  );
  assert.equal(got[0], false);
  assert.equal(got[256], true);
});
it("supports ordered multi-relation raw reads with batch and fallback adapters", async () => {
  for (const storage of [new Ranges(), new InMemoryStorageAdapter()]) {
    const authz = new AuthSystem({ schema, storage });
    await storage.write(
      ["member", "viewer", "parent", "viewer"].map((relation, i) => ({
        subject: user(String(i)),
        relation,
        object: root,
      })),
    );
    const got = await authz.listTuples(
      { object: root, relation: ["viewer", "parent"] },
      { limit: 2, offset: 1 },
    );
    assert.deepEqual(
      got.map((t) => t.subject.id),
      ["2", "3"],
    );
    assert.deepEqual(await authz.listTuples({ relation: [] }), []);
  }
});

it("keeps paginated collating ties stable when independent parent reads complete out of order", async () => {
  const storage = new InMemoryStorageAdapter();
  const authz = new AuthSystem({ schema, storage });
  const parents = [doc("x"), doc("y")];
  const actors = [
    { type: "a:b", id: "c" },
    { type: "a", id: "b:c" },
  ];
  for (const [i, parent] of parents.entries()) {
    const subject = actors[i];
    assert.ok(subject);
    await storage.write([
      { subject: root, relation: "parent", object: parent },
      { subject, relation: "viewer", object: parent },
    ]);
  }
  let slow = "x";
  const find = storage.findTuples.bind(storage);
  storage.findTuples = async (filter, options) => {
    if (filter.object?.id === slow)
      await new Promise<void>((r) => setImmediate(r));
    return find(filter, options);
  };
  const args = { canThey: "view" as const, onWhat: root, limit: 1 };
  const [first] = await authz.listSubjects(args);
  slow = "y";
  const [second] = await authz.listSubjects({ ...args, offset: 1 });
  assert.notDeepEqual(first, second);
});
it("a larger group expansion limit does not bypass the engine depth cap", async () => {
  const storage = new Ranges();
  const authz = new AuthSystem({ schema, storage, defaultCheckDepth: 1 });
  await storage.write([
    { subject: alice, relation: "member", object: group("1") },
    { subject: group("1"), relation: "member", object: group("2") },
    { subject: group("2"), relation: "viewer", object: root },
  ]);
  await assert.rejects(
    authz.listAccessibleObjects({ who: alice, ofType: "doc", maxDepth: 500 }),
    /exceeded maximum depth/,
  );
  assert.ok(storage.batches.every((b) => !b.ids.includes("2")));
});
it("reports wildcard membership truncation even when the wildcard was expanded earlier", async () => {
  const storage = new Ranges();
  const authz = new AuthSystem({ schema, storage, defaultCheckDepth: 2 });
  await storage.write([
    { subject: alice, relation: "member", object: group("x") },
    { subject: group("x"), relation: "member", object: group("y") },
    {
      subject: group("*"),
      relation: "member",
      object: { type: "org", id: "z" },
    },
    { subject: { type: "org", id: "z" }, relation: "viewer", object: root },
  ]);
  await assert.rejects(
    authz.listAccessibleObjects({ who: alice, ofType: "doc" }),
    /exceeded maximum depth/,
  );
});

it("someoneCan returns a qualifying direct grant without reading ancestors", async () => {
  const storage = new Ranges();
  const authz = new AuthSystem({ storage, schema });
  await storage.write([
    { subject: alice, relation: "viewer", object: root },
    { subject: root, relation: "parent", object: doc("other") },
  ]);
  assert.equal(
    await authz.someoneCan({ onWhat: root, canThey: "view", ofType: "user" }),
    true,
  );
  assert.equal(storage.batches.length, 1);
  assert.equal(
    await authz.someoneCan({ onWhat: root, canThey: "view", ofType: "team" }),
    false,
  );
});

it("keeps distinct identities sharing a type and ID on stable pages in both directions", async () => {
  for (const fieldLevelObjects of [[], ["doc"]]) {
    const storage = new InMemoryStorageAdapter();
    const authz = new AuthSystem({
      schema: { ...schema, fieldLevelObjects },
      storage,
    });
    for (const id of ["a", "b"]) {
      const member = { ...user("same"), variant: id };
      const target = { ...doc("same"), variant: id };
      await storage.write([
        { subject: alice, relation: "member", object: group(id) },
        { subject: member, relation: "member", object: group(id) },
        { subject: group(id), relation: "viewer", object: target },
        { subject: group(id), relation: "viewer", object: root },
      ]);
    }
    const find = storage.findTuples.bind(storage);
    let slow = "a";
    storage.findTuples = async (filter, options) => {
      if (filter.subject?.id === slow || filter.object?.id === slow)
        await new Promise<void>((r) => setImmediate(r));
      return find(filter, options);
    };
    const list = async () => [
      await authz.listSubjects({
        canThey: "view",
        ofType: "user",
        onWhat: root,
        limit: 2,
      }),
      await authz.listAccessibleObjects({
        who: alice,
        ofType: "doc",
        limit: 2,
      }),
    ];
    const first = await list();
    slow = "b";
    assert.deepEqual(await list(), first);
  }
});

it("does not round fractional membership depth up to a new grant", async () => {
  const storage = new Ranges();
  const authz = new AuthSystem({ storage, schema });
  await storage.write([
    { subject: alice, relation: "viewer", object: root },
    { subject: alice, relation: "member", object: group("a") },
    { subject: group("a"), relation: "viewer", object: doc("nested") },
  ]);
  for (const maxDepth of [-1, Number.NaN, 0.5, 1]) {
    const { accessible } = await authz.listAccessibleObjects({
      who: alice,
      ofType: "doc",
      maxDepth,
    });
    assert.equal(
      accessible.length,
      maxDepth === 1 ? 2 : maxDepth === 0.5 ? 1 : 0,
    );
  }
});
