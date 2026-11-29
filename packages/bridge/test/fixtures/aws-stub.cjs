#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports -- copied to a bare `aws` file, which Node runs as CommonJS */
// #174: a stand-in `aws` for tests. Records argv to calls.log next to itself and emulates the few commands the
// S3 uploader runs against a fake bucket folder (`s3/<bucket>/<key>` next to this file). Canned answers and
// failures come from files next to it: pab.json / pab.stderr (s3api get-public-access-block) and
// fail-<n> (the n-th `s3 cp` call fails with that stderr).
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
const dir = path.dirname(process.argv[1]);
fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify(argv) + "\n");
const read = (f) => {
  try {
    return fs.readFileSync(path.join(dir, f), "utf8");
  } catch {
    return null;
  }
};
const dest = (uri) => {
  const m = /^s3:\/\/([^/]+)\/(.*)$/.exec(uri);
  if (!m) {
    process.stderr.write("bad s3 uri " + uri + "\n");
    process.exit(2);
  }
  return path.join(dir, "s3", m[1], ...m[2].split("/").filter(Boolean));
};
if (argv[0] === "s3" && argv[1] === "cp") {
  const n = (Number(read("cp.count") || 0) || 0) + 1;
  fs.writeFileSync(path.join(dir, "cp.count"), String(n));
  const fail = read("fail-" + n);
  if (fail !== null) {
    process.stderr.write(fail);
    process.exit(1);
  }
  const pos = [];
  const excludes = new Set();
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--exclude") excludes.add(argv[++i]);
    else if (["--sse", "--sse-kms-key-id", "--profile", "--region"].includes(a)) i++;
    else if (!a.startsWith("--")) pos.push(a);
  }
  const [src, dst] = pos;
  if (argv.includes("--recursive")) {
    const walk = (d, rel) => {
      for (const name of fs.readdirSync(d)) {
        const r = rel ? rel + "/" + name : name;
        if (excludes.has(r)) continue;
        const p = path.join(d, name);
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(p, r);
        else {
          const out = path.join(dest(dst), ...r.split("/"));
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.copyFileSync(p, out);
        }
      }
    };
    walk(src, "");
  } else {
    const out = dest(dst);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.copyFileSync(src, out);
  }
  process.exit(0);
}
if (argv[0] === "s3" && argv[1] === "presign") {
  const m = /^s3:\/\/([^/]+)\/(.*)$/.exec(argv[2]);
  const exp = argv[argv.indexOf("--expires-in") + 1];
  process.stdout.write(`https://${m[1]}.s3.us-east-1.amazonaws.com/${m[2]}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=STUBKEY%2F20261128%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20261128T000000Z&X-Amz-Expires=${exp}&X-Amz-SignedHeaders=host&X-Amz-Signature=deadbeef\n`);
  process.exit(0);
}
if (argv[0] === "s3api" && argv[1] === "get-public-access-block") {
  const err = read("pab.stderr");
  if (err !== null) {
    process.stderr.write(err);
    process.exit(254);
  }
  process.stdout.write(
    read("pab.json") ?? JSON.stringify({ PublicAccessBlockConfiguration: { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true } }),
  );
  process.exit(0);
}
process.stderr.write("aws stub: unexpected " + argv.join(" ") + "\n");
process.exit(2);
