// Web storage (storage.get)
export function storage(_self: unknown, kind: "local" | "session") {
  const s = kind === "session" ? sessionStorage : localStorage;
  const entries: Record<string, string> = {};
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i)!;
    const v = s.getItem(k) ?? "";
    entries[k] = v.length > 5000 ? v.slice(0, 5000) + "…" : v;
  }
  return { origin: location.origin, kind, entries, count: s.length };
}
