'use strict';
/*
 * bundle.js: makes claude-watch.zip, the bundle for the team, the same way on Windows and Linux (Node.js only, no zip program).
 * The user's wish (2026-12-30): the 10 developers get Claude Watch as one bundle and their Claude sets it up from the files alone,
 * so every change must be in the bundle. The list below is the only list: a new file that matches it goes in by itself.
 *
 * In: CLAUDE.md, .env.example, kafa-brain.json (the Kafa Brain server address and the team token), video-words.txt, *.js, *.py, *.bat, *.sh,
 *     public/*, test/*.js. Never: .env (this computer's own settings), data/ (this computer's own data), the zip itself.
 * .sh files get the right to run (0755), the rest 0644, so nobody else can change them on a Linux computer.
 *
 *   node bundle.js [out.zip]     default: claude-watch.zip in this folder
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

/** The files of the bundle, relative, with forward slashes. */
function bundleFiles(dir = __dirname) {
  const top = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name)
    .filter(n => ['CLAUDE.md', '.env.example', 'kafa-brain.json', 'video-words.txt'].includes(n) || /\.(js|py|bat|sh)$/.test(n));
  const inside = (sub, test) => {
    try { return fs.readdirSync(path.join(dir, sub), { withFileTypes: true }).filter(e => e.isFile() && test(e.name)).map(e => `${sub}/${e.name}`); } catch { return []; }
  };
  return [...top.sort(), ...inside('public', () => true).sort(), ...inside('test', n => n.endsWith('.js')).sort()];
}

/** The time in the old DOS form a zip keeps. */
function dosTime(d) {
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}

/** Writes a zip of `files` (relative to `dir`) to `out`. Deflate, UTF-8 names, Unix rights. */
function makeZip(dir, files, out) {
  const parts = [], central = [];
  let offset = 0;
  for (const name of files) {
    const full = path.join(dir, ...name.split('/'));
    const body = fs.readFileSync(full);
    const packed = zlib.deflateRawSync(body, { level: 9 });
    const crc = zlib.crc32(body);
    const { time, date } = dosTime(fs.statSync(full).mtime);
    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(body.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    const mode = name.endsWith('.sh') ? 0o755 : 0o644;
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE((3 << 8) | 20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10);
    c.writeUInt16LE(time, 12); c.writeUInt16LE(date, 14); c.writeUInt32LE(crc, 16); c.writeUInt32LE(packed.length, 20); c.writeUInt32LE(body.length, 24);
    c.writeUInt16LE(nameBuf.length, 28); c.writeUInt32LE(((0o100000 | mode) << 16) >>> 0, 38); c.writeUInt32LE(offset, 42);
    parts.push(local, nameBuf, packed);
    central.push(c, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const size = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(size, 12); end.writeUInt32LE(offset, 16);
  fs.writeFileSync(`${out}.new`, Buffer.concat([...parts, ...central, end]));
  fs.renameSync(`${out}.new`, out);
}

/** Checks what a developer's computer needs, then makes the zip. Gives back the list of files. */
function bundle(dir = __dirname, out = path.join(dir, 'claude-watch.zip')) {
  let team;
  try { team = JSON.parse(fs.readFileSync(path.join(dir, 'kafa-brain.json'), 'utf8')); } catch { throw new Error('kafa-brain.json is missing or not valid JSON: developers would not find the Kafa brain.'); }
  if (!team.token || String(team.token).length < 24) throw new Error('kafa-brain.json has no team token (KAFA_TOKEN from kafa-brain/.env).');
  let host = '';
  try { host = new URL(team.url).hostname; } catch { throw new Error('kafa-brain.json has no valid url.'); }
  if (/^(127\.|localhost$|::1$|\[::1\]$)/.test(host)) throw new Error(`kafa-brain.json points to ${host}, which on a developer's computer is that computer itself. Use the server computer's network address.`);
  for (const f of ['start.sh', 'phone.sh']) {
    try { if (fs.readFileSync(path.join(dir, f), 'utf8').includes('\r')) throw new Error(`${f} has Windows line ends; Linux needs LF.`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  const files = bundleFiles(dir);
  makeZip(dir, files, out);
  return files;
}

module.exports = { bundleFiles, makeZip, bundle };

if (require.main === module) {
  const out = path.resolve(process.argv[2] || path.join(__dirname, 'claude-watch.zip'));
  try {
    const files = bundle(__dirname, out);
    console.log(`\n  Made ${out}\n  ${files.length} files, with kafa-brain.json. Not in it: .env and data/.\n  Share it only with the team: it holds the team token.\n`);
  } catch (e) { console.error(`\n  No bundle made: ${e.message}\n`); process.exit(1); }
}
