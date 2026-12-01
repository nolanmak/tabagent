// #186: marker thrown by pagelib when a function that acts on an element runs without one
// (a ref that resolved to nothing, or to a non-element node). The CDP and lite drivers turn it
// into REF_STALE instead of letting a TypeError surface as INTERNAL.
export const NO_ELEMENT = "TA_NO_ELEMENT";

/** pagelib functions whose first argument must be an element. */
export const NEEDS_ELEMENT: ReadonlySet<string> = new Set([
  "info",
  "workflowTarget",
  "rectOf",
  "describeEl",
  "prepareAction",
  "hitTest",
  "frameOffset",
  "scrollIntoView",
  "setValue",
  "focusSelect",
  "focus",
  "valueOf",
  "selectOptions",
  "getChecked",
  "labelFor",
  "toggleTarget",
  "clickEl",
  "fieldInfo",
  "clickGateInfo",
  "submitLike",
  "requestSubmit",
  "comboOptions",
  "resolveFileInput",
  "clickSensitivity",
  "observe",
  "ownerMetrics",
  "syntheticDragTo",
  "syntheticClick",
  "syntheticHover",
]);

export function isNoElement(e: unknown): boolean {
  return String((e as Error)?.message ?? e).includes(NO_ELEMENT);
}
