import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SchemaError } from "../errors.ts";
import { InMemoryStorageAdapter } from "../polizy.in-memory.storage.ts";
import { AuthSystem } from "../polizy.ts";
import { withRoleScaffold } from "../role-scaffold.ts";
import {
  fieldSeparator,
  groupRelations,
  hierarchyRelations,
  isFieldType,
  resolveRelation,
} from "../schema.ts";
import { defineSchema } from "../types.ts";

const multi = defineSchema({
  subjectTypes: ["user"],
  objectTypes: ["document", "folder", "team", "org"],
  relations: {
    owner: { type: "direct" },
    viewer: { type: "direct" },
    member: { type: "group" },
    orgMember: { type: "group" },
    folderParent: { type: "hierarchy" },
    orgParent: { type: "hierarchy" },
  },
  actionToRelations: {
    view: ["viewer", "owner", "member", "orgMember"],
  },
  fieldLevelObjects: ["document"],
});

describe("schema helpers", () => {
  it("groupRelations returns all group-typed relations", () => {
    assert.deepEqual(groupRelations(multi).sort(), ["member", "orgMember"]);
  });
  it("hierarchyRelations returns all hierarchy-typed relations", () => {
    assert.deepEqual(hierarchyRelations(multi).sort(), [
      "folderParent",
      "orgParent",
    ]);
  });
  it("fieldSeparator defaults to '#'", () => {
    assert.equal(fieldSeparator(multi), "#");
  });
  it("isFieldType is true only for declared field-level object types", () => {
    assert.equal(isFieldType(multi, "document"), true);
    assert.equal(isFieldType(multi, "folder"), false);
  });

  describe("resolveRelation", () => {
    const fail = (m: string) => new SchemaError(m);
    it("infers when exactly one relation of the kind exists", () => {
      assert.equal(
        resolveRelation(["member"], undefined, "group", fail),
        "member",
      );
    });
    it("requires 'as' when multiple exist", () => {
      assert.throws(
        () =>
          resolveRelation(["member", "orgMember"], undefined, "group", fail),
        SchemaError,
      );
      assert.equal(
        resolveRelation(["member", "orgMember"], "orgMember", "group", fail),
        "orgMember",
      );
    });
    it("rejects an 'as' that is not of the kind", () => {
      assert.throws(
        () => resolveRelation(["member"], "owner", "group", fail),
        SchemaError,
      );
    });
    it("throws when no relation of the kind exists", () => {
      assert.throws(
        () => resolveRelation([], undefined, "hierarchy", fail),
        SchemaError,
      );
    });
  });
});

describe("defineSchema validation", () => {
  it("throws on an action referencing an undefined relation", () => {
    assert.throws(
      () =>
        defineSchema({
          relations: { owner: { type: "direct" } },
          actionToRelations: { view: ["nope"] as unknown as ["owner"] },
        }),
      SchemaError,
    );
  });
  it("allows multiple group and hierarchy relations without throwing", () => {
    assert.doesNotThrow(() =>
      defineSchema({
        subjectTypes: ["user"],
        objectTypes: ["document", "folder", "team", "org"],
        relations: {
          owner: { type: "direct" },
          viewer: { type: "direct" },
          member: { type: "group" },
          orgMember: { type: "group" },
          folderParent: { type: "hierarchy" },
          orgParent: { type: "hierarchy" },
        },
        actionToRelations: {
          view: ["viewer", "owner", "member", "orgMember"],
        },
        fieldLevelObjects: ["document"],
      }),
    );
  });
});

describe("schema names shared with Object.prototype", () => {
  const who = { type: "user", id: "u" } as const;
  const onWhat = { type: "document", id: "d" } as const;

  for (const name of ["constructor", "toString", "__proto__"]) {
    it(`rejects undeclared ${name} in schema references and writes, and denies checks`, async () => {
      const schema = defineSchema({
        relations: { viewer: { type: "direct" } },
        actionToRelations: { read: ["viewer"] },
      });
      const unknown = name as never;
      assert.throws(
        () =>
          defineSchema({ ...schema, actionToRelations: { read: [unknown] } }),
        SchemaError,
      );
      assert.throws(
        () =>
          defineSchema({
            ...schema,
            hierarchyPropagation: { read: [unknown] },
          }),
        SchemaError,
      );
      assert.throws(
        () =>
          defineSchema({
            ...schema,
            hierarchyPropagation: { [name]: ["read"] } as never,
          }),
        SchemaError,
      );
      assert.throws(
        () => withRoleScaffold(schema, { grantable: [unknown] }),
        SchemaError,
      );
      const authz = new AuthSystem({
        schema,
        storage: new InMemoryStorageAdapter(),
      });
      const grant = { who, toBe: unknown, onWhat };
      await assert.rejects(authz.allow(grant), SchemaError);
      await assert.rejects(authz.allowMany([grant]), SchemaError);
      const query = { who, canThey: unknown, onWhat };
      assert.equal(await authz.check(query), false);
      assert.equal((await authz.explain(query)).allowed, false);
    });
  }

  it("uses explicitly declared names and preserves a generated __proto__ relation", async () => {
    const schema = withRoleScaffold(
      defineSchema({
        relations: { toString: { type: "direct" } },
        actionToRelations: { constructor: ["toString"], proto__: ["toString"] },
      }),
      { grantable: ["proto__"], capPrefix: "__" },
    );
    assert.equal(Object.hasOwn(schema.relations, "__proto__"), true);
    const authz = new AuthSystem({
      schema,
      storage: new InMemoryStorageAdapter(),
    });
    await authz.allow({ who, toBe: "toString", onWhat });
    assert.equal(
      await authz.check({ who, canThey: "constructor", onWhat }),
      true,
    );
  });
});
