import assert from "node:assert/strict";
import { it } from "node:test";
import { isConditionValid } from "../packages/polizy/src/conditions.ts";
import { reviveCondition as app } from "./app1/app/lib/pglite-adapter.ts";
import { reviveCondition as matrix } from "./permissions-matrix/src/authz/pglite-adapter.ts";
import { reviveCondition as scale } from "./scale-benchmark/src/authz/pglite-adapter.ts";

it("preserves invalid restrictions in each example's stored JSON", () => {
  for (const decode of [app, matrix, scale]) {
    assert.equal(decode(null), undefined);
    assert.equal(isConditionValid(decode({})), true);
    for (const raw of [
      { attributes: {} },
      { attributes: "bad" },
      { validUntil: null },
      { validSince: false },
    ]) {
      assert.equal(isConditionValid(decode(raw)), false);
    }
  }
});
