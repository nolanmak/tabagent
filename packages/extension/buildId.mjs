// #224: a build id for every extension build, so `tabagent extension reload` can show that new files loaded.
// It goes in manifest.version_name as "<version> build <id>" (protocol buildIdOf reads it back).
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

/** Same rule as the protocol's BuildIdSchema. */
const BUILD_ID_RE = /^[A-Za-z0-9._-]{1,40}$/;

function files(dir, root = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? files(p, root) : [relative(root, p).split(sep).join("/")];
  });
}

/**
 * TABAGENT_BUILD_ID if set, else the first 10 hex digits of a hash over every built file's path and bytes
 * (manifest.json excluded: it is written afterwards, carrying the id). Rebuilding unchanged sources keeps the id.
 */
export function buildIdFor(dir, env = process.env) {
  if (env.TABAGENT_BUILD_ID !== undefined) {
    const id = env.TABAGENT_BUILD_ID;
    if (!BUILD_ID_RE.test(id)) throw new Error(`TABAGENT_BUILD_ID ${JSON.stringify(id)} is not a valid build id: use 1-40 of A-Z a-z 0-9 . _ -`);
    return id;
  }
  const h = createHash("sha256");
  for (const f of files(dir).filter((f) => f !== "manifest.json").sort()) {
    h.update(f + "\0");
    h.update(readFileSync(join(dir, f)));
    h.update("\0");
  }
  return h.digest("hex").slice(0, 10);
}

export function stampManifest(manifest, buildId) {
  return { ...manifest, version_name: `${manifest.version} build ${buildId}` };
}
