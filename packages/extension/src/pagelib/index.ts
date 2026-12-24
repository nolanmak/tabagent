// TabAgent's page library: the core package's DOM helpers plus what only TabAgent does (sign-in fields,
// CAPTCHA solving, uploads, recording, lite mode, web storage). Installed as globalThis.__ta in an
// isolated world, and as a content script in lite mode.
import { captchaDetectApi } from "@nolmak/tabagent-core/page/captcha";
import { extractLinks, extractSchema, extractTable, markdown, nextControl, text } from "@nolmak/tabagent-core/page/extract";
import { clickGateInfo, clickSensitivity, comboOptions, describeFields, fieldInfo, formBlockers, keyGateInfo, keySensitivity, requestSubmit, submitInfo, submitLike } from "@nolmak/tabagent-core/page/forms";
import {
  clearOverlay, clickEl, describeEl, drawMarks, find, findNodes, focus, focusSelect, frameOwnerIndex, getChecked, hideOverlay, hitTest, info, installPage, labelFor, observe,
  ownerMetrics, pageState, prepareAction, quietDom, rectOf, rectsOf, scrollBy, scrollIntoView, selectOptions, sensitiveInputs, setValue, showActivity, toggleTarget, valueOf,
  waitSelector, waitText, type El,
} from "@nolmak/tabagent-core/page/index";
import { authApi, isAuthMasked } from "./auth";
import { captchaApi } from "./captcha";
import { dropApi } from "./drop";
import { resolveFileInput } from "./fileInput";
import { liteApi } from "./lite";
import { createMotionRecorder, type MotionRecorder } from "./motion";
import { recordMaskRects } from "./recordMask";
import { storage } from "./storage";
import { authWall, workflowTarget } from "./workflowTarget";

// #173 Motion recording: one recorder per document (this world goes away with the document).
let motion: MotionRecorder | null = null;
function motionStart() {
  motion ??= createMotionRecorder({ doc: document, filled: isAuthMasked });
  return { events: motion.start(), need: motion.need(), url: location.href };
}
/** `texts`: stylesheet text by URL that the worker read through CDP for the URLs `need` listed. */
function motionDrain(texts?: Record<string, string>) {
  if (!motion) return { running: false, url: location.href };
  return { running: true, events: motion.drain(texts), need: motion.need(), url: location.href };
}
function motionStop() {
  motion?.stop();
  motion = null;
  return true;
}

const api = {
  ...authApi, // M6 auth (pagelib/auth.ts)
  ...captchaDetectApi,
  ...captchaApi, // #61 CAPTCHA (pagelib/captcha.ts)
  ...dropApi, // #230 act.upload drop fallback (pagelib/drop.ts)
  ...liteApi, // #21 lite mode (pagelib/lite.ts)
  // queries
  find,
  info,
  workflowTarget, // #68 capture locator evidence (agent and manual)
  authWall: (_self: El | null) => authWall(), // #69 replay stops on sign-in/MFA/passkey pages
  rectOf,
  describeEl: (el: El) => describeEl(el),
  // action prep
  prepareAction,
  hitTest,
  frameOffset: frameOwnerIndex,
  scrollIntoView,
  scrollBy,
  // values
  setValue,
  focusSelect,
  focus,
  valueOf,
  selectOptions,
  getChecked,
  labelFor,
  toggleTarget,
  clickEl,
  // forms (./forms.ts)
  describeFields,
  fieldInfo,
  clickGateInfo,
  keyGateInfo,
  submitInfo,
  formBlockers,
  submitLike,
  requestSubmit,
  comboOptions,
  resolveFileInput,
  clickSensitivity,
  keySensitivity,
  // extraction (./extract.ts)
  extractTable,
  extractLinks,
  extractSchema: (_s: unknown, o: Parameters<typeof extractSchema>[0]) => extractSchema(o),
  nextControl,
  markdown,
  text,
  storage,
  pageState,
  waitSelector,
  waitText,
  // driver (snapshot, auto-wait, find, frames)
  sensitiveInputs,
  observe,
  findNodes,
  quietDom,
  ownerMetrics,
  rectsOf,
  hideOverlay,
  // #171 recording masks (read-only)
  recordMaskRects: (_self: unknown, ...extra: El[]) => recordMaskRects(document, isAuthMasked, extra),
  // #173 motion recording (read-only observers in this isolated world)
  motionStart,
  motionDrain: (_s: unknown, texts?: Record<string, string>) => motionDrain(texts),
  motionStop,
  // overlay
  showActivity,
  drawMarks,
  clearOverlay,
  version: () => 1,
};

export type PageLib = typeof api;

/** #186: functions whose first argument must be an element. */
const NEEDS_ELEMENT = [
  "info", "rectOf", "describeEl", "prepareAction", "hitTest", "frameOffset", "scrollIntoView",
  "setValue", "focusSelect", "focus", "valueOf", "selectOptions", "getChecked", "labelFor",
  "toggleTarget", "clickEl", "fieldInfo", "clickGateInfo", "submitLike", "requestSubmit", "comboOptions",
  "resolveFileInput", "clickSensitivity", "observe", "ownerMetrics", "syntheticDragTo", "syntheticClick", "syntheticHover",
];

installPage(api, NEEDS_ELEMENT);
