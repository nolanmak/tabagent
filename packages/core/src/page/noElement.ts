// #186: marker thrown by pagelib when a function that acts on an element runs without one
// (a ref that resolved to nothing, or to a non-element node). The CDP and lite drivers turn it
// into REF_STALE instead of letting a TypeError surface as INTERNAL.
export const NO_ELEMENT = "TA_NO_ELEMENT";

export function isNoElement(e: unknown): boolean {
  return String((e as Error)?.message ?? e).includes(NO_ELEMENT);
}
