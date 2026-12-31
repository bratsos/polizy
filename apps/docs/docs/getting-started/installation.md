---
title: Installation
sidebar_position: 2
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Installation

Use Node.js `22.11.0` or later. The package supports ES modules and CommonJS and includes TypeScript declarations.

## Install the Package

Install `polizy` using your package manager of choice:

<Tabs>
  <TabItem value="npm" label="npm" default>

```bash
npm install polizy
```

  </TabItem>
  <TabItem value="pnpm" label="pnpm">

```bash
pnpm add polizy
```

  </TabItem>
  <TabItem value="yarn" label="yarn">

```bash
yarn add polizy
```

  </TabItem>
</Tabs>

## Pick a Storage Adapter

The storage adapter holds relationship tuples. Use `InMemoryStorageAdapter` for the quickstart, tests and experiments. Its data lives only for the lifetime of the adapter.

```typescript
import { InMemoryStorageAdapter } from "polizy";

const storage = new InMemoryStorageAdapter();
```

For persistent data, [choose a storage adapter](../storage/overview.md). The [Prisma guide](../storage/prisma.md) covers `@prisma/client` for Prisma 6 and 7 and `@prisma/orm-postgres` for Prisma 8.

## Verify Your Installation

Run this command from your project directory. It should print `function`.

```bash
node --input-type=module -e 'import { defineSchema } from "polizy"; console.log(typeof defineSchema)'
```

[Run the quickstart](./quickstart.md) to create and check your first grants.
