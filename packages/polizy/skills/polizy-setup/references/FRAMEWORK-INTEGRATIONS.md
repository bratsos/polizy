# Framework Integrations

Reuse one root `authz` and database pool per process. For uncommitted data or transaction-local tenant isolation, build an `authz` with `PrismaStorageAdapter(tx)` inside the transaction callback. Keep that instance inside the callback. Use `new InMemoryStorageAdapter()` from `polizy` for tests.

The client initialization below uses Prisma 6. See [Prisma setup](PRISMA-SETUP.md) for the required `PolizyTuple` model and client configuration for Prisma 6, 7 or 8. Keep middleware actions typed as `TypedAction<typeof schema>` or a literal union.

## Express.js

### Middleware Setup

```typescript
// auth.ts
import { defineSchema, AuthSystem } from "polizy";
import { PrismaStorageAdapter } from "polizy/prisma-storage";
import { PrismaClient } from "@prisma/client";

export const schema = defineSchema({
  relations: {
    owner: { type: "direct" },
    editor: { type: "direct" },
    viewer: { type: "direct" },
  },
  actionToRelations: {
    delete: ["owner"],
    edit: ["owner", "editor"],
    view: ["owner", "editor", "viewer"],
  },
});

const prisma = new PrismaClient();
export const authz = new AuthSystem({
  storage: PrismaStorageAdapter(prisma),
  schema,
});
```

### Authorization Middleware

```typescript
// middleware/authorize.ts
import { Request, Response, NextFunction } from "express";
import { authz } from "../auth";

export function authorize(action: "view" | "edit" | "delete", getObject: (req: Request) => { type: string; id: string }) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const object = getObject(req);
    const allowed = await authz.check({
      who: { type: "user", id: userId },
      canThey: action,
      onWhat: object,
    });

    if (!allowed) {
      return res.status(403).json({ error: "Forbidden" });
    }

    next();
  };
}
```

### Route Usage

```typescript
// routes/documents.ts
import { Router } from "express";
import { authorize } from "../middleware/authorize";

const router = Router();

router.get(
  "/documents/:id",
  authorize("view", (req) => ({ type: "document", id: req.params.id })),
  async (req, res) => {
    const doc = await getDocument(req.params.id);
    res.json(doc);
  }
);

router.put(
  "/documents/:id",
  authorize("edit", (req) => ({ type: "document", id: req.params.id })),
  async (req, res) => {
    const doc = await updateDocument(req.params.id, req.body);
    res.json(doc);
  }
);

router.delete(
  "/documents/:id",
  authorize("delete", (req) => ({ type: "document", id: req.params.id })),
  async (req, res) => {
    await deleteDocument(req.params.id);
    res.status(204).send();
  }
);
```

---

## Next.js (App Router)

### Auth Module

```typescript
// lib/auth.ts
import { defineSchema, AuthSystem } from "polizy";
import { PrismaStorageAdapter } from "polizy/prisma-storage";
import { prisma } from "./prisma";

const schema = defineSchema({
  relations: {
    owner: { type: "direct" },
    editor: { type: "direct" },
    viewer: { type: "direct" },
    member: { type: "group" },
  },
  actionToRelations: {
    delete: ["owner"],
    edit: ["owner", "editor"],
    view: ["owner", "editor", "viewer"],
  },
});

export const authz = new AuthSystem({
  storage: PrismaStorageAdapter(prisma),
  schema,
});
```

### Server Action

```typescript
// app/documents/actions.ts
"use server";

import { authz } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getCurrentUser } from "@/lib/session";

export async function updateDocument(docId: string, content: string) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Unauthorized");

  const allowed = await authz.check({
    who: { type: "user", id: user.id },
    canThey: "edit",
    onWhat: { type: "document", id: docId },
  });

  if (!allowed) throw new Error("Forbidden");

  return await prisma.document.update({
    where: { id: docId },
    data: { content },
  });
}
```

### API Route

```typescript
// app/api/documents/[id]/route.ts
import { NextRequest, NextResponse } from "next/server";
import { authz } from "@/lib/auth";
import { getCurrentUser } from "@/lib/session";

export async function GET(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const allowed = await authz.check({
    who: { type: "user", id: user.id },
    canThey: "view",
    onWhat: { type: "document", id: params.id },
  });

  if (!allowed) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const doc = await getDocument(params.id);
  return NextResponse.json(doc);
}
```

### Batch the permissions in the server loader

Keep the database client server-side. Avoid an effect per row and an HTTP call per button. Fetch a bounded, tenant-scoped page, check it once, and pass only visible fields and flags to the component.

```typescript
const actions = ["view", "edit", "delete"] as const;
const flags = await authz.checkMany(
  rows.flatMap(({ id }) => actions.map(canThey => ({
    who, canThey, onWhat: { type: "document" as const, id }, context,
  }))),
);

const visible = rows.flatMap(({ id, title }, i) => {
  const offset = i * actions.length;
  return flags[offset]
    ? [{ id, title, canEdit: flags[offset + 1], canDelete: flags[offset + 2] }]
    : [];
});
```

Recheck the action in the mutation handler. Keep `withReadScope` local to a request when mixing operations and reopen it after writes. For pagination, advance the cursor past the last candidate examined, including denied rows. See [the performance playbook](../../polizy-storage/references/PERFORMANCE.md).

---

## React Router v7

### Loader Authorization

```typescript
// routes/document.tsx
import { data, LoaderFunctionArgs } from "react-router";
import { authz } from "~/lib/auth";
import { getSession } from "~/lib/session.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const session = await getSession(request);
  if (!session.userId) {
    throw data({ error: "Unauthorized" }, { status: 401 });
  }

  const allowed = await authz.check({
    who: { type: "user", id: session.userId },
    canThey: "view",
    onWhat: { type: "document", id: params.id! },
  });

  if (!allowed) {
    throw data({ error: "Forbidden" }, { status: 403 });
  }

  const document = await getDocument(params.id!);
  return { document };
}
```

### Action Authorization

```typescript
// routes/document.tsx
export async function action({ request, params }: ActionFunctionArgs) {
  const session = await getSession(request);
  if (!session.userId) {
    throw data({ error: "Unauthorized" }, { status: 401 });
  }

  const allowed = await authz.check({
    who: { type: "user", id: session.userId },
    canThey: "edit",
    onWhat: { type: "document", id: params.id! },
  });

  if (!allowed) {
    throw data({ error: "Forbidden" }, { status: 403 });
  }

  const formData = await request.formData();
  await updateDocument(params.id!, Object.fromEntries(formData));
  return { success: true };
}
```

---

## Fastify

```typescript
import Fastify from "fastify";
import { authz } from "./auth";

const fastify = Fastify();

// Decorator for authorization
fastify.decorateRequest("authorize", async function (action: "view" | "edit" | "delete", object: { type: string; id: string }) {
  const userId = this.user?.id;
  if (!userId) return false;

  return authz.check({
    who: { type: "user", id: userId },
    canThey: action,
    onWhat: object,
  });
});

// Route with authorization
fastify.get("/documents/:id", async (request, reply) => {
  const { id } = request.params as { id: string };

  const allowed = await request.authorize("view", { type: "document", id });
  if (!allowed) {
    return reply.status(403).send({ error: "Forbidden" });
  }

  const doc = await getDocument(id);
  return doc;
});
```

---

## tRPC

```typescript
// server/trpc.ts
import { initTRPC, TRPCError } from "@trpc/server";
import { authz } from "./auth";

const t = initTRPC.context<Context>().create();

export const authorizedProcedure = t.procedure.use(async ({ ctx, next, input }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED" });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

// router/documents.ts
export const documentRouter = t.router({
  get: authorizedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      const allowed = await authz.check({
        who: { type: "user", id: ctx.user.id },
        canThey: "view",
        onWhat: { type: "document", id: input.id },
      });

      if (!allowed) {
        throw new TRPCError({ code: "FORBIDDEN" });
      }

      return getDocument(input.id);
    }),
});
```

---

## Tips for these integrations

- **`checkOrThrow` trims the boilerplate.** The handlers above all follow
  "`check` then throw on `false`". You can collapse that to a single call:
  `await authz.checkOrThrow({ who, canThey, onWhat })` throws
  `NotAuthorizedError` when denied — catch it in an error filter / middleware
  and map it to a 403.
- **Batch with `checkMany`** when a handler renders a list (e.g. which rows the
  user may edit): `const flags = await authz.checkMany(rows.map(r => ({ who, canThey: "edit", onWhat: { type: "document", id: r.id } })))` avoids an N+1
  loop of checks.
- **Handle traversal limits.** By default `check` throws `MaxDepthExceededError` when traversal exceeds `defaultCheckDepth` (20). Log the error without exposing private tuple data. Only configure `maxDepthBehavior: "deny"` if the application can treat an over-depth path as denied.

For richer authorization scenarios (teams, folder inheritance, temporary access,
field-level permissions), see **[polizy-patterns](../../polizy-patterns/SKILL.md)**.
