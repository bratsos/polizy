# Time-Limited Access Pattern

Grant temporary permissions that automatically expire or start at a future date.

## When to Use

- Contractor access with end date
- Trial periods
- Scheduled access (starts in future)
- Project-based permissions with deadlines
- Temporary elevated privileges

## How It Works

Tuples can have a `condition` with time constraints:

```typescript
await authz.allow({
  who: { type: "user", id: "contractor" },
  toBe: "editor",
  onWhat: { type: "project", id: "project1" },
  when: {
    validSince: new Date("2026-01-01"),   // Starts
    validUntil: new Date("2026-03-31")    // Ends
  }
});
```

During `check()`, polizy evaluates:
- If `validSince` is set and current time is before it → permission not yet active
- If `validUntil` is set and current time is at or after it → permission expired
- Both must be satisfied for permission to be valid

> **`allow()` is idempotent on `(subject, relation, object)`.** Re-granting
> the same triple with `when` **replaces** the entire condition. Omitting `when` preserves it.
> So a *standing* grant and a *temporary* grant cannot coexist on the same triple
> if they differ only by condition — model them as **distinct relations**
> (e.g. `viewer` standing vs `temp_viewer` time-boxed). See
> [Standing + Temporary on the Same Resource](#standing--temporary-on-the-same-resource).

## Condition Types

### Expires On Date

```typescript
await authz.allow({
  who: contractor,
  toBe: "editor",
  onWhat: project,
  when: {
    validUntil: new Date("2026-03-31T23:59:59Z")
  }
});

// The end boundary is exclusive.
```

### Starts On Date

```typescript
await authz.allow({
  who: newHire,
  toBe: "viewer",
  onWhat: internalDocs,
  when: {
    validSince: new Date("2026-02-15T09:00:00Z")
  }
});

// Permission becomes active on Feb 15 at 9 AM
```

### Time Window

```typescript
await authz.allow({
  who: auditor,
  toBe: "viewer",
  onWhat: financialRecords,
  when: {
    validSince: new Date("2026-01-01T00:00:00Z"),
    validUntil: new Date("2026-01-31T23:59:59Z")
  }
});

// Permission only valid during January
```

### Time Window + Attribute Condition

A `when` condition can combine a time window with attribute predicates (ABAC).
All of them must pass — the time window AND every predicate, evaluated against
the `context` passed to `check()`:

```typescript
await authz.allow({
  who: contractor,
  toBe: "viewer",
  onWhat: financialRecords,
  when: {
    validUntil: new Date("2026-03-31T23:59:59Z"),
    attributes: [{ attribute: "region", operator: "eq", value: "us" }]
  }
});

// Valid only before March 31 AND when context.region === "us"
await authz.check({
  who: contractor,
  canThey: "view",
  onWhat: financialRecords,
  context: { region: "us" }
});
```

See [polizy-patterns SKILL.md, Pattern 10](../SKILL.md#pattern-10-attribute-conditions-abac)
for the full operator list.

## Common Scenarios

### Contractor with End Date

```typescript
async function grantContractorAccess(
  contractorId: string,
  projectId: string,
  endDate: Date
) {
  await authz.allow({
    who: { type: "user", id: contractorId },
    toBe: "editor",
    onWhat: { type: "project", id: projectId },
    when: {
      validUntil: endDate
    }
  });
}

// Grant 90-day access
const endDate = new Date();
endDate.setDate(endDate.getDate() + 90);
await grantContractorAccess("contractor123", "project1", endDate);
```

### Trial Period

```typescript
async function startTrial(userId: string, trialDays: number = 14) {
  const endDate = new Date();
  endDate.setDate(endDate.getDate() + trialDays);

  await authz.allow({
    who: { type: "user", id: userId },
    toBe: "viewer",
    onWhat: { type: "feature", id: "premium" },
    when: {
      validUntil: endDate
    }
  });

  return { trialEndsAt: endDate };
}
```

### Scheduled Onboarding

```typescript
async function scheduleOnboarding(userId: string, startDate: Date) {
  // Schedule access to onboarding materials
  await authz.allow({
    who: { type: "user", id: userId },
    toBe: "viewer",
    onWhat: { type: "docs", id: "onboarding" },
    when: {
      validSince: startDate
    }
  });

  // Schedule access to team resources
  await authz.allow({
    who: { type: "user", id: userId },
    toBe: "viewer",
    onWhat: { type: "project", id: "team-resources" },
    when: {
      validSince: startDate
    }
  });
}

// New hire starts Feb 15
await scheduleOnboarding("newhire123", new Date("2026-02-15T09:00:00Z"));
```

### Temporary Elevated Access

Use a **distinct relation** for the elevated grant so it never collides with any
standing grant the user has on the same resource. Map that relation in
`actionToRelations` (e.g. `manage: ["owner", "temp_admin"]`).

```typescript
async function grantEmergencyAccess(
  userId: string,
  resourceId: string,
  hours: number = 4
) {
  const endTime = new Date();
  endTime.setHours(endTime.getHours() + hours);

  await authz.allow({
    who: { type: "user", id: userId },
    toBe: "temp_admin",  // distinct, time-boxed relation (not "owner")
    onWhat: { type: "system", id: resourceId },
    when: {
      validUntil: endTime
    }
  });

  return { expiresAt: endTime };
}
```

### Project-Based Access

```typescript
async function grantProjectAccess(
  userId: string,
  projectId: string,
  projectDeadline: Date
) {
  // Access ends when project ends
  await authz.allow({
    who: { type: "user", id: userId },
    toBe: "editor",
    onWhat: { type: "project", id: projectId },
    when: {
      validUntil: projectDeadline
    }
  });
}
```

## Standing + Temporary on the Same Resource

Because `allow()` is idempotent on `(subject, relation, object)`, you cannot keep
a permanent grant and a temporary grant on the **same relation + resource** — the
second write with `when` replaces the first condition. Model them as **distinct
relations** so both rows exist independently.

```typescript
// Schema: map both relations onto the same action
const schema = defineSchema({
  relations: {
    editor: { type: "direct" },
    temp_editor: { type: "direct" },
  },
  actionToRelations: {
    edit: ["editor", "temp_editor"], // either grant satisfies "edit"
  },
});

const alice = { type: "user", id: "alice" };
const project = { type: "project", id: "project1" };

// Standing access (permanent)
await authz.allow({ who: alice, toBe: "editor", onWhat: project });

// Temporary elevation on top — different relation, so it coexists
await authz.allow({
  who: alice,
  toBe: "temp_editor",
  onWhat: project,
  when: { validUntil: new Date(Date.now() + 86_400_000) } // +1 day
});

// When the temp grant expires, alice keeps "editor" untouched.
// Revoke just the temporary one without disturbing the standing grant:
await authz.disallowAllMatching({ who: alice, was: "temp_editor", onWhat: project });
```

## Extending Access

Because `allow()` is idempotent, extending is just a **re-grant on the same
triple**. Preserve all predicates and the start time. Protect the read and write against concurrent revocation or renewal in the same transaction, for example using a row lock.

```typescript
async function extendAccess(
  userId: string,
  resourceId: string,
  relation: string,
  additionalDays: number
) {
  const user = { type: "user", id: userId };
  const resource = { type: "resource", id: resourceId };

  // Find the current grant to read its expiry
  const tuples = await authz.listTuples({
    subject: user,
    relation,
    object: resource
  });

  const currentTuple = tuples[0];
  if (!currentTuple) {
    throw new Error("No access to extend");
  }

  const currentEnd = currentTuple.condition?.validUntil;
  if (!currentEnd || !Number.isFinite(currentEnd.getTime())) throw new Error("Missing or invalid expiry");
  const newEnd = new Date(currentEnd);
  newEnd.setUTCDate(newEnd.getUTCDate() + additionalDays);

  // Re-allow the SAME (subject, relation, object): updates the condition in place
  await authz.allow({
    who: user,
    toBe: relation,
    onWhat: resource,
    when: { ...currentTuple.condition, validUntil: newEnd }
  });

  return { newEndDate: newEnd };
}
```

## Expired Permission Cleanup

A tuple stops granting at `validUntil`. Cleanup is a storage and retention decision. A naive scan followed by `disallowAllMatching` per result can delete a grant renewed after the scan. Advancing an offset while deleting can skip rows.

For large stores, use a database-specific maintenance job. If expiry sweeps are frequent, consider a nullable typed expiry column or side table indexed by expiry and tuple ID. The bundled schema stores the condition as JSON. Maintain the projection atomically with every grant, re-grant and revoke.

1. Select a bounded batch ordered by expiry and tuple ID with a fixed cutoff. Keep the tenant predicate.
2. Delete only rows whose **current** expiry is valid and still at or before that cutoff. Apply the predicate in the delete or lock and recheck in the same transaction. Handle malformed data separately.
3. Commit, record the actual affected count, then fetch the next batch without advancing an offset over deleted rows. Test concurrent renewals and revokes.

## Checking Time-Based Access

Standard `check()` automatically evaluates conditions:

```typescript
// Permission valid until March 31
await authz.allow({
  who: contractor,
  toBe: "editor",
  onWhat: project,
  when: { validUntil: new Date("2026-03-31") }
});

// Before expiry - access granted
// (assuming current date is March 15)
await authz.check({
  who: contractor,
  canThey: "edit",
  onWhat: project
}); // true

// After expiry - access denied
// (assuming current date is April 1)
await authz.check({
  who: contractor,
  canThey: "edit",
  onWhat: project
}); // false
```

## Expiry notifications

Use a bounded query for the upcoming time window. Group eligible user IDs by tenant, fetch recipient details in one lookup per batch and queue notifications with an idempotency key containing the tuple ID and expiry. Recheck expiry before sending. A tuple can belong to a team, wildcard or role. A direct tuple's expiry does not imply that all access ends.

## Best Practices

1. **Use UTC dates** - Avoid timezone confusion
2. **Set appropriate granularity** - End of day, not random times
3. **Clean up expired tuples** - Run periodic cleanup jobs
4. **Notify before expiry** - Give users time to request extension
5. **Audit time-based grants** - Log who granted temporary access

## Anti-Patterns

### Don't: Use far-future dates as "permanent"

```typescript
// ❌ Bad - using 2099 as "permanent"
when: { validUntil: new Date("2099-12-31") }

// ✅ Good - no condition for permanent access
// (omit the `when` parameter entirely)
await authz.allow({
  who: user,
  toBe: "editor",
  onWhat: resource
  // New grant only. A re-grant without when preserves the stored condition.
});
```

### Don't: Forget timezone handling

```typescript
// ❌ Bad - ambiguous timezone
when: { validUntil: new Date("2026-03-31") }

// ✅ Good - explicit UTC
when: { validUntil: new Date("2026-04-01T00:00:00Z") } // exclusive
```

### Don't: Expect two conditions on the same triple to stack

```typescript
// ❌ Doesn't do what it looks like - allow() is idempotent on (subject, relation, object).
// The second call OVERWRITES the first's condition; only `validUntil: april` survives.
await authz.allow({ who, toBe: "viewer", onWhat, when: { validUntil: march } });
await authz.allow({ who, toBe: "viewer", onWhat, when: { validUntil: april } });

// ✅ Good - re-grant the same triple to *extend* (condition updated in place)
await authz.allow({ who, toBe: "viewer", onWhat, when: { validUntil: march } });
// Later, extend by re-allowing with the new date:
await authz.allow({ who, toBe: "viewer", onWhat, when: { validUntil: april } });

// ✅ Or, for standing + temporary at once, use distinct relations
await authz.allow({ who, toBe: "viewer", onWhat });                                  // permanent
await authz.allow({ who, toBe: "temp_viewer", onWhat, when: { validUntil: april } }); // temporary
```
