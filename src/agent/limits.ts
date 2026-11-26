export const INPUT_STRING_LIMIT = 20_000;

/**
 * Clips every string in a JSON-like value to the limit. When anything is clipped, a top-level
 * `_truncated: true` field marks the result.
 */
export function truncateInput(input: Record<string, unknown>, limit = INPUT_STRING_LIMIT): Record<string, unknown> {
  let clipped = false;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      if (v.length <= limit) return v;
      clipped = true;
      return v.slice(0, limit);
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x)]));
    }
    return v;
  };
  const out = walk(input) as Record<string, unknown>;
  return clipped ? { ...out, _truncated: true } : out;
}

/** Serializes a value for storage. The result never exceeds roughly the limit. */
export function boundedJson(value: unknown, limit = INPUT_STRING_LIMIT): string {
  const v = value && typeof value === "object" && !Array.isArray(value) ? truncateInput(value as Record<string, unknown>, limit) : value;
  const json = JSON.stringify(v) ?? "null";
  if (json.length <= limit * 2) return json;
  return JSON.stringify({ _truncated: true, partial: json.slice(0, limit) });
}
