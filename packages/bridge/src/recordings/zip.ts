// #174: a minimal zip writer (deflate or store, no zip64) so `replay.zip` needs no dependency and no `zip` binary.
// Only regular files are added; symlinks are skipped so a recording can never pull in files from outside its folder.
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, writeSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { deflateRawSync } from "node:zlib";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Already-compressed formats are stored as they are. */
const STORED = /\.(jpe?g|png|webp|gz|zip)$/i;
const MAX_U32 = 0xffffffff;
const MAX_ENTRIES = 0xffff;

/** Regular files under `root`, relative with forward slashes, sorted; symlinks and `skip` names are left out. */
export function listFiles(root: string, skip: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const rel = relative(root, p).split(sep).join("/");
      if (skip.has(rel)) continue;
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.push(rel);
    }
  };
  walk(root);
  return out;
}

function dosTime(d: Date): { time: number; date: number } {
  const y = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** Write `files` (relative to `root`) into a zip at `out`. Returns the zip's size in bytes. */
export function writeZip(out: string, root: string, files: string[]): number {
  if (files.length > MAX_ENTRIES) throw new Error(`Too many files for replay.zip (${files.length})`);
  const fd = openSync(out, "w", 0o600);
  const central: Buffer[] = [];
  let offset = 0;
  const put = (b: Buffer) => {
    writeSync(fd, b);
    offset += b.length;
    if (offset > MAX_U32) throw new Error("replay.zip would be larger than 4 GB");
  };
  try {
    for (const rel of files) {
      const path = join(root, ...rel.split("/"));
      const data = readFileSync(path);
      const { time, date } = dosTime(lstatSync(path).mtime);
      const crc = crc32(data);
      let method = 0;
      let body: Buffer = data;
      if (!STORED.test(rel)) {
        const d = deflateRawSync(data);
        if (d.length < data.length) {
          method = 8;
          body = d;
        }
      }
      const name = Buffer.from(rel, "utf8");
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4); // version needed
      local.writeUInt16LE(0x0800, 6); // UTF-8 names
      local.writeUInt16LE(method, 8);
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(date, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(body.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(name.length, 26);
      local.writeUInt16LE(0, 28);
      const at = offset;
      put(local);
      put(name);
      put(body);
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(0x0314, 4); // made by: unix, 2.0
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(0x0800, 8);
      cd.writeUInt16LE(method, 10);
      cd.writeUInt16LE(time, 12);
      cd.writeUInt16LE(date, 14);
      cd.writeUInt32LE(crc, 16);
      cd.writeUInt32LE(body.length, 20);
      cd.writeUInt32LE(data.length, 24);
      cd.writeUInt16LE(name.length, 28);
      cd.writeUInt32LE((0o100644 << 16) >>> 0, 38); // -rw-r--r--
      cd.writeUInt32LE(at, 42);
      central.push(cd, name);
    }
    const cdStart = offset;
    for (const b of central) put(b);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(offset - cdStart, 12);
    end.writeUInt32LE(cdStart, 16);
    put(end);
    return offset;
  } finally {
    closeSync(fd);
  }
}
