// Shared schema for element refs in tool params (#186).
//
// An empty or blank ref used to pass validation and reach the page, where code that tests
// `if (ref)` treated it as "no element" and crashed with a TypeError (INTERNAL). Every
// ref-taking param uses refParam(), so the bridge and the extension reject it as BAD_REQUEST.
import { z } from "zod";

export const REF_HINT = "Take a page.snapshot and pass one of its refs, e.g. e12";
/** The schema's own message carries the hint too: MCP clients see the SDK's validation text, not our hint field. */
export const EMPTY_REF_MESSAGE = `ref must not be empty. ${REF_HINT}`;

/** A non-blank element ref (trimmed). Emits `minLength: 1` in the MCP JSON schema. */
export const refParam = () => z.string().trim().min(1, EMPTY_REF_MESSAGE);
