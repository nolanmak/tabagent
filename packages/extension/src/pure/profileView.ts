// Multi-profile (docs/specs/multi-profile.md): what the side panel shows about Chrome profiles, as plain
// data in and escaped HTML out. With one connected profile everything reads exactly as before (D5).
import { BROWSER_LABEL_MAX, type BrowserInfo } from "@tabagent/protocol";
import { esc } from "./html";

export interface ProfileBadge {
  name: string;
  connected: number;
  isDefault: boolean;
}

export interface ProfileState {
  browserId: string;
  name: string;
  label: string | null;
  emailOn: boolean;
  /** The bridge speaks multi-profile (advertised `browsers`). */
  supported: boolean;
  list: { self: string; browsers: BrowserInfo[] } | null;
  /** #227: the one-time email prompt was dismissed. */
  emailPromptDismissed?: boolean;
}

/** The status pill: "Connected", or "Connected as <name> · N profiles" while several are connected. */
export function connectedText(badge: ProfileBadge | null): string {
  return badge ? `Connected as ${badge.name} · ${badge.connected} profiles` : "Connected";
}

/** A small chip with this profile's name (session rows, the Agents header). Empty without a name. */
export function profileTagHtml(name: string | undefined): string {
  return name ? ` <span class="profile-tag" title="Chrome profile">${esc(name)}</span>` : "";
}

/** The Settings > Profile group (MP5, MP7, MP8). Empty on a bridge without multi-profile support. */
export function profileSettingsHtml(p: ProfileState): string {
  if (!p.supported) return "";
  const others = (p.list?.browsers ?? []).filter((b) => b.connected && b.id !== p.browserId).length;
  const me = p.list?.browsers.find((b) => b.id === p.browserId);
  const def = others > 0 ? (me?.isDefault ? `<button type="button" data-profile-default="clear" title="New sessions that name no profile use the first connected one">Default for new sessions ✓ (clear)</button>` : `<button type="button" data-profile-default="set" title="Agents that name no profile use this one">Make default for new sessions</button>`) : "";
  return `<p class="section-note">Agents see this Chrome profile as <b>${esc(p.name)}</b> <span class="muted small mono">${esc(p.browserId.slice(0, 8))}</span>. Each Chrome profile pairs with the bridge on its own; an agent picks one with <span class="mono">tabs profile=…</span>.</p>
    <form id="profileLabelForm" class="row">
      <input id="profileLabel" maxlength="${BROWSER_LABEL_MAX}" placeholder="Label, e.g. Work" aria-label="Profile label" value="${esc(p.label ?? "")}" />
      <button type="submit">Save label</button>
    </form>
    <div class="row">
      ${p.emailOn ? `<button type="button" data-profile-email="off" title="Stop sending the account email; the label or the default name applies">Stop using email</button>` : `<button type="button" data-profile-email="on" title="Name this profile by its signed-in Google account (asks Chrome for permission)">Use my Chrome account email</button>`}
      ${def}
      <button type="button" class="ghost sm" data-profile-reset title="Only for a copied Chrome profile that shares this id with another">Reset profile id</button>
    </div>`;
}

/** #227: the one-time prompt for a profile paired before the email was asked for at pairing. */
export function emailPromptHtml(): string {
  return `<span class="banner-text"><strong>Name this profile by its Google account email?</strong> Agents then see it by your account instead of a short id. Chrome asks for permission; a label set in Settings still wins.</span>
    <button type="button" class="sm primary" data-email-prompt="allow">Allow</button>
    <button type="button" class="sm ghost" data-email-prompt="dismiss">Not now</button>`;
}
