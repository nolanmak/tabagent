/** Pure validation and application for the extension-owned denylist (#67). */
export type DenylistChange = { op: "add" | "remove"; glob: string };
export type DenylistReview = { revision: number; changes: DenylistChange[] };

/** Dotted hostnames with an optional leading wildcard, or exact IPv4 addresses. */
const HOST_GLOB = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const IPV4 = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;

function validGlob(glob: string): boolean {
  if (IPV4.test(glob)) return glob.split(".").every((octet) => Number(octet) <= 255);
  return glob.replace(/^\*\./, "").length <= 253 && HOST_GLOB.test(glob);
}

export function validateDenylistChanges(input: readonly DenylistChange[]): DenylistChange[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > 50) throw new Error("changes must contain 1 to 50 denylist changes");
  const changes = new Map<string, DenylistChange>();
  for (const change of input) {
    const glob = typeof change?.glob === "string" ? change.glob.trim().toLowerCase() : "";
    if ((change?.op !== "add" && change?.op !== "remove") || !validGlob(glob)) {
      throw new Error("Invalid denylist hostname glob");
    }
    changes.set(glob, { op: change.op, glob });
  }
  return [...changes.values()];
}

export function applyDenylistChanges(current: readonly string[], changes: readonly DenylistChange[]): { denylist: string[]; applied: DenylistChange[] } {
  const canonical = (glob: string) => glob.trim().toLowerCase();
  const before = new Set(current.map(canonical));
  const next = new Set(before);
  for (const change of changes) {
    if (change.op === "add") next.add(change.glob);
    else next.delete(change.glob);
  }
  const applied = changes.filter(({ op, glob }) => op === "add" ? !before.has(glob) && next.has(glob) : before.has(glob) && !next.has(glob));
  const added = applied.filter(({ op }) => op === "add").map(({ glob }) => glob);
  return { denylist: [...current.filter((glob) => next.has(canonical(glob))), ...added], applied };
}
