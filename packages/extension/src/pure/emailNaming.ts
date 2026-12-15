// #227: name a Chrome profile by its signed-in email with no extra step (docs/specs/multi-profile.md MP8).
// Chrome shows chrome.permissions.request only inside a user gesture, so the side panel asks on the Pair
// click, and once more (Allow / Not now) for profiles paired before this. Chrome-free: the panel injects
// the request, the pairing and the worker messages.
import type { ProfileState } from "./profileView";

/** The optional permissions behind email naming. Never required. */
export const EMAIL_PERMISSIONS = { permissions: ["identity", "identity.email"] as chrome.runtime.ManifestPermission[] };

export interface EmailNamingDeps {
  /** chrome.permissions.request(EMAIL_PERMISSIONS). Called before any await in the click handler. */
  requestEmail(): Promise<boolean>;
  /** The worker re-reads the email and sends the new name to the bridge (ui.profile.refresh). */
  refreshName(): Promise<unknown>;
  /** Remember that this profile is not asked again (ui.profile.email_prompt_dismiss). */
  dismissPrompt(): Promise<unknown>;
}

/** Makes the request synchronously (still inside the gesture); a throw or rejection reads as denied. */
function askNow(d: EmailNamingDeps): Promise<boolean> {
  try {
    return d.requestEmail().then(
      (ok) => ok === true,
      () => false,
    );
  } catch {
    return Promise.resolve(false);
  }
}

/** After the answer: granted re-sends the name; denied means do not ask again. Never throws. */
async function settle(d: EmailNamingDeps, granted: boolean): Promise<void> {
  try {
    await (granted ? d.refreshName() : d.dismissPrompt());
  } catch {
    // Best effort: the name also travels in the next hello, and a lost dismissal only shows the prompt again.
  }
}

/**
 * The Pair click: ask for the email permission inside the gesture and pair alongside it, so pairing never
 * waits on Chrome's dialog and goes ahead whatever the answer. `paired` is the pairing itself; `named`
 * settles once the user answered and the name was re-sent (granted) or the prompt dismissed (denied). The
 * worker also re-sends the name on every connect, which covers a grant that lands before the welcome.
 */
export function pairWithEmail(d: EmailNamingDeps & { pair(): Promise<unknown> }): { paired: Promise<unknown>; named: Promise<boolean> } {
  const asked = askNow(d);
  const paired = d.pair();
  const named = Promise.all([asked, paired.catch(() => {})]).then(async ([granted]) => {
    await settle(d, granted);
    return granted;
  });
  return { paired, named };
}

/** The one-time prompt's Allow. A denied request counts as Not now, so the prompt never returns. */
export async function allowEmailNaming(d: EmailNamingDeps): Promise<boolean> {
  const granted = await askNow(d);
  await settle(d, granted);
  return granted;
}

/** Show the one-time prompt: paired, multi-profile bridge, named by neither email nor label, not dismissed. */
export function offerEmailNaming(s: { paired?: boolean; profile?: ProfileState | null } | null): boolean {
  const p = s?.profile;
  return !!s?.paired && !!p?.supported && !p.emailOn && !p.label && !p.emailPromptDismissed;
}
