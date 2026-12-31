import assert from "node:assert/strict";
import { it } from "node:test";
import { isConditionValid } from "./conditions.ts";
import { PrismaAdapter } from "./polizy.prisma.storage.ts";

it("keeps malformed JSON restrictions fail-closed on both Prisma read paths", async () => {
  const rows = [
    null,
    {},
    { attributes: {} },
    { attributes: "bad" },
    { validUntil: null },
    { validSince: false },
    { validSince: [] },
    false,
  ].map((condition, i) => ({
    id: String(i),
    subjectType: "user",
    subjectId: "u",
    objectType: "doc",
    objectId: "d",
    relation: "viewer",
    condition,
  }));
  for (const client of [
    {
      polizyTuple: { findMany: async () => rows },
      $transaction: async () => {},
    },
    {
      orm: {
        public: {
          PolizyTuple: {
            where: () => ({
              orderBy: () => ({ select: () => ({ all: async () => rows }) }),
            }),
          },
        },
      },
      invalidated: false,
    },
  ]) {
    const tuples = await PrismaAdapter(client as any).findTuples({});
    assert.deepEqual(
      tuples.map((t) => isConditionValid(t.condition)),
      [true, true, false, false, false, false, false, false],
    );
  }
});
