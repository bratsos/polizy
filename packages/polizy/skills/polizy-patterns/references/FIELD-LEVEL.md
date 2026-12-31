# Field-Level Permissions Pattern

Protect sensitive fields within records (salary, SSN, medical data).

## When to Use

- Sensitive personal information (PII)
- Salary and compensation data
- Medical records
- Financial information
- Any field that needs stricter access than the containing record

## How It Works

Polizy uses a field separator (default: `#`) to identify field-level ids:

```
document:doc1          → Base object
document:doc1#salary   → Salary field of doc1
document:doc1#ssn      → SSN field of doc1
```

When checking `doc1#salary`, polizy checks, in order:
1. Does the subject have permission on `doc1#salary` specifically?
2. Does the subject have permission on the **base** object `doc1`?

So **a grant on the base authorizes every field of that object** — through
direct, group, *and* hierarchy paths (a folder viewer reaches `doc#field` of
documents in that folder). A grant on a specific field stays scoped to that one
field. Field permissions therefore add *narrower* access on top of base access;
they don't subtract from it.

> **Consequence:** you cannot give someone the base record while hiding one of
> its fields with a field grant. To keep a field private from a subject, simply
> don't grant them the base object — grant only the fields they should see.

## Schema Setup (opt-in)

**Field-level ids are opt-in.** List every object type that uses field
ids in `fieldLevelObjects`. Types you don't list never split on the separator,
so ids that naturally contain `#` can't accidentally inherit access.

```typescript
import { defineSchema, AuthSystem, InMemoryStorageAdapter } from "polizy";

const schema = defineSchema({
  relations: {
    owner: { type: "direct" },
    editor: { type: "direct" },
    viewer: { type: "direct" },
  },
  actionToRelations: {
    edit: ["owner", "editor"],
    view: ["owner", "editor", "viewer"],
  },
  fieldLevelObjects: ["employee"], // ← required to enable "employee:emp123#salary"
  // fieldSeparator: "#"  (default)
});

const authz = new AuthSystem({
  storage: new InMemoryStorageAdapter(),
  schema,
});
```

If a type is **not** in `fieldLevelObjects`, an id like `emp123#salary` is treated
as a literal opaque ID with no base fallback.

## Basic Field-Level Pattern

The key design rule: **base grants see everything, field grants see only their
field.** Give the base object to roles allowed full access, and give scoped field
grants to roles allowed partial access.

### Granting Field Access

```typescript
const employee = { type: "employee", id: "emp123" };
const salaryField = { type: "employee", id: "emp123#salary" };

// HR manager sees the whole record — base grant authorizes all fields too
await authz.allow({
  who: { type: "user", id: "hr_manager" },
  toBe: "viewer",
  onWhat: employee
});

// Payroll sees ONLY the salary field — scoped field grant, no base grant
await authz.allow({
  who: { type: "user", id: "payroll" },
  toBe: "editor",
  onWhat: salaryField
});
```

### Checking Field Access

```typescript
const hr = { type: "user", id: "hr_manager" };
const payroll = { type: "user", id: "payroll" };

// HR can view the record
await authz.check({
  who: hr,
  canThey: "view",
  onWhat: { type: "employee", id: "emp123" }
}); // true

// HR can view the salary field (base → field)
await authz.check({
  who: hr,
  canThey: "view",
  onWhat: { type: "employee", id: "emp123#salary" }
}); // true

// Payroll can edit the salary field
await authz.check({
  who: payroll,
  canThey: "edit",
  onWhat: { type: "employee", id: "emp123#salary" }
}); // true

// Payroll CANNOT view the rest of the record (no base grant)
await authz.check({
  who: payroll,
  canThey: "view",
  onWhat: { type: "employee", id: "emp123" }
}); // false
```

### Field Access via Group and Hierarchy

Base-to-field propagation works through groups and hierarchy too — not just
direct grants. A folder viewer reaches every field of documents in that folder:

```typescript
// Folder hierarchy (schema needs a hierarchy relation + hierarchyPropagation)
await authz.setParent({
  child: { type: "document", id: "doc1" },
  parent: { type: "folder", id: "folder1" }
});

// Team viewer at folder level
await authz.allow({
  who: { type: "team", id: "legal" },
  toBe: "viewer",
  onWhat: { type: "folder", id: "folder1" }
});
await authz.addMember({
  member: { type: "user", id: "dana" },
  group: { type: "team", id: "legal" }
});

// dana reaches doc1#summary through team → folder → doc base → field
await authz.check({
  who: { type: "user", id: "dana" },
  canThey: "view",
  onWhat: { type: "document", id: "doc1#summary" }
}); // true
```

## Custom Field Separator

If your base ids contain `#`, use a different separator. Set it on the schema
(or override per-instance via the constructor's `fieldSeparator`):

```typescript
// On the schema
const schema = defineSchema({
  relations: { viewer: { type: "direct" } },
  actionToRelations: { view: ["viewer"] },
  fieldLevelObjects: ["employee"],
  fieldSeparator: "::"  // Use :: instead of #
});

// Or override at construction (takes precedence over the schema's separator)
const authz = new AuthSystem({ storage, schema, fieldSeparator: "::" });

// Now use :: for fields
await authz.allow({
  who: { type: "user", id: "hr_manager" },
  toBe: "viewer",
  onWhat: { type: "employee", id: "emp123::salary" }
});
```

## Application Integration

### API Handler with Field Filtering

A base grant authorizes every field. For partial access, check an explicit list of allowed response fields in one batch. Fetch only approved columns so newly added sensitive fields stay private by default.

```typescript
async function getEmployee(requesterId: string, employeeId: string) {
  const who = { type: "user" as const, id: requesterId };
  const fields = ["name", "title", "email", "salary", "ssn", "bankAccount"] as const;
  const checks = await authz.checkMany(fields.map(field => ({
    who,
    canThey: "view" as const,
    onWhat: { type: "employee" as const, id: `${employeeId}#${field}` },
  })));
  const visible = fields.filter((_, i) => checks[i]);
  if (!visible.length) throw new ForbiddenError("Cannot view this employee");
  const select = Object.fromEntries(visible.map(field => [field, true]));
  return db.employees.findUnique({ where: { id: employeeId }, select });
}
```

### Edit handler with field validation

Validate the payload against a strict allowlist before constructing field IDs. Reject unknown fields and validate each field's value. Batch all checks and reject the update if any one is denied.

```typescript
const fields = Object.keys(validatedUpdates);
const editable = await authz.checkMany(fields.map(field => ({
  who: requester,
  canThey: "edit" as const,
  onWhat: { type: "employee" as const, id: `${employeeId}#${field}` },
})));
if (!fields.length || !editable.every(Boolean)) throw new ForbiddenError();
await db.employees.update({ where: { id: employeeId }, data: validatedUpdates });
```

## Common Scenarios

### HR System with Role-Based Field Access

Remember: a base grant authorizes every field. So to keep salary hidden from the
employee and their manager, grant them **only the non-salary fields** (not the
base record). Only roles allowed to see salary get the base grant.

```typescript
const employeeId = "emp123";
const employee = { type: "employee", id: employeeId };
const nonSalaryFields = ["name", "title", "email", "department"];

// Grant the employee and manager the same non-salary fields.
await authz.allowMany([employeeId, "manager1"].flatMap(id =>
  nonSalaryFields.map(field => ({
    who: { type: "user" as const, id },
    toBe: "viewer" as const,
    onWhat: { type: "employee" as const, id: `${employeeId}#${field}` },
  })),
));

// HR can view everything — a single base grant covers salary and every field
await authz.allow({
  who: { type: "user", id: "hr1" },
  toBe: "viewer",
  onWhat: employee
});

// Payroll can edit only salary
await authz.allow({
  who: { type: "user", id: "payroll1" },
  toBe: "editor",
  onWhat: { type: "employee", id: `${employeeId}#salary` }
});
```

> If you'd rather grant the base record broadly and protect *only* a couple of
> fields, polizy's grants-only model can't "subtract" — you'd instead model the
> sensitive field as a **separate object type** (e.g. `salary_record`) that the
> base record does not contain. Choose the field-grant approach above when the
> default should be *no* access.

### Performance Review with Section Access

```typescript
const reviewId = "review1";
const review = { type: "review", id: reviewId };

// Manager owns the review
await authz.allow({
  who: { type: "user", id: "manager1" },
  toBe: "owner",
  onWhat: review
});

// Employee can initially only view "strengths" section
await authz.allow({
  who: { type: "user", id: "emp1" },
  toBe: "viewer",
  onWhat: { type: "review", id: `${reviewId}#strengths` }
});

// Later, grant employee edit access to self-assessment
await authz.allow({
  who: { type: "user", id: "emp1" },
  toBe: "editor",
  onWhat: { type: "review", id: `${reviewId}#self_assessment` }
});
```

### Medical Records with Specialty Access

```typescript
const patientId = "patient123";
const record = { type: "medical_record", id: patientId };

// Primary physician has full access
await authz.allow({
  who: { type: "user", id: "dr_primary" },
  toBe: "owner",
  onWhat: record
});

// Specialist can only access relevant sections
await authz.allow({
  who: { type: "user", id: "dr_cardio" },
  toBe: "viewer",
  onWhat: { type: "medical_record", id: `${patientId}#cardiology` }
});
await authz.allow({
  who: { type: "user", id: "dr_cardio" },
  toBe: "editor",
  onWhat: { type: "medical_record", id: `${patientId}#cardiology_notes` }
});

// Mental health records are extra protected
// Only psychiatrist can access
await authz.allow({
  who: { type: "user", id: "dr_psych" },
  toBe: "viewer",
  onWhat: { type: "medical_record", id: `${patientId}#mental_health` }
});
```

## Nested Fields

Multiple separators are supported, but the base fallback is **one level deep**
(it splits on the *last* separator only):

```typescript
const hr = { type: "user", id: "hr_manager" };

// Permission on the compensation section
await authz.allow({
  who: hr,
  toBe: "editor",
  onWhat: { type: "document", id: "doc1#compensation" }
});

// Check nested field
await authz.check({
  who: hr,
  canThey: "edit",
  onWhat: { type: "document", id: "doc1#compensation#bonus" }
}); // true
// Polizy checks: doc1#compensation#bonus
// Falls back to: doc1#compensation (last separator)
// HR can edit because they hold the compensation section.
```

> The fallback is single-level. A grant on the top-level base `doc1` authorizes
> `doc1#compensation` (one hop) but **not** `doc1#compensation#bonus` (two hops).
> If you need deep sections to inherit from the top, grant at each section level
> or model sections as a hierarchy. (`document` must be in `fieldLevelObjects`.)

## Validating writes

For field-enabled types, writes validate both endpoints. A malformed ID such as `#title` or `doc1#` raises `SchemaError` even when it appears as a member or child. `allowMany` validates the whole batch before writing any grant.

## Best Practices

1. **Declare `fieldLevelObjects`** - Field ids do nothing until the type opts in
2. **Don't grant the base to partial-access roles** - Base grants see every field
3. **Check each field, not the record** - Gating on base access leaks all fields
4. **Use consistent field names** - `salary` not sometimes `pay` or `compensation`
5. **Filter in the API layer** - Never return un-checked sensitive fields to the client

## Anti-Patterns

### Don't: Return sensitive data and filter on frontend

```typescript
// ❌ Bad - sensitive data sent over wire
return {
  employee: fullEmployeeRecord,
  canViewSalary: await checkSalaryAccess()
};
// Frontend filters, but data already exposed

// ✅ Good - filter on server
const data = await getEmployee(requesterId, employeeId);
// Salary already removed if not authorized
return { employee: data };
```

### Don't: Grant the base record to subjects who shouldn't see every field

A base grant authorizes **all** fields. Granting the base "to be safe"
silently exposes salary/PII.

```typescript
// ❌ Bad - base grant leaks every field (including salary)
await authz.allow({ who: employee, toBe: "viewer", onWhat: { type: "employee", id } });
await authz.check({ who: employee, canThey: "view",
  onWhat: { type: "employee", id: `${id}#salary` } }); // true — leaked!

// For a user without a base grant, grant only the intended fields.
await authz.allowMany(["name", "title", "email"].map(field => ({
  who: employee, toBe: "viewer" as const,
  onWhat: { type: "employee" as const, id: `${id}#${field}` },
})));
```

### Don't: Forget to declare `fieldLevelObjects`

```typescript
// ❌ Bad - field ids do nothing; check treats them as literal opaque ids
const schema = defineSchema({
  relations: { viewer: { type: "direct" } },
  actionToRelations: { view: ["viewer"] },
  // fieldLevelObjects missing → "employee:emp1#salary" never falls back to base
});

// ✅ Good - opt the type in
const schema = defineSchema({
  relations: { viewer: { type: "direct" } },
  actionToRelations: { view: ["viewer"] },
  fieldLevelObjects: ["employee"],
});
```

### Don't: Use inconsistent separators

```typescript
// ❌ Bad - inconsistent
"emp123#salary"
"emp123.ssn"
"emp123/medical"

// ✅ Good - consistent separator
"emp123#salary"
"emp123#ssn"
"emp123#medical"
```
