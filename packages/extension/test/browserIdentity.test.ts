// Multi-profile (docs/specs/multi-profile.md): this Chrome profile's browserId, name and tab count.
import { describe, expect, it } from "vitest";
import { createBrowserIdentity, profileBadge } from "../src/background/browserIdentity";

function deps(over: Partial<Parameters<typeof createBrowserIdentity>[0]> = {}) {
  let data: Record<string, unknown> = {};
  let n = 0;
  return {
    store: () => data,
    d: {
      get: async (k: string) => data[k],
      set: async (o: Record<string, unknown>) => void (data = { ...data, ...o }),
      randomUUID: () => `0000000${++n}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`,
      countTabs: async () => 3,
      email: async () => null,
      ...over,
    },
  };
}

describe("browserIdentity", () => {
  it("generates the browserId once and keeps it", async () => {
    const { d, store } = deps();
    const id = createBrowserIdentity(d);
    const a = await id.browserId();
    expect(a).toBe("00000001-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(await createBrowserIdentity(d).browserId()).toBe(a);
    expect(store().browserId).toBe(a);
  });

  it("reset gives a new id", async () => {
    const { d } = deps();
    const id = createBrowserIdentity(d);
    const a = await id.browserId();
    const b = await id.reset();
    expect(b).not.toBe(a);
    expect(await id.browserId()).toBe(b);
  });

  it("name: label, else email, else Profile <short id> (D1)", async () => {
    const { d } = deps();
    const id = createBrowserIdentity(d);
    expect((await id.identity()).browserName).toBe("Profile 00000001");
    const withEmail = createBrowserIdentity({ ...d, email: async () => "me@x.com" });
    expect((await withEmail.identity()).browserName).toBe("me@x.com");
    await id.setLabel("  Work  ");
    expect((await id.identity()).browserName).toBe("Work");
    expect(await id.label()).toBe("Work");
    // The user's label wins over the account email; clearing it brings the email back.
    expect((await withEmail.identity()).browserName).toBe("Work");
    await id.setLabel("");
    expect((await withEmail.identity()).browserName).toBe("me@x.com");
  });

  it("remembers that the email prompt was dismissed (#227)", async () => {
    const { d, store } = deps();
    const id = createBrowserIdentity(d);
    expect(await id.emailPromptDismissed()).toBe(false);
    await id.dismissEmailPrompt();
    expect(await id.emailPromptDismissed()).toBe(true);
    expect(await createBrowserIdentity(d).emailPromptDismissed()).toBe(true);
    expect(store().emailPromptDismissed).toBe(true);
    // A profile id reset does not bring the prompt back.
    await id.reset();
    expect(await id.emailPromptDismissed()).toBe(true);
  });

  it("labels are capped and an empty label clears it", async () => {
    const { d } = deps();
    const id = createBrowserIdentity(d);
    await id.setLabel("x".repeat(80));
    expect((await id.label())!.length).toBe(40);
    await id.setLabel("   ");
    expect(await id.label()).toBeNull();
  });

  it("a failing email or tab lookup never blocks the hello", async () => {
    const { d } = deps({
      email: async () => {
        throw new Error("no identity");
      },
      countTabs: async () => {
        throw new Error("no tabs");
      },
    });
    const r = await createBrowserIdentity(d).identity();
    expect(r.browserName).toBe("Profile 00000001");
    expect(r.tabCount).toBeUndefined();
  });

  it("identity carries the tab count", async () => {
    const { d } = deps();
    expect((await createBrowserIdentity(d).identity()).tabCount).toBe(3);
  });
});

describe("profileBadge (D5)", () => {
  const list = (n: number, self = "a") => ({
    self,
    browsers: [
      { id: "a", name: "work", connected: true, isDefault: true, tabCount: 1 },
      { id: "b", name: "home", connected: n > 1, isDefault: false, tabCount: 2 },
    ],
  });
  it("null with one connected browser or no list (looks exactly as today)", () => {
    expect(profileBadge(null)).toBeNull();
    expect(profileBadge(list(1))).toBeNull();
  });
  it("this profile's name and the count with several", () => {
    expect(profileBadge(list(2))).toEqual({ name: "work", connected: 2, isDefault: true });
    expect(profileBadge(list(2, "b"))).toEqual({ name: "home", connected: 2, isDefault: false });
  });
});
