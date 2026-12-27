// The error codes (D14) and TabAgentError live in the core package, which the bridge, the extension and
// the protocol all share, so `instanceof` holds everywhere.
export * from "../../core/src/errors";
