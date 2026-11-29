// #186: empty or blank element refs are rejected as BAD_REQUEST (with a hint) before any tool runs.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { EMPTY_REF_MESSAGE, getTool, REF_HINT, refParam, TabAgentError, TOOLS, validateParams, type ToolDef } from "@tabagent/protocol";

function reject(name: string, params: Record<string, unknown>) {
  try {
    validateParams(getTool(name)!, params);
  } catch (e) {
    expect(e).toBeInstanceOf(TabAgentError);
    return e as TabAgentError;
  }
  throw new Error(`${name} accepted ${JSON.stringify(params)}`);
}

// Every ref-taking param, by tool family, with the other required params filled in.
const CASES: [family: string, tool: string, field: string, base: Record<string, unknown>][] = [
  ["act", "act.click", "ref", {}],
  ["act", "act.dblclick", "ref", {}],
  ["act", "act.hover", "ref", {}],
  ["act", "act.type", "ref", { text: "x" }],
  ["act", "act.fill", "ref", { value: "x" }],
  ["act", "act.press", "ref", { key: "Enter" }],
  ["act", "act.select", "ref", { values: ["a"] }],
  ["act", "act.check", "ref", {}],
  ["act", "act.scroll", "ref", {}],
  ["act", "act.drag", "from", { to: "e2" }],
  ["act", "act.drag", "to", { from: "e1" }],
  ["act", "act.upload", "ref", { paths: ["/tmp/a"] }],
  ["form", "form.describe", "ref", {}],
  ["form", "form.fill", "ref", { fields: { Email: "a@b.c" } }],
  ["form", "form.blockers", "ref", {}],
  ["form", "form.submit", "ref", {}],
  ["page", "page.snapshot", "root", {}],
  ["page", "page.screenshot", "ref", { target: "ref" }],
  ["page", "page.text", "ref", {}],
  ["page", "page.find", "root", { by: "text", value: "x" }],
  ["extract", "extract.table", "ref", {}],
  ["extract", "extract.links", "root", {}],
  ["extract", "extract.paginate", "next", { extractor: "table" }],
  ["auth", "auth.code", "ref", {}],
  ["auth", "captcha.solve", "ref", {}],
];

describe("refParam", () => {
  it("trims, and rejects empty or blank strings", () => {
    expect(refParam().parse(" e12 ")).toBe("e12");
    expect(refParam().safeParse("").success).toBe(false);
    expect(refParam().safeParse(" \t\n").success).toBe(false);
  });
  it("adds nothing to the JSON schema (tools/list budget)", () => {
    expect(z.toJSONSchema(refParam())).toEqual(z.toJSONSchema(z.string()));
  });
});

describe.each(["act", "form", "page", "extract", "auth"])("%s tools reject empty refs (#186)", (family) => {
  const cases = CASES.filter((c) => c[0] === family);
  it.each(cases.map(([, t, f, b]) => [`${t} ${f}`, t, f, b] as const))("%s", (_l, tool, field, base) => {
    for (const bad of ["", "   "]) {
      const e = reject(tool, { ...base, [field]: bad });
      expect(e.code).toBe("BAD_REQUEST");
      expect(e.message).toContain(`${field}: ${EMPTY_REF_MESSAGE}`);
      expect(e.hint).toBe(REF_HINT);
    }
    expect(() => validateParams(getTool(tool)!, { ...base, [field]: "e12" })).not.toThrow();
  });
});

describe("form.fill field keys (#186)", () => {
  it("rejects an empty or blank key, accepts labels and refs", () => {
    for (const k of ["", "  "]) {
      const e = reject("form.fill", { fields: { [k]: "x" } });
      expect(e.code).toBe("BAD_REQUEST");
      expect(e.hint).toBe(REF_HINT);
    }
    expect(validateParams(getTool("form.fill")!, { fields: { Email: "a", e12: "b" } })).toEqual({ fields: { Email: "a", e12: "b" } });
  });
});

describe("ref sweep (#186)", () => {
  it("every param described as a ref rejects a blank value", () => {
    const missing: string[] = [];
    for (const t of TOOLS as unknown as ToolDef[]) {
      const props = (z.toJSONSchema(t.params, { io: "input" }) as { properties?: Record<string, { type?: string; description?: string }> }).properties ?? {};
      for (const [k, v] of Object.entries(props)) {
        const isRef = k === "ref" || k === "root" || /\bref\b/i.test(v.description ?? "");
        if (!isRef || v.type !== "string") continue;
        const r = t.params.safeParse({ [k]: " " });
        if (r.success || !r.error.issues.some((i) => i.path[0] === k && i.message === EMPTY_REF_MESSAGE)) missing.push(`${t.name}.${k}`);
      }
    }
    expect(missing).toEqual([]);
  });
  it("the cases above cover every ref/root param", () => {
    const covered = new Set(CASES.map(([, t, f]) => `${t}.${f}`));
    const all: string[] = [];
    for (const t of TOOLS as unknown as ToolDef[]) {
      const props = (z.toJSONSchema(t.params, { io: "input" }) as { properties?: Record<string, unknown> }).properties ?? {};
      for (const k of ["ref", "root"]) if (k in props) all.push(`${t.name}.${k}`);
    }
    expect(all.filter((x) => !covered.has(x))).toEqual([]);
  });
  it("other validation errors carry no ref hint", () => {
    expect(reject("act.click", {}).hint).toBeUndefined();
  });
});
