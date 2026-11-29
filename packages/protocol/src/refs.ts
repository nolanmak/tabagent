// Shared schema for element refs in tool params (#186).
//
// An empty or blank ref used to pass validation and reach the page, where code that tests
// `if (ref)` treated it as "no element" and crashed with a TypeError (INTERNAL). Every
// ref-taking param uses refParam(), so the bridge and the extension reject it as BAD_REQUEST.
import { z } from "zod";

export const REF_HINT = "Take a page.snapshot and pass one of its refs, e.g. e12";
/** The schema's own message carries the hint too: MCP clients see the SDK's validation text, not our hint field. */
export const EMPTY_REF_MESSAGE = `ref must not be empty. ${REF_HINT}`;

const nonBlank = (s: string) => s.trim() !== "";

/**
 * A non-blank element ref (trimmed). A refine rather than `.min(1)`: it validates the same in the
 * bridge, the extension and the MCP SDK, but adds nothing to tools/list (#30 core budget).
 */
export const refParam = () => z.string().trim().refine(nonBlank, EMPTY_REF_MESSAGE);

/** form.fill `fields`: keys are labels or refs, and none may be blank. Checked on the record, so the MCP SDK's error shows the message. */
export const fieldKeys = <V extends z.ZodType>(value: V) => z.record(z.string(), value).refine((f) => Object.keys(f).every(nonBlank), EMPTY_REF_MESSAGE);
