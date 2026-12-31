---
title: Using the Skills
sidebar_position: 3
---

# Using the Skills

The `polizy` skill directs agents to the guide that fits your task. If your agent does not select a skill automatically, name it in your prompt.

## Choosing a skill

| Example request | Skill | What to check |
| :--- | :--- | :--- |
| *"add polizy to my app"* or *"initialize the authorization system"* | `polizy-setup` | `polizy-setup` contains the step-by-step onboarding guide, Prisma or InMemory setup, and initial `AuthSystem` instantiation. |
| *"design a permissions schema for docs and teams"* or *"define our relations and actions"* | `polizy-schema` | `polizy-schema` outlines direct, group, and hierarchy relations, actions, action mappings, and propagation. |
| *"make files inherit folder permissions"* or *"give a team access to a project"* | `polizy-patterns` | `polizy-patterns` is loaded for complex scenarios like nested structures, temporary access, and revocation. |
| *"set up Prisma storage"* or *"configure the SQL adapter"* | `polizy-storage` | `polizy-storage` guides database setup, indexes, and performance tuning for specific storage adapters. |
| *"reduce permission queries on our document grid"* | `polizy-storage` | Use the bundled `references/PERFORMANCE.md` to inspect query counts, row volume, batching, preload and index choices. |
| *"my check returns false unexpectedly"* or *"debug this failed check"* | `polizy-troubleshooting` | `polizy-troubleshooting` traces the check algorithm, evaluates rules, and highlights common anti-patterns. |

## Tips for Getting the Best Results

To get the most out of your polizy-equipped agent, keep these tips in mind:

:::tip[Use Domain Terminology]

Use standard polizy vocabulary in your prompts (such as "schema", "relations", "actions", "tuples", and "adapters"). This helps the agent's router match the right skill immediately.

:::

:::note[Context Matters]

If a check isn't working as expected, provide a minimal schema and anonymized examples of the relevant tuples. This allows the `polizy-troubleshooting` skill to trace the exact resolution path.

:::

For further details on how to build specific authorization designs yourself, explore the **[Guides Overview](../guides/overview.md)**.
