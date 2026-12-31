---
title: Public API and contracts
sidebar_position: 4
---

# Public API and contracts

Use the package entry points to import documented functions and types.

| Entry point | When to use it |
| --- | --- |
| `polizy` | Define a schema, create an `AuthSystem`, manage roles and check access. |
| `polizy/prisma-storage` | Connect a Prisma client or transaction to the tuple store and role catalog. |
| `polizy/storage-tests` | Run the shared adapter contract tests with `node:test`. |

## Authorization decisions and explanations

Use `check` for one decision and `checkMany` for a batch. The results of `checkMany` follow the input order.

For diagnostics, `explain` returns `{ allowed, via }`. A denial has `via: null`. A successful explanation shows one granting path. Direct, wildcard, group and hierarchy nodes include a `tuple`. A field node points to the base object and the rest of the path through `via`.

Several paths can grant the same permission. Avoid depending on which path is selected or persisting it as proof of future access. See [Listing and Debugging](../guides/listing-and-debugging.md).

## Storage adapters

Implement the full [storage contract](../storage/adapter-reference.md), including filter semantics, stable pagination and ordered write results. The resolver can issue different combinations of reads depending on the schema, data and adapter capabilities.

Run the [shared adapter tests](../storage/custom-adapter.md#testing-your-adapter). Measure statement counts and returned rows separately on representative data using the [performance guide](../performance/overview.md).
