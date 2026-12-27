// Match in place so relative links, hash routes, repeated parameters and URL
// text embedded in markdown retain their original spelling and encoding.
const SECRET = /^(?:(?:access_|refresh_|id_|provider_|provider_refresh_)?token|code|state|client_secret|password|session|sig)$/i;
// A JSON header normally starts with eyJ. Require three substantial
// segments otherwise, so ordinary dotted names like example.co.uk survive.
const JWT = /eyJ[\w-]{0,1024}(?:\.|%2[eE])[\w-]+(?:\.|%2[eE])[\w-]*|(?<![\w-])[\w-]{12,}\.[\w-]{12,}\.[\w-]{12,}/g;
const MASK = "[redacted]";
// `state` is also an everyday filter (?state=CA, ?state=closed). An OAuth state is generated: long, or with digits.
const everyday = (key: string, value: string) => /^state$/i.test(key) && value.length < 20 && !(value.length >= 8 && /\d/.test(value));

export function redactUrlSecrets(text: string): string {
  const safe = text.includes(".") || /%2e/i.test(text) ? text.replace(JWT, MASK) : text;
  if (!safe.includes("=")) return safe;
  // Scan names separately: an unrelated value may itself contain a callback
  // URL. Once a secret starts, '?' and '=' are part of its value.
  const param = /(?:^|[?#&])([a-z0-9_%.-]{1,96})=/gi;
  let result = "";
  let start = 0;
  for (let match; (match = param.exec(safe)); ) {
    let key: string;
    try {
      key = decodeURIComponent(match[1]);
    } catch {
      continue;
    }
    if (!SECRET.test(key)) continue;
    const from = param.lastIndex;
    while (param.lastIndex < safe.length && !/[&#\s"<>]/.test(safe[param.lastIndex])) param.lastIndex++;
    if (param.lastIndex === from) continue;
    if (everyday(key, safe.slice(from, param.lastIndex))) {
      param.lastIndex = from;
      continue;
    }
    result += safe.slice(start, from) + MASK;
    start = param.lastIndex;
    // Preserve the closing delimiter of a markdown link, never its contents.
    if (safe[start - 1] === ")" && safe.lastIndexOf("](", from) >= 0) start--;
  }
  return result + safe.slice(start);
}

/** Only for outgoing JSON. Never mutate tab state, inputs or handler results. */
export function redactUrls<T>(value: T): T {
  if (typeof value === "string") return redactUrlSecrets(value) as T;
  if (Array.isArray(value)) return value.map(redactUrls) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [redactUrlSecrets(k), redactUrls(v)])) as T;
  }
  return value;
}
