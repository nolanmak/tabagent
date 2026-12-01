import { EventEmitter } from "node:events";
import type { ReadStream } from "node:tty";
import { describe, expect, it, vi } from "vitest";
import { watchOptions } from "../src/watch/command";
import { detectFormat, encodeIterm, encodeKitty, imageCells, kittyQuery, probeKitty, terminalText } from "../src/watch/terminal";

describe("watch terminal", () => {
  it("chunks Kitty payloads at 4096 characters and replaces the same image id", () => {
    const data = "A".repeat(4096) + "B".repeat(4096) + "CCCC";
    expect(encodeKitty(data, 50, 20)).toBe(
      "\x1b_Ga=d,d=i,i=1\x1b\\" +
      `\x1b_Ga=T,f=100,i=1,q=2,C=1,c=50,r=20,m=1;${data.slice(0, 4096)}\x1b\\` +
      `\x1b_Gm=1;${data.slice(4096, 8192)}\x1b\\` +
      "\x1b_Gm=0;CCCC\x1b\\",
    );
    expect(encodeKitty("A".repeat(4096), 5, 2)).toContain("c=5,r=2,m=0;");
  });

  it("fits inside the available rows and columns and sets iTerm2 cell sizing", () => {
    const frame = { w: 800, h: 400, ts: 1, origin: "", path: "", title: "", format: "jpeg" as const, data: "YWJj" };
    expect(imageCells(frame, 100, 12)).toEqual([40, 10]);
    expect(imageCells(frame, 80, 60)).toEqual([80, 20]);
    expect(encodeIterm(frame.data, ...imageCells(frame, 100, 12))).toBe(
      "\x1b]1337;File=inline=1;width=40;height=10;preserveAspectRatio=1:YWJj\x07",
    );
  });

  it("uses terminal hints before probing and skips the probe for redirected output", async () => {
    const probe = vi.fn(async () => false);
    for (const env of [{ TERM_PROGRAM: "ghostty" }, { TERM: "xterm-kitty" }, { TERM_PROGRAM: "WezTerm" }]) {
      expect(await detectFormat(env, true, probe)).toBe("kitty");
    }
    expect(await detectFormat({ TERM_PROGRAM: "iTerm.app" }, true, probe)).toBe("iterm");
    expect(await detectFormat({}, false, probe)).toBe("text");
    expect(probe).not.toHaveBeenCalled();
    expect(await detectFormat({}, true, probe)).toBe("text");
    expect(await detectFormat({}, true, async () => true)).toBe("kitty");
  });

  it("recognizes a split Kitty query reply and times out after 200 ms", async () => {
    const input = new EventEmitter();
    const write = vi.fn();
    vi.useFakeTimers();
    try {
      const probe = () => probeKitty(input as ReadStream, write, new AbortController().signal);
      const answered = probe();
      expect(write).toHaveBeenCalledWith(kittyQuery);
      input.emit("data", Buffer.from("\x1b_Gi=1;O"));
      input.emit("data", Buffer.from("K\x1b\\"));
      expect(await answered).toBe(true);
      const unanswered = probe();
      input.emit("data", Buffer.from("\x1b_Gi=1;ENOTSUP\x1b\\"));
      await vi.advanceTimersByTimeAsync(200);
      expect(await unanswered).toBe(false);
      expect(input.listenerCount("data")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("removes terminal control characters from captions", () => {
    expect(terminalText("a\x1b[2J\u009db\nnext")).toBe("a [2J b next");
  });
});

describe("watch arguments", () => {
  it("accepts a run and fractional frame rate", () => {
    expect(watchOptions([], { run: "web:1", fps: "0.5", format: "kitty", once: true }))
      .toMatchObject({ run: "web:1", fps: "0.5", format: "kitty", once: true });
  });

  it("rejects ambiguous selectors and invalid flag values", () => {
    expect(() => watchOptions([], { session: "a", run: "b" })).toThrow("Usage");
    expect(() => watchOptions([], { run: true })).toThrow("Usage");
    expect(() => watchOptions([], { format: "jpeg" })).toThrow("--format");
    expect(() => watchOptions([], { fps: "NaN" })).toThrow("--fps");
  });
});
