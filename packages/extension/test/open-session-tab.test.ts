// @vitest-environment happy-dom
// #202: clicking a session's browser badge (or a tab in its list) in the Agents panel focuses that tab. The row
// markup is the real one, the click goes through the panel's handler, and the worker's ui.focusTab runs against
// a fake chrome.tabs/windows, so the test sees the exact focus calls.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@tabagent/protocol";
import { installChrome } from "./fakes/chrome";
import { agentListHtml, agentRowView } from "../src/pure/agents";
import { agentBrowser, initialActivity, TAB_CLOSED } from "../src/pure/liveView";
import { handleOpenTabClick } from "../src/ui/openTab";
import { sessionRowHtml, sessionView } from "../src/pure/sessionsView";

vi.mock("../src/background/cdp", () => ({ detachTab: vi.fn(async () => {}) }));
vi.mock("../src/background/driver", () => ({ disposeDrivers: vi.fn() }));

const fake = installChrome();
let S: typeof import("../src/background/sessions");

const NOW = 1_800_000_000_000;
const meta = { id: "mcp:local:1-abc", label: "local", cap: "full" as const, sites: [] as string[] };

/** The worker's side of ui.focusTab, replying the way index.ts does (a throw becomes { error }). */
const sent: unknown[] = [];
const send = async (msg: any) => {
  sent.push(msg);
  if (msg?.type !== "ui.focusTab") return { error: "unknown message" };
  return S.focusSessionTab(msg.tabId).catch((e: Error) => ({ error: e.message }));
};

async function renderRow(tabsOpen: string | null = null) {
  const sessions = S.listSessions();
  const tabs = Object.fromEntries([...fake.tabs.values()].map((t) => [t.id, { title: t.title, url: t.url }]));
  const a: Agent = { id: "claude:1:1", vendor: "claude", name: "fix", cwd: "/x", startedAt: NOW - 1000, status: "idle", linked: true, canDriveTab: true, delivery: "piggyback", tabagentSessionId: meta.id };
  const browser = agentBrowser(a, { sessions, tabs, activity: initialActivity }, NOW);
  document.body.innerHTML = `<ul id="agents">${agentListHtml([agentRowView({ ...a, browser }, NOW)], null, false, { tabsOpen })}</ul>`;
  return document.getElementById("agents")!;
}

async function click(el: Element) {
  const notes: string[] = [];
  const done = handleOpenTabClick(el, send, (n) => notes.push(n));
  expect(done).not.toBeNull();
  await done;
  return notes;
}

beforeAll(async () => {
  S = await import("../src/background/sessions");
});

beforeEach(() => {
  S.__resetForTests();
  fake.tabs.clear();
  fake.groups.clear();
  fake.calls.length = 0;
  sent.length = 0;
  fake.chrome.storage.session._reset();
  fake.chrome.storage.local._reset();
});

describe("#202 Agents panel: open the tab a session is using", () => {
  it("clicking the badge focuses the session's active tab and its window", async () => {
    const s = await S.getSession(meta);
    const t1 = await S.newTab(s);
    const t2 = await S.newTab(s);
    Object.assign(fake.tabs.get(t1.id!)!, { title: "Docs", windowId: 3 });
    Object.assign(fake.tabs.get(t2.id!)!, { title: "Search <results>", windowId: 7 });
    s.active = t2.id!;
    const root = await renderRow();
    const badge = root.querySelector<HTMLButtonElement>("button.browser-open")!;
    expect(badge.getAttribute("aria-label")).toBe("Open Search <results> tab");
    expect(badge.type).toBe("button");
    const notes = await click(badge);
    expect(notes).toEqual([]);
    expect(sent).toEqual([{ type: "ui.focusTab", tabId: t2.id }]);
    expect(fake.calls).toContain(`tabs.update ${t2.id} {"active":true}`);
    expect(fake.calls).toContain(`windows.update [7,{"focused":true}]`);
  });

  it("a tab picked from the list is focused, and ownership is unchanged", async () => {
    const s = await S.getSession(meta);
    const t1 = await S.newTab(s);
    const t2 = await S.newTab(s);
    Object.assign(fake.tabs.get(t1.id!)!, { title: "Docs", windowId: 3 });
    s.active = t2.id!;
    const root = await renderRow("claude:1:1");
    const item = root.querySelector<HTMLButtonElement>(`.browser-tab-list [data-open-tab="${t1.id}"]`)!;
    expect(item.getAttribute("aria-label")).toBe("Open Docs tab");
    await click(item);
    expect(fake.calls).toContain(`tabs.update ${t1.id} {"active":true}`);
    expect(fake.calls).toContain(`windows.update [3,{"focused":true}]`);
    // View only: the session still owns both tabs and still works in the one it was on.
    expect(S.listSessions()[0]).toMatchObject({ tabIds: [t1.id, t2.id], active: t2.id });
  });

  it("a tab closed since the list was drawn reports Tab closed, leaves the session and never opens a new tab", async () => {
    const s = await S.getSession(meta);
    const t1 = await S.newTab(s);
    const root = await renderRow();
    fake.tabs.delete(t1.id!);
    fake.calls.length = 0;
    const notes = await click(root.querySelector("button.browser-open")!);
    expect(notes).toEqual([TAB_CLOSED]);
    expect(fake.calls.some((c) => c.startsWith("tabs.create") || c.startsWith("tabs.update"))).toBe(false);
    expect(S.listSessions()[0]?.tabIds ?? []).toEqual([]);
  });

  it("clicks elsewhere in the row are left to the row (open chat)", async () => {
    const s = await S.getSession(meta);
    await S.newTab(s);
    const root = await renderRow();
    expect(handleOpenTabClick(root.querySelector(".agent-title")!, send, () => {})).toBeNull();
    expect(sent).toEqual([]);
  });

  it("a reply that never comes back (worker gone) is a note, not an unhandled rejection", async () => {
    document.body.innerHTML = `<button data-open-tab="5">x</button>`;
    const notes: string[] = [];
    await handleOpenTabClick(document.querySelector("button")!, () => Promise.reject(new Error("Extension context invalidated")), (n) => notes.push(n));
    expect(notes).toEqual(["Could not open the tab: Extension context invalidated"]);
  });
});

describe("#237 Sessions list: each tab entry focuses its tab", () => {
  async function renderSessionRow() {
    const titles = Object.fromEntries([...fake.tabs.values()].map((t) => [t.id, t.title]));
    const row = S.listSessions().map((x) => sessionRowHtml(sessionView(x as any, titles))).join("");
    document.body.innerHTML = `<ul id="sessions">${row}</ul>`;
    return document.getElementById("sessions")!;
  }

  it("a listed tab is a keyboard-reachable button that focuses that tab through ui.focusTab (view only)", async () => {
    const s = await S.getSession(meta);
    const t1 = await S.newTab(s);
    const t2 = await S.newTab(s);
    Object.assign(fake.tabs.get(t1.id!)!, { title: "Docs <script>", windowId: 4 });
    Object.assign(fake.tabs.get(t2.id!)!, { title: "Search", windowId: 7 });
    s.active = t2.id!;
    const root = await renderSessionRow();
    expect(root.querySelector("script")).toBeNull();
    const item = root.querySelector<HTMLButtonElement>(`.session-tabs button[data-open-tab="${t1.id}"]`)!;
    expect(item.type).toBe("button");
    expect(item.getAttribute("aria-label")).toBe("Open Docs <script> tab");
    expect(await click(item)).toEqual([]);
    expect(sent).toEqual([{ type: "ui.focusTab", tabId: t1.id }]);
    expect(fake.calls).toContain(`tabs.update ${t1.id} {"active":true}`);
    expect(fake.calls).toContain(`windows.update [4,{"focused":true}]`);
    expect(S.listSessions()[0]).toMatchObject({ tabIds: [t1.id, t2.id], active: t2.id });
  });

  it("the row's own button focuses the session's active tab; a closed tab says Tab closed", async () => {
    const s = await S.getSession(meta);
    const t1 = await S.newTab(s);
    const root = await renderSessionRow();
    const head = root.querySelector<HTMLButtonElement>(`button.session-view[data-open-tab="${t1.id}"]`)!;
    fake.tabs.delete(t1.id!);
    fake.calls.length = 0;
    expect(await click(head)).toEqual([TAB_CLOSED]);
    expect(fake.calls.some((c) => c.startsWith("tabs.create") || c.startsWith("tabs.update"))).toBe(false);
  });
});
