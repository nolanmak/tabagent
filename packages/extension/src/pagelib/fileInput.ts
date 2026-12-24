// act.upload: which file input stands behind the element the agent named (#11, #230).
import { closestDeep, deepQueryAll, parentOf, type El, type Ret } from "@nolmak/tabagent-core/page/index";

/** How act.upload found its file input (#230). */
export type FileInputVia = "self" | "descendant" | "label" | "zone" | "page";
export type FileInputTarget = { el: number; via: FileInputVia } | { ambiguous: number; candidates: { el: number }[] } | null;

/** Levels the ancestor walk climbs looking for the drop zone or form container around `el` (#230). */
export const FILE_ZONE_LEVELS = 6;
const MAX_CANDIDATES = 5;

/**
 * act.upload: the file input behind `el` (#11, #230), tried in order: `el` itself; a descendant input;
 * the control of the label `el` is (or sits in); an input inside the nearest ancestor that has any, within
 * FILE_ZONE_LEVELS below the body; the only file input on the page. Several inputs at the first level that has one is
 * ambiguous: no input, the candidates listed so the agent can pick.
 */
export function resolveFileInput(el: El): Ret<FileInputTarget> {
  const isFile = (x: El | null | undefined): x is HTMLInputElement => !!x && x.tagName === "INPUT" && (x as HTMLInputElement).type === "file";
  const inputsIn = (root: ParentNode) => deepQueryAll(root, "input[type=file]").filter((x) => isFile(x));
  const one = (x: El, via: FileInputVia): Ret<FileInputTarget> => ({ value: { el: 0, via }, elements: [x] });
  const many = (xs: El[]): Ret<FileInputTarget> => {
    const shown = xs.slice(0, MAX_CANDIDATES);
    return { value: { ambiguous: xs.length, candidates: shown.map((_, i) => ({ el: i })) }, elements: shown };
  };
  if (isFile(el)) return one(el, "self");
  const inner = inputsIn(el);
  if (inner.length === 1) return one(inner[0], "descendant");
  if (inner.length > 1) return many(inner);
  const label = closestDeep(el, "label") as HTMLLabelElement | null;
  if (label && isFile(label.control as El | null)) return one(label.control as El, "label");
  let cur = parentOf(el);
  // The body is the page, not a zone: an input found only there is the page-wide case below.
  for (let i = 0; cur && cur !== el.ownerDocument.body && cur !== el.ownerDocument.documentElement && i < FILE_ZONE_LEVELS; i++, cur = parentOf(cur)) {
    const found = inputsIn(cur);
    if (found.length === 1) return one(found[0], "zone");
    if (found.length > 1) return many(found);
  }
  const all = inputsIn(document);
  if (all.length === 1) return one(all[0], "page");
  if (all.length > 1) return many(all);
  return { value: null, elements: [] };
}
