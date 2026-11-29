// A small JSON Schema (draft 2020-12) checker for the keywords docs/schemas/*.schema.json use, so the format
// tests need no new dependency. `strict` treats every object without `additionalProperties` as closed, so a
// field the bridge writes but the schema doesn't document fails the test.
type Schema = Record<string, any>;

const typeOf = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);

export function validate(schema: Schema, value: unknown, o: { strict?: boolean } = {}, path = "$"): string[] {
  const errs: string[] = [];
  const err = (m: string) => errs.push(`${path}: ${m}`);
  if ("const" in schema && value !== schema.const) err(`expected ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) err(`${JSON.stringify(value)} not in ${JSON.stringify(schema.enum)}`);
  if (schema.type) {
    const types: string[] = Array.isArray(schema.type) ? schema.type : [schema.type];
    const t = typeOf(value);
    if (!types.includes(t) && !(t === "integer" && types.includes("number"))) {
      err(`type ${t}, expected ${types.join("|")}`);
      return errs;
    }
  }
  if (schema.oneOf) {
    const ok = (schema.oneOf as Schema[]).filter((s) => validate(s, value, o, path).length === 0).length;
    if (ok !== 1) err(`matches ${ok} of oneOf`);
  }
  if (typeof value === "string") {
    if (schema.pattern && !new RegExp(schema.pattern, "u").test(value)) err(`does not match ${schema.pattern}`);
    if (schema.minLength != null && value.length < schema.minLength) err(`shorter than ${schema.minLength}`);
    if (schema.maxLength != null && value.length > schema.maxLength) err(`longer than ${schema.maxLength}`);
    if (schema.format === "date-time" && !(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value)))) err("not a date-time");
  }
  if (typeof value === "number" && schema.minimum != null && value < schema.minimum) err(`below ${schema.minimum}`);
  if (Array.isArray(value)) {
    if (schema.minItems != null && value.length < schema.minItems) err(`fewer than ${schema.minItems} items`);
    if (schema.items) value.forEach((v, i) => errs.push(...validate(schema.items, v, o, `${path}[${i}]`)));
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const k of schema.required ?? []) if (!(k in obj)) err(`missing ${k}`);
    const props: Record<string, Schema> = schema.properties ?? {};
    for (const [k, v] of Object.entries(obj)) {
      if (props[k]) errs.push(...validate(props[k], v, o, `${path}.${k}`));
      else if (schema.additionalProperties === false || (o.strict && schema.properties && schema.additionalProperties === undefined)) err(`unexpected property ${k}`);
    }
  }
  return errs;
}
