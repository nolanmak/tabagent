// What the core's background may call in a page: reads, and the gate that every action goes through.
// Nothing here acts on the page except by way of a checked gate.
import { captchaDetectApi } from "./captcha";
import { tableRows, text } from "./extract";
import { gateCheck, gateClose, gateOpen, gateScroll, gateSet, here, scrollState } from "./gate";
import { clearOverlay, drawMarks, findNodes, hideOverlay, info, observe, ownerMetrics, quietDom, rectOf, rectsOf, scrollIntoView, sensitiveInputs, showActivity, waitText } from "./index";

/** The functions below that must have an element to work on. */
export const NEEDS_ELEMENT = ["info", "rectOf", "scrollIntoView", "observe", "ownerMetrics"];

export const pageApi = {
  ...captchaDetectApi,
  here,
  gateCheck,
  gateOpen,
  gateClose,
  gateSet,
  gateScroll,
  scrollState,
  info,
  observe,
  rectOf,
  rectsOf,
  ownerMetrics,
  findNodes,
  sensitiveInputs,
  text,
  tableRows,
  waitText,
  quietDom,
  scrollIntoView,
  // overlay
  showActivity,
  hideOverlay,
  drawMarks,
  clearOverlay,
};
