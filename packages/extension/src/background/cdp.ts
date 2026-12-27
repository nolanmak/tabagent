// TabAgent's use of the core CDP layer: its page library, its capture state, and the worker's listeners.
import { onCdpEvents, startCdp } from "@nolmak/tabagent-core/cdp";
import { onCdpEvent } from "./capture";

declare const PAGELIB_SRC: string | undefined;

startCdp({ pageScript: typeof PAGELIB_SRC === "string" ? PAGELIB_SRC : "", worldName: "__tabagent__" });
onCdpEvents(onCdpEvent);

export * from "@nolmak/tabagent-core/cdp";
