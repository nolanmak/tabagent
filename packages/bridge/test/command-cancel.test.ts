// A command the bridge gave up on (TIMEOUT) is cancelled in the extension too, so the tab lock it
// holds there is released and later calls on that tab are not queued behind it.
import { afterEach, describe, expect, it } from "vitest";
import { CommandCancelSchema } from "@tabagent/protocol";
import type { Daemon } from "../src/daemon";
import { okEnvelope, pairedExt, rest, startDaemon } from "./helpers";

let daemons: Daemon[] = [];
afterEach(async () => {
  for (const d of daemons) await d.stop();
  daemons = [];
});

describe("bridge TIMEOUT cancels the command in the extension", () => {
  it("sends command.cancel with the command id when it stops waiting", async () => {
    const r = await startDaemon();
    daemons.push(r.d);
    r.d.commandTimeoutMs = () => 50;
    const ext = await pairedExt(r.d);
    const res = await rest(r.base, "/v1/page.snapshot", r.cfg.secret, {});
    expect(res.body.error).toMatchObject({ code: "TIMEOUT", message: expect.stringContaining("page.snapshot did not finish") });
    const sent = await ext.next("command");
    const cancel = await ext.next("command.cancel");
    expect(CommandCancelSchema.parse(cancel)).toMatchObject({ type: "command.cancel", id: sent.id });
    expect(cancel.reason).toContain("page.snapshot");
    ext.close();
  });

  it("a command that answers in time is never cancelled", async () => {
    const r = await startDaemon();
    daemons.push(r.d);
    const ext = await pairedExt(r.d);
    ext.onCommand = () => okEnvelope({ snapshot: "- x" }, "page.snapshot");
    expect((await rest(r.base, "/v1/page.snapshot", r.cfg.secret, {})).body.ok).toBe(true);
    await new Promise((res) => setTimeout(res, 50));
    expect(ext.msgs.some((m) => m.type === "command.cancel")).toBe(false);
    ext.close();
  });
});
