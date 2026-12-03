// site.clear_data (#249): what Chrome's "Delete data for this site" does, for an agent stuck in a
// half-finished sign-in. Scope is the registrable domain (eTLD+1) and every subdomain, http and https.
// Pure: chrome.cookies, chrome.browsingData and tab reloads are injected.
import { MULTI_LABEL_SUFFIXES, registrableDomain, SITE_DATA_TYPES, TabAgentError, type SiteDataType } from "@tabagent/protocol";
import { AUTH_DENY_HOSTS, hostMatches, isBlank, isHardDenied, vaultDenyHosts } from "../background/policy";

export { SITE_DATA_TYPES, type SiteDataType };
/** Everything but the HTTP cache, which only goes when asked. */
export const DEFAULT_SITE_DATA_TYPES: SiteDataType[] = SITE_DATA_TYPES.filter((t) => t !== "cache");

const URL_HINT = "Pass url, e.g. https://example.com, or open the site in this session's tab first.";

/** `host` is `site` or one of its subdomains. */
export function onSite(host: string, site: string): boolean {
  const h = host.toLowerCase().replace(/^\./, "");
  return h === site || h.endsWith("." + site);
}

function isIp(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

/** The site (registrable domain) a page belongs to. http(s) only. */
export function siteFor(url: string): { site: string; host: string } {
  if (isBlank(url)) throw new TabAgentError("BAD_REQUEST", "No site to clear: the tab shows no web page", URL_HINT);
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new TabAgentError("BAD_REQUEST", `Not a site URL: ${url.slice(0, 200)}`, URL_HINT);
  }
  if (isHardDenied(url) || (u.protocol !== "http:" && u.protocol !== "https:")) {
    throw new TabAgentError("PERMISSION_DENIED", `site.clear_data clears http(s) sites only, not ${u.protocol} pages`);
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) throw new TabAgentError("BAD_REQUEST", `Not a site URL: ${url.slice(0, 200)}`, URL_HINT);
  const site = registrableDomain(host);
  if (MULTI_LABEL_SUFFIXES.has(site)) {
    throw new TabAgentError("PERMISSION_DENIED", `${site} is a shared suffix, not one site; clearing it would hit every site under it`, "Pass the site's own URL, e.g. https://name." + site);
  }
  return { site, host };
}

export interface ClearSettings {
  denylist: readonly string[];
  allowGmail?: boolean;
}

/**
 * The site, if no host TabAgent never touches lies inside it: password managers (AUTH_DENY_HOSTS),
 * vault hosts (Google account, saved passwords, mail) and the user's denylist. Clearing a site clears
 * every subdomain, so www.google.com is refused because passwords.google.com shares its cookies.
 * The denylist is the user's to edit; the other two are never unlockable, as everywhere else.
 */
export function checkClearable(url: string, s: ClearSettings): string {
  const { site } = siteFor(url);
  const hit = (globs: readonly string[]) =>
    globs.find((g) => {
      const gl = g.trim().toLowerCase();
      if (!gl) return false;
      if (gl === "*" || gl === "<all>") return true;
      return hostMatches(gl, site) || onSite(gl.replace(/^\*\./, ""), site);
    });
  const hard = hit([...AUTH_DENY_HOSTS, ...vaultDenyHosts({ allowGmail: s.allowGmail })]);
  if (hard) throw new TabAgentError("PERMISSION_DENIED", `TabAgent never clears ${site}: it includes ${hard} (saved passwords, account or mail)`);
  const listed = hit(s.denylist);
  if (listed) {
    throw new TabAgentError("PERMISSION_DENIED", `${site} includes ${listed}, which is on the TabAgent denylist`, "The user can remove it from the denylist in the TabAgent side panel; the site can be cleared after that.");
  }
  return site;
}

/** Router guard (runs before any prompt): only site.clear_data is checked. */
export function siteClearGuard(tool: string, url: string, s: ClearSettings): void {
  if (tool === "site.clear_data") checkClearable(url, s);
}

/** For the prompt: the site, or the host if it is no site at all. */
export function siteLabel(url: string): string {
  try {
    return siteFor(url).site;
  } catch {
    try {
      return new URL(url).host || url.slice(0, 60);
    } catch {
      return url.slice(0, 60);
    }
  }
}

/**
 * Origins to pass to chrome.browsingData, which filters storage per origin: the site and www, plus
 * every subdomain (with its port) seen in `seen` (URLs, origins or cookie domains), each on http and https.
 * Chrome cannot list the origins that hold storage, so a subdomain never seen is not reached.
 */
export function siteOrigins(site: string, seen: readonly string[]): string[] {
  const hosts = new Set<string>([site]);
  if (site.includes(".") && !isIp(site)) hosts.add(`www.${site}`);
  for (const s of seen) {
    let host: string;
    let port = "";
    if (s.includes("://")) {
      try {
        const u = new URL(s);
        if (u.protocol !== "http:" && u.protocol !== "https:") continue;
        host = u.hostname.toLowerCase();
        port = u.port;
      } catch {
        continue;
      }
    } else host = s.toLowerCase().replace(/^\./, "");
    if (host && onSite(host, site)) hosts.add(port ? `${host}:${port}` : host);
  }
  const out: string[] = [];
  for (const h of hosts) out.push(`http://${h}`, `https://${h}`);
  return [...new Set(out)].sort();
}

export interface CookieLike {
  name: string;
  domain: string;
  path: string;
  secure: boolean;
  storeId?: string;
  partitionKey?: { topLevelSite?: string; hasCrossSiteAncestor?: boolean };
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** Cookies on the site or a subdomain (any partition), and cookies partitioned under the site. */
export function cookiesToClear<C extends CookieLike>(cookies: readonly C[], site: string): C[] {
  return cookies.filter((c) => onSite(c.domain, site) || (!!c.partitionKey?.topLevelSite && onSite(hostOf(c.partitionKey.topLevelSite), site)));
}

/** chrome.cookies.remove details for one cookie. */
export function cookieRemoval(c: CookieLike): { url: string; name: string; storeId?: string; partitionKey?: CookieLike["partitionKey"] } {
  const host = c.domain.replace(/^\./, "");
  return {
    url: `http${c.secure ? "s" : ""}://${host}${c.path || "/"}`,
    name: c.name,
    ...(c.storeId != null ? { storeId: c.storeId } : {}),
    ...(c.partitionKey ? { partitionKey: c.partitionKey } : {}),
  };
}

/** chrome.browsingData DataTypeSet; the names match. */
export function dataTypeSet(types: readonly SiteDataType[]): Partial<Record<SiteDataType, true>> {
  return Object.fromEntries(types.map((t) => [t, true]));
}

export interface ClearDeps {
  /** Cookies on the site and its subdomains, every partition where Chrome can list them. */
  cookies(site: string): Promise<CookieLike[]>;
  removeCookie(d: ReturnType<typeof cookieRemoval>): Promise<unknown>;
  /** The session's tabs. */
  tabs(): Promise<{ tabId: number; url: string }[]>;
  removeData(origins: string[], set: Partial<Record<SiteDataType, true>>): Promise<unknown>;
  reload(tabId: number): Promise<unknown>;
}

export interface ClearResult {
  site: string;
  types: SiteDataType[];
  /** Cookies deleted one by one (chrome.browsingData then sweeps the registrable domain as well). */
  cookies: number;
  /** Origins whose storage was cleared. */
  origins: number;
  /** Session tabs on the site that were reloaded. */
  reloaded: number;
}

export async function clearSiteData(input: { url: string; types?: readonly SiteDataType[]; reload?: boolean }, deps: ClearDeps): Promise<ClearResult> {
  const { site } = siteFor(input.url);
  const types = [...new Set(input.types?.length ? input.types : DEFAULT_SITE_DATA_TYPES)];
  const seen: string[] = [input.url];
  // Cookie domains also show which subdomains exist, so they are read whatever the types.
  const onSiteCookies = cookiesToClear(await deps.cookies(site).catch(() => [] as CookieLike[]), site);
  seen.push(...onSiteCookies.map((c) => c.domain));
  let cookies = 0;
  if (types.includes("cookies")) {
    for (const c of onSiteCookies) {
      try {
        await deps.removeCookie(cookieRemoval(c));
        cookies++;
      } catch {
        // Already gone, or Chrome refused this one; chrome.browsingData below sweeps the domain too.
      }
    }
  }
  const tabs = (await deps.tabs()).filter((t) => /^https?:/i.test(t.url) && onSite(hostOf(t.url), site));
  seen.push(...tabs.map((t) => t.url));
  const origins = siteOrigins(site, seen);
  await deps.removeData(origins, dataTypeSet(types));
  let reloaded = 0;
  if (input.reload !== false) {
    for (const t of tabs) {
      try {
        await deps.reload(t.tabId);
        reloaded++;
      } catch {
        // The tab closed meanwhile.
      }
    }
  }
  return { site, types, cookies, origins: origins.length, reloaded };
}
