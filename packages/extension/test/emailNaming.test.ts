// #227: name a Chrome profile by its signed-in email with no extra step. The permission is asked for on the
// Pair click (Chrome only shows it inside a user gesture), and once more for profiles paired before this.
import { describe, expect, it } from "vitest";
import { allowEmailNaming, EMAIL_PERMISSIONS, offerEmailNaming, pairWithEmail } from "../src/pure/emailNaming";
import { emailPromptHtml } from "../src/pure/profileView";

function deps(answer: boolean | "throw" | "reject") {
  const calls: string[] = [];
  return {
    calls,
    d: {
      requestEmail: () => {
        calls.push("request");
        if (answer === "throw") throw new Error("not in a gesture");
        return answer === "reject" ? Promise.reject(new Error("no")) : Promise.resolve(answer);
      },
      pair: async () => void calls.push("pair"),
      refreshName: async () => void calls.push("refresh"),
      dismissPrompt: async () => void calls.push("dismiss"),
    },
  };
}

describe("EMAIL_PERMISSIONS", () => {
  it("is the two optional permissions getProfileUserInfo needs for the email", () => {
    expect(EMAIL_PERMISSIONS).toEqual({ permissions: ["identity", "identity.email"] });
  });
});

describe("pairWithEmail (Pair click)", () => {
  it("asks for the permission synchronously, inside the click's gesture, and starts pairing alongside", async () => {
    const { d, calls } = deps(true);
    const r = pairWithEmail(d);
    // Nothing awaited yet: the request must already be made, or Chrome drops it outside the gesture.
    expect(calls).toEqual(["request", "pair"]);
    await r.paired;
    await r.named;
  });

  it("granted: pairs, then has the worker re-read the email and send the new name", async () => {
    const { d, calls } = deps(true);
    const r = pairWithEmail(d);
    await r.paired;
    expect(await r.named).toBe(true);
    expect(calls).toEqual(["request", "pair", "refresh"]);
  });

  it("denied: still pairs, sends no name update, and never asks again", async () => {
    const { d, calls } = deps(false);
    const r = pairWithEmail(d);
    await r.paired;
    expect(await r.named).toBe(false);
    expect(calls).toEqual(["request", "pair", "dismiss"]);
  });

  it("pairing does not wait for the permission dialog", async () => {
    const { d, calls } = deps(true);
    d.requestEmail = () => {
      calls.push("request");
      return new Promise<boolean>(() => {}); // the user has not answered Chrome's dialog
    };
    await pairWithEmail(d).paired;
    expect(calls).toEqual(["request", "pair"]);
  });

  it("a request that throws or rejects never blocks pairing", async () => {
    for (const a of ["throw", "reject"] as const) {
      const { d, calls } = deps(a);
      const r = pairWithEmail(d);
      await r.paired;
      expect(await r.named).toBe(false);
      expect(calls).toContain("pair");
      expect(calls).not.toContain("refresh");
    }
  });

  it("a failing name refresh or a failed pairing never rejects the naming", async () => {
    const { d, calls } = deps(true);
    d.refreshName = async () => {
      calls.push("refresh");
      throw new Error("offline");
    };
    d.pair = async () => {
      calls.push("pair");
      throw new Error("bad code");
    };
    const r = pairWithEmail(d);
    await expect(r.paired).rejects.toThrow("bad code");
    expect(await r.named).toBe(true);
    expect(calls).toEqual(["request", "pair", "refresh"]);
  });
});

describe("allowEmailNaming (the one-time prompt's Allow)", () => {
  it("asks in the gesture; granted re-sends the name", async () => {
    const { d, calls } = deps(true);
    const done = allowEmailNaming(d);
    expect(calls).toEqual(["request"]);
    expect(await done).toBe(true);
    expect(calls).toEqual(["request", "refresh"]);
  });
  it("denied counts as a dismissal", async () => {
    const { d, calls } = deps(false);
    expect(await allowEmailNaming(d)).toBe(false);
    expect(calls).toEqual(["request", "dismiss"]);
  });
});

describe("offerEmailNaming (one-time prompt)", () => {
  const profile = { browserId: "a", name: "Profile aaaaaaaa", label: null, emailOn: false, supported: true, list: null, emailPromptDismissed: false };
  it("shows for a paired profile named by neither email nor label", () => {
    expect(offerEmailNaming({ paired: true, profile })).toBe(true);
  });
  it("never after it was dismissed", () => {
    expect(offerEmailNaming({ paired: true, profile: { ...profile, emailPromptDismissed: true } })).toBe(false);
  });
  it("not when the email or a user label already names the profile", () => {
    expect(offerEmailNaming({ paired: true, profile: { ...profile, emailOn: true } })).toBe(false);
    expect(offerEmailNaming({ paired: true, profile: { ...profile, label: "Work" } })).toBe(false);
  });
  it("not before pairing, nor on a bridge without multi-profile", () => {
    expect(offerEmailNaming({ paired: false, profile })).toBe(false);
    expect(offerEmailNaming({ paired: true, profile: { ...profile, supported: false } })).toBe(false);
    expect(offerEmailNaming({ paired: true, profile: null })).toBe(false);
    expect(offerEmailNaming(null)).toBe(false);
  });
});

describe("emailPromptHtml", () => {
  it("asks the question with Allow and Not now", () => {
    const html = emailPromptHtml();
    expect(html).toContain("Name this profile by its Google account email?");
    expect(html).toContain("data-email-prompt=\"allow\"");
    expect(html).toContain("data-email-prompt=\"dismiss\"");
    expect(html).toContain("Not now");
  });
});
