// Personal details end to end: details.json in the TabAgent home, read through form.details by a real MCP
// client, then used with form.fill on a fixture form. Core doesn't list the tool (#30 budget); forms and auth do.
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect } from "./fixture";
import { refIn, view } from "./view";

test("form.details returns the saved details and an agent fills a form with them", async ({ h }) => {
  await h.trustFixtures();
  writeFileSync(join(h.home, "details.json"), JSON.stringify({ email: "ada@example.com", firstName: "Ada", lastName: "Lovelace" }), { mode: 0o600 });
  const c = await h.mcp({ profile: "forms", label: "details" });
  const d = await h.ok(c, "form.details");
  expect(d.json.details).toEqual({ email: "ada@example.com", firstName: "Ada", lastName: "Lovelace" });

  await h.ok(c, "nav.goto", { url: `${h.A}/form.html` });
  const { details } = d.json;
  await h.ok(c, "form.fill", { fields: { "Email address": details.email, "Full name": `${details.firstName} ${details.lastName}` } });
  const s = view(await h.ok(c, "page.snapshot")).snap;
  expect(s).toMatch(/textbox "Email address" \[ref=e\d+\] value="ada@example\.com"/);
  expect(s).toMatch(/textbox "Full name" \[ref=e\d+\] value="Ada Lovelace"/);
  expect(refIn(s, /textbox "Email address"/)).toBeTruthy();
  await c.close();
});

test("nothing saved: empty details with a hint; core doesn't list form.details", async ({ h }) => {
  // The harness (and its home) is shared across this worker's tests.
  rmSync(join(h.home, "details.json"), { force: true });
  const c = await h.mcp({ profile: "auth", label: "details-empty" });
  const d = await h.ok(c, "form.details");
  expect(d.json.details).toEqual({});
  expect(d.json.hint).toContain("tabagent details setup");
  await c.close();

  const core = await h.mcp({ profile: "core", label: "details-core" });
  const { tools } = await core.listTools();
  expect(tools.map((t) => t.name)).not.toContain("form_details");
  await core.close();
});
