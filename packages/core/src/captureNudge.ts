// A capture that Chrome never answers, and the nudge that gets it to answer.

/**
 * #207: how long a recording capture may go unanswered before it is nudged and asked again. Under memory
 * pressure on Linux, Page.captureScreenshot of a tab that is not on screen now and then never answers,
 * while a second request after a nudge answers at once. Twice this stays under RECORD_CAPTURE_MS.
 */
export const CAPTURE_NUDGE_MS = 1_000;

/**
 * #207: run `capture`; when it has not settled after `nudgeMs`, run `nudge` (its failure is ignored) and
 * `capture` once more. The first request to answer wins; it rejects only when both requests fail (with the
 * first one's error). A capture that fails before the delay rejects at once. Chrome-free: the driver passes
 * the CDP calls, and the recorder's frame budget still bounds the whole thing.
 */
export async function captureWithNudge<T>(capture: () => Promise<T>, nudge: () => Promise<void>, wait: (ms: number) => Promise<void>, nudgeMs = CAPTURE_NUDGE_MS): Promise<T> {
  const LATE = Symbol("late");
  const first = capture();
  first.catch(() => {});
  const quick = await Promise.race([first, wait(nudgeMs).then(() => LATE)]);
  if (quick !== LATE) return quick as T;
  await nudge().catch(() => {});
  const second = capture();
  second.catch(() => {});
  try {
    return await Promise.any([first, second]);
  } catch (e) {
    throw (e as AggregateError).errors?.[0] ?? e;
  }
}
