---
"polizy": minor
---

Batch graph and permission reads through an optional `findTuplesBatch` storage method. Allow multiple relations in raw `listTuples` filters. Reduce repeated hierarchy, role catalog and pagination work, use copy-on-write in-memory snapshots and batch writes on supported Prisma clients. The bundled `skills/polizy/migrations/migrate-0.8-to-0.9.md` guide covers adapter wrappers, Prisma extensions, transaction checks and optional indexes.
