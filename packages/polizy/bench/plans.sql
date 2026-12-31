-- PostgreSQL. Run via psql -X -v ON_ERROR_STOP=1 -f plans.sql against a
-- disposable database. Only temporary fixtures are touched, including DELETE.
BEGIN;
CREATE TEMP TABLE grants (
  id text PRIMARY KEY,
  "subjectType" text NOT NULL, "subjectId" text NOT NULL,
  relation text NOT NULL,
  "objectType" text NOT NULL, "objectId" text NOT NULL,
  condition jsonb,
  UNIQUE ("subjectType", "subjectId", relation, "objectType", "objectId")
);
CREATE INDEX reverse_lookup ON grants ("objectType", "objectId", relation);
CREATE INDEX legacy_subject ON grants ("subjectType", "subjectId", relation);
CREATE TEMP TABLE roles (
  id text PRIMARY KEY, tenant text NOT NULL, key text NOT NULL,
  label text, actions jsonb NOT NULL, UNIQUE (tenant, key)
);
INSERT INTO grants
SELECT md5(i::text), 'user', (i % 5000)::text,
       CASE WHEN i % 100 = 0 THEN 'member' ELSE 'viewer' END,
       CASE WHEN i % 100 = 0 THEN 'group' ELSE 'doc' END,
       (i / 10)::text, null
FROM generate_series(1,100000) AS i;
INSERT INTO roles
SELECT i::text, (i / 10)::text, (i % 10)::text, NULL, '[]'::jsonb
FROM generate_series(1,10000) AS i;
ANALYZE grants;
ANALYZE roles;

-- Before and after changing only the secondary indexes on identical rows.
PREPARE page AS SELECT * FROM grants WHERE relation='member' ORDER BY id LIMIT 25;
PREPARE wildcard AS SELECT * FROM grants WHERE relation='member' ORDER BY id;
PREPARE membership AS SELECT * FROM grants
  WHERE "subjectType"='user' AND "subjectId" IN ('13','100') AND relation='member' ORDER BY id;
EXPLAIN (ANALYZE,BUFFERS,TIMING OFF) EXECUTE page;
EXPLAIN (ANALYZE,BUFFERS,TIMING OFF) EXECUTE wildcard;
EXPLAIN (ANALYZE,BUFFERS,TIMING OFF) EXECUTE membership;
DROP INDEX pg_temp.legacy_subject;
CREATE INDEX relation_page ON grants (relation, id);
EXPLAIN (ANALYZE,BUFFERS,TIMING OFF) EXECUTE page;
EXPLAIN (ANALYZE,BUFFERS,TIMING OFF) EXECUTE wildcard;
EXPLAIN (ANALYZE,BUFFERS,TIMING OFF) EXECUTE membership;
DEALLOCATE page;
DEALLOCATE wildcard;
DEALLOCATE membership;

-- Object batches, raw endpoint projections and the two-sided cleanup path.
EXPLAIN (ANALYZE,BUFFERS,TIMING OFF) SELECT * FROM grants
  WHERE "objectType"='doc' AND "objectId" IN ('51','200','300','401')
    AND relation IN ('viewer','owner') ORDER BY id;
EXPLAIN (ANALYZE,BUFFERS,TIMING OFF) SELECT "objectType", "objectId" FROM grants
  WHERE "subjectType"='user' AND "subjectId"='13' AND relation='viewer';
EXPLAIN (ANALYZE,BUFFERS,TIMING OFF) SELECT "subjectType", "subjectId" FROM grants
  WHERE "objectType"='doc' AND "objectId"='200' AND relation='viewer';
EXPLAIN (ANALYZE,BUFFERS,TIMING OFF) DELETE FROM grants
  WHERE ("objectType"='doc' AND "objectId"='200') OR ("subjectType"='doc' AND "subjectId"='200');
EXPLAIN (ANALYZE,BUFFERS,TIMING OFF) SELECT tenant,key,label,actions FROM roles
  WHERE tenant='50' ORDER BY key;
EXPLAIN (ANALYZE,BUFFERS,TIMING OFF) SELECT tenant,key,label,actions FROM roles
  WHERE tenant='50' AND key='3';
ROLLBACK;
