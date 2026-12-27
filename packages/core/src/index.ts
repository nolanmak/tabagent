// The package's one entry point. The engine behind it is not exported, so there is no way to act on a page
// that does not ask a guard. (TabAgent itself, in this repository, builds on the engine from source: its
// own router decides before a command reaches it.)
import type { Browser, BrowserOptions } from "./api";
import { createBrowser as create } from "./browser";

export type * from "./api";
export { TabAgentError, type ErrorCode } from "./errors";
export const createBrowser: (options: BrowserOptions) => Browser = create;
