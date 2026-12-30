'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { status, add, remove, SCRIPT } = require('../hooks-setup.js');
const { tempDir, write } = require('./helpers.js');

const WHEN = new Date(2026, 11, 28, 9, 5, 7);
const mine = { type: 'command', command: 'node my-own-hook.js', timeout: 5 };
const SETTINGS = { model: 'opus', permissions: { allow: ['Bash(npm test)'] }, hooks: { PermissionRequest: [{ matcher: 'Bash', hooks: [mine] }], Stop: [{ hooks: [mine] }], PostToolUse: [{ matcher: '*', hooks: [mine] }] }, statusLine: { type: 'command', command: 'x' } };

/** A pretend Claude folder. Its settings file has the given text. */
function folder(text) {
  const dir = tempDir();
  if (text !== undefined) write(path.join(dir, 'settings.json'), text);
  return dir;
}
const read = dir => fs.readFileSync(path.join(dir, 'settings.json'), 'utf8');

test('adds two hooks after yours, makes a backup, and taking them out gives the same file again', () => {
  const texts = { two: JSON.stringify(SETTINGS, null, 2), 'with a last line': `${JSON.stringify(SETTINGS, null, 2)}\n`, tabs: JSON.stringify(SETTINGS, null, '\t'), windows: JSON.stringify(SETTINGS, null, 4).replace(/\n/g, '\r\n'), 'byte order mark': `\uFEFF${JSON.stringify(SETTINGS, null, 2)}` };
  for (const [name, text] of Object.entries(texts)) {
    const dir = folder(text);
    assert.equal(status(dir), 'off', name);
    const r = add(dir, WHEN);
    assert.deepEqual(r, { changed: true, backup: path.join(dir, 'settings.json.before-claude-watch-2026-12-28-090507') });
    assert.equal(fs.readFileSync(r.backup, 'utf8'), text, `${name}: the backup is the same`);
    assert.equal(status(dir), 'on', name);
    const now = JSON.parse(read(dir).replace(/^\uFEFF/, ''));
    assert.deepEqual(Object.keys(now), Object.keys(SETTINGS));
    assert.deepEqual([now.hooks.Stop[0], now.hooks.PermissionRequest[0], now.hooks.PostToolUse], [SETTINGS.hooks.Stop[0], SETTINGS.hooks.PermissionRequest[0], SETTINGS.hooks.PostToolUse]);
    assert.deepEqual([now.hooks.Stop.length, now.hooks.PermissionRequest.length], [2, 2]);
    const [stop] = now.hooks.Stop[1].hooks, [ask] = now.hooks.PermissionRequest[1].hooks;
    assert.deepEqual([stop.args[1], stop.asyncRewake, ask.args[1], ask.asyncRewake], ['stop', true, 'ask', undefined]);
    assert.equal(path.resolve(stop.args[0]), SCRIPT);
    assert.equal(path.resolve(stop.command), process.execPath);
    assert.deepEqual(add(dir, WHEN), { changed: false, backup: '' }, 'a second time changes nothing');
    assert.equal(remove(dir, new Date(2026, 11, 28, 9, 5, 8)).changed, true);
    assert.equal(read(dir), text, `${name}: the same as before`);
    assert.deepEqual(remove(dir, WHEN), { changed: false, backup: '' });
    assert.equal(fs.readdirSync(dir).some(f => f.endsWith('.tmp')), false);
  }
});

test('works without a settings file, and mends hooks that point to an old place', () => {
  const dir = folder();
  assert.equal(status(dir), 'off');
  assert.deepEqual(add(dir, WHEN), { changed: true, backup: '' });
  assert.equal(status(dir), 'on');
  const old = JSON.parse(read(dir));
  old.hooks.Stop[0].hooks[0].args[0] = 'D:/old place/claude-watch-hook.js';
  write(path.join(dir, 'settings.json'), JSON.stringify(old, null, 2));
  assert.equal(status(dir), 'old');
  add(dir, WHEN);
  assert.equal(status(dir), 'on');
  assert.equal(JSON.parse(read(dir)).hooks.Stop.length, 1);
  // another program saved the file again: the fields in another order, and one of its own
  const again = JSON.parse(read(dir)), turned = Object.fromEntries(Object.entries(again.hooks.Stop[0].hooks[0]).reverse());
  if (process.platform === 'win32') turned.args = turned.args.map(a => a.toLowerCase());
  const save = more => { again.hooks.Stop[0].hooks[0] = { ...turned, ...more }; write(path.join(dir, 'settings.json'), JSON.stringify(again, null, 2)); return status(dir); };
  assert.deepEqual([save({ statusMessage: 'x' }), save({ asyncRewake: undefined }), save({ timeout: 60 })], ['on', 'old', 'old']);
  assert.equal(remove(dir, new Date()).changed, true);
  assert.equal(read(dir), '{}');
});

test('leaves a file alone that it does not understand', () => {
  for (const text of ['{ "model": "opus", ', '[]', '"x"', '{"hooks": []}', '{"hooks": {"Stop": "x"}}']) {
    const dir = folder(text);
    assert.throws(() => add(dir, WHEN), /nothing was changed/, text);
    assert.equal(read(dir), text);
    assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
  }
  assert.equal(status(folder('{ "model"')), 'unreadable');
  assert.equal(status(folder('{"disableAllHooks": true}')), 'blocked');
});

// ---------------------------------------------------------------- the small program that the hooks run

/** Runs it like Claude Code does. answers are what a pretend Claude Watch says, one for each question. */
async function run(t, kind, input, { answers, env = {}, raw } = {}) {
  const asked = [];
  const server = http.createServer((req, res) => {
    let s = '';
    req.on('data', d => { s += d; }).on('end', () => {
      asked.push({ url: req.url, header: req.headers['x-claude-watch'], host: req.headers.host, body: JSON.parse(s) });
      const a = answers[Math.min(asked.length, answers.length) - 1];
      if (a === 'break') return req.socket.destroy();
      setTimeout(() => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(a)); }, 60);
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  if (!answers) await new Promise(r => server.close(r)); else t.after(() => { server.closeAllConnections(); server.close(); });
  const kid = spawn(process.execPath, [SCRIPT, kind], { env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_WATCH_PORT: String(port), ...env } });
  let out = '', err = '';
  kid.stdout.on('data', d => { out += d; });
  kid.stderr.on('data', d => { err += d; });
  const start = Date.now();
  kid.stdin.end(raw === undefined ? JSON.stringify(input) : raw);
  const code = await new Promise(r => kid.on('close', r));
  return { code, out, err, asked, ms: Date.now() - start };
}
const STOP = { session_id: 'aaa', hook_event_name: 'Stop', last_assistant_message: 'Done. Shall I go on?' };
const QUESTIONS = [{ question: 'Which size?', header: 'Size', multiSelect: false, options: [{ label: 'Small' }, { label: 'Large' }] }, { question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Blue' }] }];
const ASK = { session_id: 'aaa', hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion', tool_input: { questions: QUESTIONS } };

test('the hook wakes a stopped session with your reply', async t => {
  const r = await run(t, 'stop', STOP, { answers: [{ say: 'Yes, “go on” – ünïcode' }] });
  assert.deepEqual([r.code, r.err, r.out], [2, 'Yes, “go on” – ünïcode', '']);
  assert.deepEqual(r.asked, [{ url: '/api/hook', header: 'hook', host: r.asked[0].host, body: { kind: 'stop', session: 'aaa', text: STOP.last_assistant_message } }]);
  assert.match(r.asked[0].host, /^127\.0\.0\.1:\d+$/);
});

test('the hook answers a question, and never allows or refuses a command by itself', async t => {
  const r = await run(t, 'ask', ASK, { answers: [{ answers: ['Large', ''] }] });
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.out), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: { questions: QUESTIONS, answers: { 'Which size?': 'Large' } } } } });
  assert.ok(Math.abs(r.asked[0].body.at - Date.now()) < 10_000);
  const bash = { ...ASK, tool_name: 'Bash', tool_input: { command: 'x'.repeat(9000), list: Array(50).fill('y') } };
  const none = await run(t, 'ask', bash, { answers: [{}] });
  assert.deepEqual([none.code, none.out, none.err], [0, '', '']);
  assert.deepEqual([none.asked[0].body.input.command.length, none.asked[0].body.input.list.length], [4000, 20], 'long texts are cut');
  const wrong = await run(t, 'ask', bash, { answers: [{ answers: ['yes'] }] });
  assert.deepEqual([wrong.code, wrong.out], [0, ''], 'even if it is told so');
});

test('the hook ends at once when Claude Watch is not running, for scripts, and for anything odd', async t => {
  const off = await run(t, 'stop', STOP);
  assert.deepEqual([off.code, off.out, off.err], [0, '', '']);
  assert.ok(off.ms < 3000, `${off.ms} ms`);
  for (const via of ['sdk-cli', 'sdk-ts', 'sdk-py']) assert.deepEqual((await run(t, 'stop', STOP, { answers: [{ say: 'x' }], env: { CLAUDE_CODE_ENTRYPOINT: via } })).asked, []);
  assert.deepEqual((await run(t, 'other', STOP, { answers: [{ say: 'x' }] })).code, 0);
  assert.deepEqual((await run(t, 'stop', null, { answers: [{ say: 'x' }], raw: 'not json' })).code, 0);
});

test('the hook asks again when Claude Watch was restarted in between', async t => {
  const r = await run(t, 'stop', STOP, { answers: ['break', { say: 'here I am' }] });
  assert.deepEqual([r.code, r.err, r.asked.length], [2, 'here I am', 2]);
});

test('Linux: a private settings file stays private', { skip: process.platform === 'win32' }, () => {
  const mode = file => (fs.statSync(file).mode & 0o777).toString(8);
  for (const m of [0o600, 0o664]) {
    const dir = folder('{\n  "model": "opus"\n}\n'), file = path.join(dir, 'settings.json');
    fs.chmodSync(file, m);
    const { backup } = add(dir);
    assert.deepEqual([mode(file), mode(backup)], [m.toString(8), m.toString(8)]);
  }
  const fresh = folder();
  add(fresh);
  assert.equal(mode(path.join(fresh, 'settings.json')), '600');
});

test('a settings file that is a link stays a link', t => {
  const folder = tempDir(), real = write(path.join(tempDir(), 'mine.json'), '{\n  "model": "opus"\n}\n');
  try { fs.symlinkSync(real, path.join(folder, 'settings.json')); } catch (e) { return t.skip(`Windows does not allow links here (${e.code})`); }
  const { backup } = add(folder);
  assert.equal(fs.lstatSync(path.join(folder, 'settings.json')).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(backup, 'utf8'), '{\n  "model": "opus"\n}\n');
  assert.equal(status(folder), 'on');
  remove(folder);
  assert.equal(fs.readFileSync(real, 'utf8'), '{\n  "model": "opus"\n}\n');
});
