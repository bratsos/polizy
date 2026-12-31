/** Count SQL calls and returned tuples separately from the timing suite.
 * Uses default live reads. Seed statements and transactions are excluded. */
import { bootDb, generate, handlesFor, makeAuthz } from "../src/authz/db.ts";

const db = await bootDb();
const query = db.query.bind(db);
let statements = 0;
let rows = 0;
db.query = async <T>(...args: Parameters<typeof query>) => {
  statements++;
  const result = await query<T>(...args);
  rows += result.rows.length;
  return result;
};

const results = [];
try {
  for (const scale of ["small", "medium", "large"] as const) {
    const tuples = await generate(db, scale);
    const authz = makeAuthz(db, "deny");
    const h = handlesFor(scale);
    const operations = {
      checkAllow: () => authz.check(h.checkAllow),
      checkDeny: () => authz.check(h.checkDeny),
      checkMany: async () =>
        (await authz.checkMany(h.batch)).filter(Boolean).length,
      listSubjects: async () =>
        (await authz.listSubjects({ canThey: "view", onWhat: h.listDoc }))
          .length,
      listAccessibleObjects: async () =>
        (
          await authz.listAccessibleObjects({
            who: h.listUser,
            ofType: "document",
          })
        ).accessible.length,
      explain: async () => (await authz.explain(h.checkAllow)).allowed,
    };
    for (const [operation, run] of Object.entries(operations)) {
      statements = rows = 0;
      const result = await run();
      results.push({ scale, tuples, operation, result, statements, rows });
    }
  }
  console.table(results);
} finally {
  await db.close();
}
