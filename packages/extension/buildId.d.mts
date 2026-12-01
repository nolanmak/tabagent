// Types for buildId.mjs (#224), which build.mjs runs with plain node.
export function buildIdFor(dir: string, env?: Record<string, string | undefined>): string;
export function stampManifest<M extends { version: string }>(manifest: M, buildId: string): M & { version_name: string };
