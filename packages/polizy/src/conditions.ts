import type { AttributePredicate, Condition, JsonScalar } from "./types.ts";

/**
 * Coerce a date-ish value to epoch milliseconds. Accepts `Date`, ISO strings,
 * and numbers (covering the Prisma JSON round-trip where `Date`s come back as
 * strings). Returns `NaN` for anything unparseable so callers can fail closed.
 */
const toMillis = (value: unknown): number => {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string" || typeof value === "number") {
    return new Date(value).getTime();
  }
  return Number.NaN;
};

/** Resolve a dot-path (e.g. `"user.dept"`) from the context object. */
const resolvePath = (
  context: Record<string, unknown> | undefined,
  path: string,
): unknown =>
  path.split(".").reduce<unknown>((acc, key) => {
    if (acc && typeof acc === "object" && Object.hasOwn(acc, key)) {
      return (acc as Record<string, unknown>)[key];
    }
    return undefined;
  }, context);

const isScalar = (v: unknown): v is JsonScalar =>
  v === null ||
  typeof v === "string" ||
  typeof v === "boolean" ||
  (typeof v === "number" && Number.isFinite(v));

const sameType = (a: JsonScalar, b: JsonScalar) => typeof a === typeof b;

const compare = (predicate: AttributePredicate, actual: unknown): boolean => {
  if (!isScalar(actual)) return false;
  const { operator, value } = predicate;
  switch (operator) {
    case "eq":
      return actual === value;
    case "ne":
      return sameType(actual, value) && actual !== value;
    case "in":
      return Array.isArray(value) && value.includes(actual);
    case "nin":
      return (
        Array.isArray(value) &&
        (value.length === 0 || value.some((item) => sameType(actual, item))) &&
        !value.includes(actual)
      );
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      if (typeof actual !== "number" || typeof value !== "number") return false;
      if (operator === "gt") return actual > value;
      if (operator === "gte") return actual >= value;
      if (operator === "lt") return actual < value;
      return actual <= value;
    }
    default:
      return false;
  }
};

/**
 * Returns whether a tuple's condition currently grants access.
 *
 * - No condition → always valid.
 * - Time window: `validSince <= now < validUntil` (lower inclusive, upper
 *   exclusive). Values are coerced; unparseable dates are treated as invalid.
 * - Attribute predicates: every predicate must pass against `context`. A missing
 *   context value or a type mismatch fails the predicate. Malformed attribute
 *   shapes also fail closed.
 *
 * Evaluation never throws — a malformed condition fails closed (denies) rather
 * than aborting the surrounding authorization check.
 */
export const isConditionValid = (
  condition: Condition | undefined,
  context?: Record<string, unknown>,
): boolean => {
  if (!condition) return true;

  const now = Date.now();

  if (condition.validSince !== undefined) {
    const since = toMillis(condition.validSince);
    if (Number.isNaN(since) || since > now) return false;
  }
  if (condition.validUntil !== undefined) {
    const until = toMillis(condition.validUntil);
    if (Number.isNaN(until) || until <= now) return false;
  }

  if (condition.attributes) {
    if (!Array.isArray(condition.attributes)) return false;
    for (const predicate of condition.attributes) {
      if (
        predicate === null ||
        typeof predicate !== "object" ||
        typeof predicate.attribute !== "string"
      ) {
        return false;
      }
      if (!compare(predicate, resolvePath(context, predicate.attribute))) {
        return false;
      }
    }
  }

  return true;
};
