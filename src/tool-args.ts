// Checks a tool call's arguments against the tool's JSON Schema before the guard sees them and before anything runs.
// Without it a call cut off by the output limit arrives as {} and still runs: `write` would empty a file and `edit` would
// delete text, because a missing argument reads as "". Only the schema features Carl's own tools use are covered; MCP
// servers check their own arguments.

const typeOf = (v: unknown): string =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "number" ? (Number.isInteger(v) ? "integer" : "number") : typeof v;

const matches = (v: unknown, type: string): boolean => {
  const t = typeOf(v);
  return t === type || (type === "number" && t === "integer");
};

/** Models often send "5" for 5, "true" for true, or a list as JSON text: the value the schema means, when that is clear. */
function coerce(v: unknown, types: string[]): unknown {
  for (const type of types) {
    if (typeof v === "string") {
      const s = v.trim();
      if ((type === "number" || type === "integer") && /^-?\d+(?:\.\d+)?$/.test(s) && matches(Number(s), type)) return Number(s);
      if (type === "boolean" && /^(?:true|false)$/i.test(s)) return s.toLowerCase() === "true";
      if ((type === "array" && s.startsWith("[")) || (type === "object" && s.startsWith("{"))) {
        try {
          const parsed = JSON.parse(s);
          if (matches(parsed, type)) return parsed;
        } catch { /* not JSON: reported as the wrong type */ }
      }
    } else if (type === "string" && (typeof v === "number" || typeof v === "boolean")) return String(v);
  }
  return v;
}

function check(schema: any, value: unknown, at: string, errors: string[]): unknown {
  if (!schema || typeof schema !== "object") return value;
  for (const key of ["anyOf", "oneOf"]) {
    if (!Array.isArray(schema[key])) continue;
    for (const option of schema[key]) {
      const tried: string[] = [];
      const v = check(option, value, at, tried);
      if (!tried.length) return v;
    }
    errors.push(`${at} does not match any allowed form`);
    return value;
  }
  let v = value;
  const types: string[] = typeof schema.type === "string" ? [schema.type] : Array.isArray(schema.type) ? schema.type : [];
  if (types.length && !types.some((t) => matches(v, t))) {
    v = coerce(v, types);
    if (!types.some((t) => matches(v, t))) {
      errors.push(`${at} must be ${types.join(" or ")}, not ${typeOf(v)}`);
      return value;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(v)) errors.push(`${at} must be one of ${schema.enum.join(", ")}`);
  if ("const" in schema && schema.const !== v) errors.push(`${at} must be ${JSON.stringify(schema.const)}`);
  if (Array.isArray(v)) return schema.items ? v.map((x, i) => check(schema.items, x, `${at}[${i}]`, errors)) : v;
  if (typeOf(v) !== "object" || !schema.properties) return v;

  const required: string[] = Array.isArray(schema.required) ? schema.required : [];
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (!Object.hasOwn(schema.properties, k)) {
      // Not an argument of this tool. A strict tool never sees it, so the guard and the approval card do not either.
      if (schema.additionalProperties !== false) out[k] = x;
      continue;
    }
    if ((x === null || x === undefined) && !required.includes(k)) continue; // an optional argument given as null is absent
    out[k] = check(schema.properties[k], x, at === "arguments" ? k : `${at}.${k}`, errors);
  }
  for (const k of required) if (out[k] === undefined) errors.push(`${at === "arguments" ? k : `${at}.${k}`} is required`);
  return out;
}

/** The arguments as the tool should receive them, or why they cannot be used. */
export function checkToolArgs(schema: unknown, args: unknown): { args: Record<string, unknown>; error?: string } {
  const errors: string[] = [];
  const input = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const out = check({ ...(schema as object), type: "object" }, input, "arguments", errors) as Record<string, unknown>;
  return errors.length ? { args: out, error: errors.join("; ") } : { args: out };
}
