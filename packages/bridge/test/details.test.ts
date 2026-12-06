// Personal details for form filling: ~/.tabagent/details.json (0600), `tabagent details`, and the form.details tool.
// The file lives in the TabAgent home, never in a repo or a skill folder, so it can't be committed or synced.
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DETAIL_FIELDS, detailsCommand, detailsPath, maskValue, readDetails, setDetail, unsetDetail, writeDetails } from "../src/details";
import type { Daemon } from "../src/daemon";
import { rest, startDaemon, tempHome } from "./helpers";

const mode = (p: string) => statSync(p).mode & 0o777;
/** Answers a setup prompt with the next scripted reply; records the questions. */
function scripted(replies: string[]) {
  const asked: string[] = [];
  return { asked, ask: async (q: string) => (asked.push(q), replies.shift() ?? "") };
}

describe("details store", () => {
  it("lives in the TabAgent home, not the repo", () => {
    const home = tempHome();
    expect(detailsPath()).toBe(join(home, "details.json"));
  });
  it("no file yet: no details", () => {
    tempHome();
    expect(readDetails()).toEqual({});
  });
  it("writes 0600 with sorted keys, and reads them back", () => {
    tempHome();
    writeDetails({ phone: "+1 555 0100", email: "a@b.co" });
    expect(mode(detailsPath())).toBe(0o600);
    expect(Object.keys(JSON.parse(readFileSync(detailsPath(), "utf8")))).toEqual(["email", "phone"]);
    expect(readDetails()).toEqual({ email: "a@b.co", phone: "+1 555 0100" });
  });
  it("tightens a file someone left world-readable", () => {
    tempHome();
    writeFileSync(detailsPath(), "{}", { mode: 0o644 });
    writeDetails({ city: "Austin" });
    expect(mode(detailsPath())).toBe(0o600);
  });
  it("a corrupt file is an error that names the file, not silently empty", () => {
    tempHome();
    writeFileSync(detailsPath(), "{nope", { mode: 0o600 });
    expect(() => readDetails()).toThrow(/details\.json/);
  });
  it("drops non-string values from a hand-edited file", () => {
    tempHome();
    writeFileSync(detailsPath(), JSON.stringify({ phone: "+1", age: 40, tags: ["x"], city: "Austin" }), { mode: 0o600 });
    expect(readDetails()).toEqual({ phone: "+1", city: "Austin" });
  });
  it("setDetail trims, validates the key and the value", () => {
    tempHome();
    setDetail("phone", "  +1 555 0100 ");
    expect(readDetails()).toEqual({ phone: "+1 555 0100" });
    setDetail("custom.loyaltyId", "X1");
    expect(readDetails()["custom.loyaltyId"]).toBe("X1");
    expect(() => setDetail("bad key", "x")).toThrow(/key/i);
    expect(() => setDetail("", "x")).toThrow(/key/i);
    expect(() => setDetail("phone", "   ")).toThrow(/empty/i);
    expect(() => setDetail("phone", "x".repeat(501))).toThrow(/500/);
    expect(() => setDetail("address1", "a\nb")).toThrow(/line/i);
  });
  it("unsetDetail removes a key and says whether it was there", () => {
    tempHome();
    setDetail("phone", "+1");
    expect(unsetDetail("phone")).toBe(true);
    expect(unsetDetail("phone")).toBe(false);
    expect(readDetails()).toEqual({});
  });
  it("maskValue keeps a hint, never the whole value", () => {
    expect(maskValue("+1 555 0100")).toBe("+1… (11 chars)");
    expect(maskValue("ab")).toBe("… (2 chars)");
    expect(maskValue("")).toBe("");
  });
  it("standard fields cover name, contact and address, with unique keys", () => {
    const keys = DETAIL_FIELDS.map((f) => f.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const k of ["firstName", "lastName", "email", "phone", "address1", "city", "state", "postalCode", "country"]) expect(keys).toContain(k);
  });
});

describe("tabagent details", () => {
  it("show with nothing saved points at setup", async () => {
    tempHome();
    const o = await detailsCommand([], {});
    expect(o.code).toBe(0);
    expect(o.out.join("\n")).toMatch(/tabagent details setup/);
  });
  it("set, show (masked), show --reveal, unset, path", async () => {
    tempHome();
    expect((await detailsCommand(["set", "phone", "+1", "555", "0100"], {})).out.join(" ")).toMatch(/Saved phone/);
    const shown = (await detailsCommand(["show"], {})).out.join("\n");
    expect(shown).toMatch(/phone/);
    expect(shown).not.toContain("+1 555 0100");
    expect((await detailsCommand(["show"], { reveal: true })).out.join("\n")).toContain("+1 555 0100");
    expect((await detailsCommand(["unset", "phone"], {})).out.join(" ")).toMatch(/Removed phone/);
    expect((await detailsCommand(["unset", "phone"], {})).out.join(" ")).toMatch(/not set/);
    expect((await detailsCommand(["path"], {})).out).toEqual([detailsPath()]);
  });
  it("bad input fails with usage, and writes nothing", async () => {
    tempHome();
    expect((await detailsCommand(["set", "phone"], {})).code).toBe(1);
    expect((await detailsCommand(["set", "bad key", "x"], {})).code).toBe(1);
    expect((await detailsCommand(["bogus"], {})).code).toBe(1);
    expect(existsSync(detailsPath())).toBe(false);
  });
  it("setup asks each standard field: an answer sets it, Enter keeps it, - clears it", async () => {
    tempHome();
    setDetail("firstName", "Old");
    setDetail("lastName", "Keep");
    const replies = DETAIL_FIELDS.map((f) => (f.key === "firstName" ? "Nolan" : f.key === "lastName" ? "" : f.key === "email" ? "n@x.co" : f.key === "phone" ? "-" : ""));
    setDetail("phone", "+1");
    const io = scripted(replies);
    const o = await detailsCommand(["setup"], {}, io);
    expect(o.code).toBe(0);
    expect(io.asked).toHaveLength(DETAIL_FIELDS.length);
    // The prompt shows a masked current value, never the value itself.
    expect(io.asked.find((q) => q.startsWith("Last name"))).toMatch(/Ke… \(4 chars\)/);
    expect(io.asked.join("\n")).not.toContain("Keep");
    expect(readDetails()).toEqual({ firstName: "Nolan", lastName: "Keep", email: "n@x.co" });
    expect(mode(detailsPath())).toBe(0o600);
    expect(o.out.join("\n")).toMatch(/form\.details/);
  });
  it("setup keeps custom keys it doesn't ask about, and rejects a bad answer without losing the rest", async () => {
    tempHome();
    setDetail("custom.loyaltyId", "X1");
    const io = scripted(DETAIL_FIELDS.map((f) => (f.key === "address1" ? "1 Main St\nApt 2" : f.key === "city" ? "Austin" : "")));
    const o = await detailsCommand(["setup"], {}, io);
    expect(o.code).toBe(0);
    expect(o.err.join(" ")).toMatch(/address1/);
    expect(readDetails()).toEqual({ "custom.loyaltyId": "X1", city: "Austin" });
  });
  it("Ctrl+D or Ctrl+C mid-setup cancels cleanly and saves nothing", async () => {
    tempHome();
    setDetail("phone", "+1");
    let n = 0;
    const ask = async () => {
      if (++n === 2) throw Object.assign(new Error("Aborted with Ctrl+D"), { name: "AbortError" });
      return "Changed";
    };
    const o = await detailsCommand(["setup"], {}, { ask });
    expect(o.code).toBe(1);
    expect(o.err.join(" ")).toMatch(/cancelled.*nothing saved/i);
    expect(readDetails()).toEqual({ phone: "+1" });
  });
  it("setup without a terminal fails and says how to set values instead", async () => {
    tempHome();
    const o = await detailsCommand(["setup"], {});
    expect(o.code).toBe(1);
    expect(o.err.join(" ")).toMatch(/tabagent details set/);
  });
});

describe("form.details tool", () => {
  let d: Daemon | undefined;
  afterEach(async () => {
    await d?.stop();
    d = undefined;
  });

  it("returns the saved details, answered by the bridge with no browser", async () => {
    const home = tempHome();
    setDetail("phone", "+1 555 0100");
    setDetail("city", "Austin");
    const s = await startDaemon({}, home);
    d = s.d;
    const r = await rest(s.base, "/v1/form.details", s.cfg.secret, {});
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.result.details).toEqual({ city: "Austin", phone: "+1 555 0100" });
    expect(r.body.result.hint).toBeUndefined();
  });
  it("nothing saved: empty details and a hint to run setup", async () => {
    tempHome();
    const s = await startDaemon();
    d = s.d;
    const r = await rest(s.base, "/v1/form.details", s.cfg.secret, {});
    expect(r.body.result.details).toEqual({});
    expect(r.body.result.hint).toMatch(/tabagent details setup/);
  });
  it("reads the file on every call, so edits apply without a bridge restart", async () => {
    tempHome();
    const s = await startDaemon();
    d = s.d;
    setDetail("email", "a@b.co");
    expect((await rest(s.base, "/v1/form.details", s.cfg.secret, {})).body.result.details).toEqual({ email: "a@b.co" });
  });
  it("a corrupt file is an error, not empty details", async () => {
    tempHome();
    const s = await startDaemon();
    d = s.d;
    writeFileSync(detailsPath(), "{nope", { mode: 0o600 });
    const r = await rest(s.base, "/v1/form.details", s.cfg.secret, {});
    expect(r.body.ok).toBe(false);
    expect(r.body.error.code).toBe("BAD_REQUEST");
  });
  it("needs the bridge token", async () => {
    tempHome();
    const s = await startDaemon();
    d = s.d;
    expect((await rest(s.base, "/v1/form.details", null, {})).status).toBe(401);
  });
});
