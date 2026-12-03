// site.clear_data (#249): Chrome's "Delete data for this site". The router has already refused browser
// pages and sites holding a vault, auth-deny or denylisted host (guard), and asked the user (category b)
// unless YOLO is on. The logic is in ../../pure/siteclear; this file only binds chrome.*.
import { checkClearable, clearSiteData, type CookieLike, type SiteDataType } from "../../pure/siteclear";
import { getSettings } from "../settings";
import type { Ctx } from "./ctx";

type Handler = (c: Ctx & { auditNote?: (n: { params?: Record<string, unknown> }) => void }) => Promise<unknown>;

/** Cookies on the site and its subdomains, partitioned ones included where this Chrome can list them. */
async function siteCookies(site: string): Promise<CookieLike[]> {
  const get = (d: chrome.cookies.GetAllDetails) => chrome.cookies.getAll(d).catch(() => [] as chrome.cookies.Cookie[]);
  // `partitionKey: {}` lists every partition (Chrome 119+); older Chrome rejects it, so fall back to unpartitioned.
  const all = await chrome.cookies.getAll({ domain: site, partitionKey: {} } as chrome.cookies.GetAllDetails).catch(() => get({ domain: site }));
  // Third-party cookies partitioned under this site (an embedded widget's), on any domain.
  const under = await get({ partitionKey: { topLevelSite: `https://${site}` } } as chrome.cookies.GetAllDetails);
  const seen = new Set<string>();
  return [...all, ...under].filter((c) => {
    const key = `${c.storeId}|${c.domain}|${c.path}|${c.name}|${c.partitionKey?.topLevelSite ?? ""}|${c.partitionKey?.hasCrossSiteAncestor ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export const siteHandlers: Record<string, Handler> = {
  async "site.clear_data"(c) {
    const url = c.url ?? "";
    // Defence in depth: the router's guard ran this check before the prompt; settings may have changed since.
    const s = await getSettings();
    checkClearable(url, { denylist: s.denylist, allowGmail: s.allowGmail });
    const r = await clearSiteData(
      { url, types: c.p.types as SiteDataType[] | undefined, reload: c.p.reload as boolean | undefined },
      {
        cookies: siteCookies,
        removeCookie: (d) => chrome.cookies.remove(d as chrome.cookies.CookieDetails),
        tabs: async () => {
          const out: { tabId: number; url: string }[] = [];
          for (const tabId of new Set([...c.s.tabIds, ...(c.s.attached ?? [])])) {
            const t = await chrome.tabs.get(tabId).catch(() => null);
            if (t) out.push({ tabId, url: t.pendingUrl || t.url || "" });
          }
          return out;
        },
        removeData: (origins, set) => chrome.browsingData.remove({ origins, originTypes: { unprotectedWeb: true, protectedWeb: true } } as chrome.browsingData.RemovalOptions, set),
        reload: (tabId) => chrome.tabs.reload(tabId),
      },
    );
    c.auditNote?.({ params: { site: r.site, types: r.types } });
    return r;
  },
};
