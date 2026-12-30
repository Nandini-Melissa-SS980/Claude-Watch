'use strict';
// bundle.js: the zip for the team. It must carry everything a developer's computer needs, and never .env or data/.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { bundleFiles, makeZip, bundle } = require('../bundle.js');
const { tempDir, write } = require('./helpers.js');

const ROOT = path.join(__dirname, '..');

/** Reads a zip's central directory: name, Unix mode and content of every file. */
function unzip(file) {
  const b = fs.readFileSync(file);
  const end = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = b.readUInt16LE(end + 10);
  let p = b.readUInt32LE(end + 16);
  const out = {};
  for (let i = 0; i < count; i++) {
    assert.equal(b.readUInt32LE(p), 0x02014b50);
    const method = b.readUInt16LE(p + 10), packed = b.readUInt32LE(p + 20), size = b.readUInt32LE(p + 24), nl = b.readUInt16LE(p + 28), xl = b.readUInt16LE(p + 30), cl = b.readUInt16LE(p + 32);
    const mode = b.readUInt32LE(p + 38) >>> 16, local = b.readUInt32LE(p + 42), name = b.toString('utf8', p + 46, p + 46 + nl);
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const raw = b.subarray(start, start + packed);
    out[name] = { mode: mode & 0o777, body: method === 8 ? zlib.inflateRawSync(raw) : raw };
    assert.equal(out[name].body.length, size);
    p += 46 + nl + xl + cl;
  }
  return out;
}

test('the bundle list has the Kafa brain settings and the new files, and never .env, data/ or a zip', () => {
  const files = bundleFiles(ROOT);
  for (const f of ['CLAUDE.md', '.env.example', 'kafa-brain.json', 'video-words.txt', 'kafa-brain.js', 'bundle.js', 'server.js', 'video.js', 'video-tools.py', 'start.sh', 'start.bat', 'public/app.js', 'test/kafa-brain.test.js', 'test/bundle.test.js']) assert.ok(files.includes(f), f);
  assert.ok(!files.some(f => f === '.env' || f.startsWith('data/') || f.endsWith('.zip')), files.join(' '));
});

test('nothing in the bundle reaches Neon directly: developers use only the Kafa brain server (the user\'s rule, 2026-12-30)', () => {
  const files = bundleFiles(ROOT).filter(f => !f.startsWith('test/') && f !== 'CLAUDE.md');
  assert.ok(!files.includes('neon.js'));
  for (const f of files) {
    const body = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.ok(!/neon\.tech|DATABASE_URL|mcp__neon__/i.test(body), `${f} talks to Neon`);
  }
});

test('the zip keeps every name, its content, and gives .sh files the right to run', () => {
  const dir = tempDir();
  write(path.join(dir, 'start.sh'), '#!/bin/sh\necho hi\n');
  write(path.join(dir, 'public', 'app.js'), 'x'.repeat(5000));
  const out = path.join(tempDir(), 'b.zip');
  makeZip(dir, ['start.sh', 'public/app.js'], out);
  const z = unzip(out);
  assert.deepEqual(Object.keys(z), ['start.sh', 'public/app.js']);
  assert.equal(z['start.sh'].mode, 0o755);
  assert.equal(z['public/app.js'].mode, 0o644);
  assert.equal(z['public/app.js'].body.toString(), 'x'.repeat(5000));
});

test('no bundle without a team token in kafa-brain.json', () => {
  const dir = tempDir();
  write(path.join(dir, 'kafa-brain.json'), JSON.stringify({ url: 'http://192.168.1.9:4330/mcp?project=kafa-ai', token: '' }));
  assert.throws(() => bundle(dir, path.join(tempDir(), 'b.zip')), /token/);
  write(path.join(dir, 'kafa-brain.json'), JSON.stringify({ url: 'http://127.0.0.1:4330/mcp?project=kafa-ai', token: 'a'.repeat(64) }));
  assert.throws(() => bundle(dir, path.join(tempDir(), 'b.zip')), /127\.0\.0\.1/);
});
