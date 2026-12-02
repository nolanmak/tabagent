// Multi-profile (docs/specs/multi-profile.md): who this Chrome profile is to the bridge. Chrome-free; the
// worker injects chrome.storage.local, crypto.randomUUID, chrome.tabs and the optional identity lookup.
//  - browserId: a UUID made once per profile (chrome.storage.local is per profile), MP2
//  - name (D1): the user's label, else the signed-in email when the optional identity permission is granted,
//    else "Profile <short id>"
//  - whether the one-time "Name this profile by its Google account email?" prompt was dismissed (#227)
import { BROWSER_LABEL_MAX, browserDisplayName, type BrowserInfo } from "@tabagent/protocol";

export interface BrowserIdentityDeps {
  get(key: string): Promise<unknown>;
  set(o: Record<string, unknown>): Promise<void>;
  randomUUID(): string;
  countTabs(): Promise<number>;
  /** The profile's signed-in email, or null (no permission, signed out). */
  email(): Promise<string | null>;
}

const ID_KEY = "browserId";
const LABEL_KEY = "browserLabel";
const EMAIL_PROMPT_KEY = "emailPromptDismissed";

export function createBrowserIdentity(d: BrowserIdentityDeps) {
  async function browserId(): Promise<string> {
    const cur = await d.get(ID_KEY);
    if (typeof cur === "string" && cur) return cur;
    const id = d.randomUUID();
    await d.set({ [ID_KEY]: id });
    return id;
  }
  async function label(): Promise<string | null> {
    const l = await d.get(LABEL_KEY);
    return typeof l === "string" && l.trim() ? l : null;
  }
  async function name(): Promise<string> {
    const email = await d.email().catch(() => null);
    return browserDisplayName({ email, label: await label(), browserId: await browserId() });
  }
  return {
    browserId,
    label,
    name,
    async setLabel(l: string) {
      const t = l.trim().slice(0, BROWSER_LABEL_MAX);
      await d.set({ [LABEL_KEY]: t || null });
    },
    /** #227: the one-time email prompt was answered with Not now (or a denied Allow); never shown again. */
    async emailPromptDismissed(): Promise<boolean> {
      return (await d.get(EMAIL_PROMPT_KEY)) === true;
    },
    async dismissEmailPrompt(): Promise<void> {
      await d.set({ [EMAIL_PROMPT_KEY]: true });
    },
    /** MP7 "Reset profile id": a copied profile gets its own id. */
    async reset(): Promise<string> {
      const id = d.randomUUID();
      await d.set({ [ID_KEY]: id });
      return id;
    },
    /** What the hello carries. Lookups that fail are left out; they never block connecting. */
    async identity(): Promise<{ browserId: string; browserName: string; tabCount?: number }> {
      const tabCount = await d.countTabs().catch(() => undefined);
      return { browserId: await browserId(), browserName: await name(), ...(typeof tabCount === "number" ? { tabCount } : {}) };
    },
  };
}

export type BrowserIdentity = ReturnType<typeof createBrowserIdentity>;

/**
 * D5: what the panel shows about profiles. null while at most one browser is connected, so a single-profile
 * setup looks exactly as before.
 */
export function profileBadge(list: { self: string; browsers: BrowserInfo[] } | null): { name: string; connected: number; isDefault: boolean } | null {
  if (!list) return null;
  const connected = list.browsers.filter((b) => b.connected).length;
  if (connected < 2) return null;
  const me = list.browsers.find((b) => b.id === list.self);
  return me ? { name: me.name, connected, isDefault: me.isDefault } : null;
}
