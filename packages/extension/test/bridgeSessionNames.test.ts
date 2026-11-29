// #189: the worker's side of session names: the bridge's pushed copy, and rename as request -> reply.
import { afterEach, describe, expect, it, vi } from "vitest";
import { SESSION_NAMES_FEATURE } from "@tabagent/protocol";
import { __resetSessionNames, onSessionNamesBridgeMessage, onSessionNamesChanged, renameSession, sessionNames, sessionNamesSupported, setSessionNamesSender } from "../src/background/bridgeSessionNames";

afterEach(() => {
  __resetSessionNames();
  setSessionNamesSender(() => false);
  vi.useRealTimers();
});

describe("bridgeSessionNames", () => {
  it("keeps the bridge's names and says when they changed", () => {
    let changes = 0;
    onSessionNamesChanged(() => changes++);
    expect(sessionNamesSupported([SESSION_NAMES_FEATURE])).toBe(true);
    expect(sessionNamesSupported([])).toBe(false);
    expect(onSessionNamesBridgeMessage({ type: "session.names", names: { "client:a": "A" } })).toBe(true);
    expect(sessionNames()).toEqual({ "client:a": "A" });
    onSessionNamesBridgeMessage({ type: "session.names", names: { "client:a": "A" } });
    expect(changes).toBe(1);
    // Malformed: ignored, still consumed.
    expect(onSessionNamesBridgeMessage({ type: "session.names", names: "nope" })).toBe(true);
    expect(sessionNames()).toEqual({ "client:a": "A" });
    expect(onSessionNamesBridgeMessage({ type: "recording.listed" })).toBe(false);
  });

  it("rename sends session.rename and resolves with the bridge's reply", async () => {
    const sent: any[] = [];
    setSessionNamesSender((m) => (sent.push(m), true));
    const p = renameSession("client:a", "Taxes");
    expect(sent[0]).toMatchObject({ type: "session.rename", key: "client:a", name: "Taxes" });
    onSessionNamesBridgeMessage({ type: "session.renamed", id: "other", ok: true });
    onSessionNamesBridgeMessage({ type: "session.renamed", id: sent[0].id, ok: true, name: "Taxes" });
    await expect(p).resolves.toEqual({ ok: true, name: "Taxes" });
    expect(onSessionNamesBridgeMessage({ type: "session.renamed", bad: 1 })).toBe(true);
  });

  it("refuses bad keys locally, and fails when the bridge is away or silent", async () => {
    await expect(renameSession("nope", "x")).resolves.toEqual({ ok: false, code: "BAD_REQUEST" });
    await expect(renameSession("client:a", 5)).resolves.toEqual({ ok: false, code: "BAD_REQUEST" });
    setSessionNamesSender(() => false);
    await expect(renameSession("client:a", "x")).rejects.toThrow(/not connected/);
    vi.useFakeTimers();
    setSessionNamesSender(() => true);
    const p = renameSession("client:a", null, 100);
    vi.advanceTimersByTime(150);
    await expect(p).rejects.toThrow(/did not answer/);
  });
});
