import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { SchemaError } from "../errors.ts";
import { InMemoryStorageAdapter } from "../polizy.in-memory.storage.ts";
import { AuthSystem } from "../polizy.ts";
import { InMemoryRoleCatalog, RoleRegistry } from "../role-registry.ts";
import { withRoleScaffold } from "../role-scaffold.ts";
import type { SchemaObjectTypes, SchemaSubjectTypes } from "../types.ts";
import { defineSchema, everyone } from "../types.ts";

// A tour-operator workspace, modeled after the permissions-matrix UI:
// permission ROWS are the fixed, typed action vocabulary; role COLUMNS are data.
const base = defineSchema({
  subjectTypes: ["user"],
  objectTypes: ["workspace", "booking"],
  relations: {
    owner: { type: "direct" },
    member: { type: "group" },
    parent: { type: "hierarchy" },
  },
  actionToRelations: {
    view_bookings: ["owner"],
    edit_bookings: ["owner"],
    issue_refunds: ["owner"],
    view_finances: ["owner"],
    manage_pricing: ["owner"],
    manage_settings: ["owner"],
  },
  hierarchyPropagation: {
    view_bookings: ["view_bookings"],
    edit_bookings: ["edit_bookings"],
    issue_refunds: ["issue_refunds"],
    view_finances: ["view_finances"],
    manage_pricing: ["manage_pricing"],
    manage_settings: ["manage_settings"],
  },
});

const schema = withRoleScaffold(base, {
  grantable: [
    "view_bookings",
    "edit_bookings",
    "issue_refunds",
    "view_finances",
    "manage_pricing",
    "manage_settings",
  ],
});

type Subj = SchemaSubjectTypes<typeof schema>;
type Obj = SchemaObjectTypes<typeof schema>;

const W = { type: "workspace", id: "acme" } as const;
const alice = { type: "user", id: "alice" } as const;

describe("RoleRegistry", () => {
  let authz: AuthSystem<typeof schema>;
  let roles: RoleRegistry<typeof schema>;

  beforeEach(async () => {
    authz = new AuthSystem({
      storage: new InMemoryStorageAdapter<Subj, Obj>(),
      schema,
      defaultGroupRelation: "member",
    });
    roles = new RoleRegistry(authz, schema, {
      catalog: new InMemoryRoleCatalog(),
    });
    // booking belongs to the workspace, so workspace-scoped caps reach it.
    await authz.setParent({
      child: { type: "booking", id: "b1" },
      parent: W,
    });
  });

  it("avoids rewriting unchanged catalog actions on idempotent toggles", async (t) => {
    const catalog = new InMemoryRoleCatalog();
    const registry = new RoleRegistry(authz, schema, { catalog });
    const role = await registry.defineRole({
      tenant: W,
      name: "ops",
      can: ["edit_bookings"],
    });
    const upsert = t.mock.method(catalog, "upsert");
    await registry.grantToRole(role, "edit_bookings");
    await registry.revokeFromRole(role, "view_bookings");
    assert.equal(upsert.mock.callCount(), 0);
    await registry.revokeFromRole(role, "edit_bookings");
    assert.equal(upsert.mock.callCount(), 1);
  });

  it("requires a scaffolded schema", () => {
    assert.throws(
      () =>
        new RoleRegistry(authz as unknown as AuthSystem<never>, base as never),
      SchemaError,
    );
  });

  it("defines a role, assigns a user, and the check resolves", async () => {
    const billing = await roles.defineRole({
      tenant: W,
      name: "billing_manager",
      can: ["view_bookings", "view_finances", "issue_refunds"],
    });
    await roles.assignRole(alice, billing);

    assert.equal(
      await authz.check({
        who: alice,
        canThey: "issue_refunds",
        onWhat: { type: "booking", id: "b1" },
      }),
      true,
    );
    // A capability the role does not have is denied (fail-closed).
    assert.equal(
      await authz.check({
        who: alice,
        canThey: "manage_settings",
        onWhat: W,
      }),
      false,
    );
  });

  it("toggles a permission cell on and off (grant/revoke)", async () => {
    const ops = await roles.defineRole({ tenant: W, name: "ops", can: [] });
    await roles.assignRole(alice, ops);

    const can = () =>
      authz.check({ who: alice, canThey: "edit_bookings", onWhat: W });

    assert.equal(await can(), false);
    await roles.grantToRole(ops, "edit_bookings"); // cell ON
    assert.equal(await can(), true);
    await roles.revokeFromRole(ops, "edit_bookings"); // cell OFF
    assert.equal(await can(), false);
  });

  it("getRolePermissions reflects the granted capabilities", async () => {
    const ops = await roles.defineRole({
      tenant: W,
      name: "ops",
      can: ["view_bookings", "edit_bookings"],
    });
    const perms = (await roles.getRolePermissions(ops)).sort();
    assert.deepEqual(perms, ["edit_bookings", "view_bookings"]);
  });

  it("listRoleMembers returns assigned subjects", async () => {
    const ops = await roles.defineRole({ tenant: W, name: "ops", can: [] });
    await roles.assignRole(alice, ops);
    await roles.assignRole({ type: "user", id: "bob" }, ops);
    const members = (await roles.listRoleMembers(ops))
      .map((m) => `${m.type}:${m.id}`)
      .sort();
    assert.deepEqual(members, ["user:alice", "user:bob"]);
  });

  it("serializes assignment and deletion across registries sharing a catalog", async () => {
    const catalog = new InMemoryRoleCatalog();
    const writer = new RoleRegistry(authz, schema, { catalog });
    const remover = new RoleRegistry(authz, schema, { catalog });
    const args = { tenant: W, name: "ops", can: ["view_bookings"] as const };
    const role = await writer.defineRole(args);
    const read = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const get = catalog.get.bind(catalog);
    catalog.get = async (tenant, key) => {
      const record = await get(tenant, key);
      read.resolve();
      await resume.promise;
      return record;
    };
    const assignment = writer.assignRole(alice, role);
    await read.promise;
    const deletion = remover.deleteRole(role);
    await new Promise((resolve) => setImmediate(resolve));
    resume.resolve();
    await assignment;
    assert.deepEqual(await deletion, { caps: 1, members: 1 });
    await assert.rejects(writer.assignRole(alice, role), SchemaError);
    await writer.defineRole(args);
    assert.deepEqual(await writer.listRoleMembers(role), []);
    assert.equal(
      await authz.check({ who: alice, onWhat: W, canThey: "view_bookings" }),
      false,
    );
  });

  it("deleteRole cascades caps and memberships", async () => {
    const ops = await roles.defineRole({
      tenant: W,
      name: "ops",
      can: ["view_bookings"],
    });
    await roles.assignRole(alice, ops);
    assert.equal(
      await authz.check({ who: alice, canThey: "view_bookings", onWhat: W }),
      true,
    );

    const { caps, members } = await roles.deleteRole(ops);
    assert.equal(caps, 1);
    assert.equal(members, 1);
    assert.equal(
      await authz.check({ who: alice, canThey: "view_bookings", onWhat: W }),
      false,
    );
    assert.deepEqual(await roles.listRoles(W), []);
  });

  it("shows only tenant grants even when the only remaining cap is on a resource", async () => {
    const booking = { type: "booking", id: "b1" } as const;
    const role = await roles.defineRole({
      tenant: W,
      name: "ops",
      can: ["view_bookings"],
      on: booking,
    });
    assert.deepEqual((await roles.listRoles(W))[0]?.can, []);
    await roles.grantToRole(role, "edit_bookings");
    assert.deepEqual((await roles.listRoles(W))[0]?.can, ["edit_bookings"]);
    await roles.revokeFromRole(role, "edit_bookings");
    assert.deepEqual((await roles.listRoles(W))[0]?.can, []);
    assert.deepEqual(await roles.getRolePermissions(role), ["view_bookings"]);
  });

  it("listRoles / permissionMatrix back the UI grid", async () => {
    await roles.defineRole({
      tenant: W,
      name: "ops",
      label: "Ops",
      can: ["view_bookings", "edit_bookings"],
    });
    await roles.defineRole({
      tenant: W,
      name: "finance",
      label: "Finance",
      can: ["view_finances"],
    });

    const list = (await roles.listRoles(W)).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    assert.deepEqual(
      list.map((r) => ({ name: r.name, label: r.label })),
      [
        { name: "finance", label: "Finance" },
        { name: "ops", label: "Ops" },
      ],
    );

    const matrix = await roles.permissionMatrix(W);
    assert.equal(matrix.permissions.length, 6); // all six grantable rows
    const ops = matrix.roles.find((r) => r.name === "ops");
    assert.ok(ops);
    assert.deepEqual([...ops.can].sort(), ["edit_bookings", "view_bookings"]);
  });

  it("isolates roles per tenant (same name, different permissions)", async () => {
    const G = { type: "workspace", id: "globex" } as const;
    const acmeOps = await roles.defineRole({
      tenant: W,
      name: "ops",
      can: ["view_bookings", "edit_bookings"],
    });
    const globexOps = await roles.defineRole({
      tenant: G,
      name: "ops",
      can: ["view_bookings"], // globex's "ops" is weaker
    });
    assert.notEqual(acmeOps.id, globexOps.id);

    await roles.assignRole(alice, globexOps);
    // alice (globex ops) can view in globex but NOT edit, and nothing in acme.
    assert.equal(
      await authz.check({ who: alice, canThey: "view_bookings", onWhat: G }),
      true,
    );
    assert.equal(
      await authz.check({ who: alice, canThey: "edit_bookings", onWhat: G }),
      false,
    );
    assert.equal(
      await authz.check({ who: alice, canThey: "view_bookings", onWhat: W }),
      false,
    );
  });

  it("supports wildcard role assignment (everyone gets the role)", async () => {
    const guide = await roles.defineRole({
      tenant: W,
      name: "guide",
      can: ["view_bookings"],
    });
    await roles.assignRole(everyone("user"), guide);
    assert.equal(
      await authz.check({
        who: { type: "user", id: "newcomer" },
        canThey: "view_bookings",
        onWhat: W,
      }),
      true,
    );
  });

  it("supports time-boxed role assignment", async () => {
    const ops = await roles.defineRole({
      tenant: W,
      name: "ops",
      can: ["view_bookings"],
    });
    await roles.assignRole(alice, ops, {
      validUntil: new Date(Date.now() - 1000), // already expired
    });
    assert.equal(
      await authz.check({ who: alice, canThey: "view_bookings", onWhat: W }),
      false,
    );
  });

  it("assignRole throws for an unknown role when a catalog is configured", async () => {
    const ghost = roles.roleRef(W, "ghost");
    await assert.rejects(() => roles.assignRole(alice, ghost), SchemaError);
  });

  it("rejects role names containing the id separator", () => {
    assert.throws(() => roles.roleRef(W, "a/b"), SchemaError);
    assert.throws(() => roles.roleRef(W, ""), SchemaError);
  });

  it("does not leak role objects into listSubjects", async () => {
    const ops = await roles.defineRole({
      tenant: W,
      name: "ops",
      can: ["view_bookings"],
    });
    await roles.assignRole(alice, ops);
    const subjects = await authz.listSubjects({
      canThey: "view_bookings",
      onWhat: W,
    });
    const keys = subjects.map((s) => `${s.type}:${s.id}`);
    assert.ok(keys.includes("user:alice"));
    assert.ok(!keys.some((k) => k.startsWith("role:")));
  });

  it("rejects tenant ids containing '/' in roleRef and defineRole", async () => {
    const badTenant = { type: "workspace", id: "a/b" } as const;
    assert.throws(() => roles.roleRef(badTenant, "ops"), SchemaError);
    await assert.rejects(
      () =>
        roles.defineRole({
          tenant: badTenant,
          name: "ops",
          can: ["view_bookings"],
        }),
      SchemaError,
    );
  });

  it("ensures tenants 'a' and 'ab' remain isolated in permissionMatrix", async () => {
    const tenantA = { type: "workspace", id: "a" } as const;
    const tenantAB = { type: "workspace", id: "ab" } as const;

    await roles.defineRole({
      tenant: tenantA,
      name: "ops",
      can: ["view_bookings"],
    });

    await roles.defineRole({
      tenant: tenantAB,
      name: "ops",
      can: ["view_finances"],
    });

    const matrixA = await roles.permissionMatrix(tenantA);
    const matrixAB = await roles.permissionMatrix(tenantAB);

    const opsA = matrixA.roles.find((r) => r.name === "ops");
    const opsAB = matrixAB.roles.find((r) => r.name === "ops");

    assert.ok(opsA);
    assert.ok(opsAB);

    assert.deepEqual([...opsA.can].sort(), ["view_bookings"]);
    assert.deepEqual([...opsAB.can].sort(), ["view_finances"]);
  });
});

it("keeps tenant types containing separators distinct from compound ids", async () => {
  const scoped = withRoleScaffold(
    defineSchema({
      subjectTypes: ["user"],
      objectTypes: ["a", "a:b"],
      relations: { viewer: { type: "direct" } },
      actionToRelations: { read: ["viewer"] },
    }),
    { grantable: ["read"] },
  );
  const authz = new AuthSystem({
    schema: scoped,
    storage: new InMemoryStorageAdapter(),
  });
  const roles = new RoleRegistry(authz, scoped, {
    catalog: new InMemoryRoleCatalog(),
  });
  const first = { type: "a", id: "b:c" } as const;
  const second = { type: "a:b", id: "c" } as const;
  const a = await roles.defineRole({
    tenant: first,
    name: "ops",
    can: ["read"],
  });
  const b = await roles.defineRole({ tenant: second, name: "ops", can: [] });
  assert.equal(a.id, "a:b:c/ops");
  assert.notEqual(a.id, b.id);
  await roles.assignRole(alice, b);
  assert.equal(
    await authz.check({ who: alice, onWhat: first, canThey: "read" }),
    false,
  );
  await roles.deleteRole(b);
  assert.equal((await roles.listRoles(first)).length, 1);
  assert.deepEqual(await roles.getRolePermissions(a), ["read"]);
});
