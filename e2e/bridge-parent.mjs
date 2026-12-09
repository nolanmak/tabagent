// Loaded only by the E2E harness. The worker keeps the write end of stdin open.
// The OS closes it even when the worker is killed with SIGKILL.
process.stdin.on("end", () => process.exit(0));
process.stdin.on("error", () => process.exit(1));
process.stdin.resume();
