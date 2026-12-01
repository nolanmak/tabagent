import { describe, expect, it } from "vitest";
import { applyDenylistChanges, validateDenylistChanges } from "../src/pure/denylistChange";
import { AUTH_DENY_HOSTS } from "../src/background/policy";
import { checkAuthSite } from "../src/background/auth/pure/site";

describe("denylist changes (#67)", () => {
  it("validates and applies an exact add/remove diff without duplicates", () => {
    const changes = validateDenylistChanges([
      { op: "remove", glob: " *.bank.example " },
      { op: "add", glob: "payments.example" },
      { op: "add", glob: "payments.example" },
    ]);
    expect(changes).toEqual([
      { op: "remove", glob: "*.bank.example" },
      { op: "add", glob: "payments.example" },
    ]);
    expect(applyDenylistChanges(["*.bank.example", "other.example"], changes)).toEqual({
      denylist: ["other.example", "payments.example"],
      applied: [changes[0], changes[1]],
    });
  });

  it.each(["", "https://bank.example", "*.bad.*.example", "bad/path", "*.com", "*", "localhost", "a..example", "*.127.0.0.1", "127.0.0.256", "127.00.0.1"]) ("rejects unsafe or ambiguous glob %j", (glob) => {
    expect(() => validateDenylistChanges([{ op: "add", glob }])).toThrow(/glob/i);
  });

  it("does not let a no-op removal manufacture an approval", () => {
    const changes = validateDenylistChanges([{ op: "remove", glob: "missing.example" }]);
    expect(applyDenylistChanges(["kept.example"], changes)).toEqual({
      denylist: ["kept.example"],
      applied: [],
    });
  });

  it("shows only the net changes and preserves unrelated legacy entries", () => {
    const changes = validateDenylistChanges([
      { op: "add", glob: "temporary.example" },
      { op: "remove", glob: "temporary.example" },
      { op: "add", glob: "KEPT.example" },
      { op: "add", glob: "new.example" },
    ]);
    expect(applyDenylistChanges(["Kept.example"], changes)).toEqual({
      denylist: ["Kept.example", "new.example"],
      applied: [{ op: "add", glob: "new.example" }],
    });
  });

  it("uses the last operation for a glob and preserves the hard sign-in deny", () => {
    const changes = validateDenylistChanges([
      { op: "remove", glob: "127.0.0.1" },
      { op: "add", glob: "127.0.0.1" },
      { op: "remove", glob: "127.0.0.1" },
      { op: "remove", glob: "*.1password.com" },
    ]);
    const { denylist } = applyDenylistChanges(["*.1password.com"], changes);
    expect(denylist).toEqual([]);
    expect(() => checkAuthSite({ denylist, authDenyHosts: AUTH_DENY_HOSTS, sites: {}, yolo: true }, "https://my.1password.com"))
      .toThrow("TabAgent never signs in on my.1password.com");
  });
});
