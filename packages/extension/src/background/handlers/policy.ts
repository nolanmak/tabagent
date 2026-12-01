import { applyDenylistChanges, type DenylistReview } from "../../pure/denylistChange";
import { applySiteChange, checkSiteChange, normalizeSiteOrigin, siteChangeSnapshot, type SiteChanges } from "../../pure/siteChange";
import { checkModeChange, modeChangeSnapshot, type ModeChangeParams } from "../../pure/modeChange";
import { currentDenylistRevision, getDenylistState, getSettings, settingsNow, updateSettings } from "../settings";
import type { Ctx } from "../tabctx";
import { TabAgentError } from "@tabagent/protocol";

const STALE = (what: string) => new TabAgentError("BAD_REQUEST", `The ${what} changed while this approval was pending; submit a new exact request.`);

/**
 * Router hook, before the prompt: refuse requests that cross a hard boundary (so the user is never
 * asked about them) and snapshot the state the prompt is shown against.
 */
export async function policyPrecheck(tool: string, p: Record<string, unknown>): Promise<string | DenylistReview | undefined> {
  if (tool === "policy.denylist_change") {
    const { denylist, revision } = await getDenylistState();
    const { applied } = applyDenylistChanges(denylist, p.changes as DenylistReview["changes"]);
    return { revision, changes: applied };
  }
  const current = await getSettings();
  if (tool === "policy.site_change") {
    const { origin } = checkSiteChange(current, String(p.origin ?? ""), p.changes as SiteChanges);
    return siteChangeSnapshot(current, origin);
  }
  if (tool === "policy.mode_change") {
    checkModeChange(current, p as ModeChangeParams, settingsNow());
    return modeChangeSnapshot(current);
  }
  return undefined;
}

/**
 * The router has already obtained the one-time visible category-p approval, except for
 * policy.mode_change requests that only turn modes off (#109), which need none.
 */
export const policyHandlers = {
  "policy.denylist_change": async ({ denylistReview, assertActive }: Pick<Ctx, "denylistReview" | "assertActive">) => {
    if (!denylistReview || !assertActive) throw STALE("denylist");
    const { revision, changes } = denylistReview;
    await updateSettings((current) => {
      assertActive();
      if (current.paused) throw new TabAgentError("KILLED", "The user stopped all agents with the TabAgent kill switch");
      if (currentDenylistRevision() !== revision) throw STALE("denylist");
      return { denylist: applyDenylistChanges(current.denylist, changes).denylist };
    });
    return { status: "applied", changes };
  },
  "policy.site_change": async ({ p, policySnapshot }: any) => {
    const current = await getSettings();
    // Fail closed: without the pre-prompt snapshot there is no proof the user saw this state.
    if (typeof policySnapshot !== "string") throw STALE("site settings");
    const origin = normalizeSiteOrigin(p.origin);
    if (siteChangeSnapshot(current, origin) !== policySnapshot) throw STALE("site settings");
    checkSiteChange(current, origin, p.changes);
    const result = applySiteChange(current.sites, origin, p.changes, !!current.yolo);
    await updateSettings({ sites: result.sites });
    return { status: "applied", origin, site: result.site, applied: result.applied };
  },
  "policy.mode_change": async ({ p, policySnapshot }: any) => {
    const current = await getSettings();
    // Duration starts now, at approval; the expiry alarm follows the stored timestamp (index.ts).
    const { next, applied, needsApproval } = checkModeChange(current, p as ModeChangeParams, settingsNow());
    // Fail closed: turning a mode on needs proof the user approved exactly this state.
    if (needsApproval && (typeof policySnapshot !== "string" || modeChangeSnapshot(current) !== policySnapshot)) throw STALE("YOLO or developer mode setting");
    await updateSettings({ ...next });
    return { status: "applied", ...next, applied };
  },
};
