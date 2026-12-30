'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { askUsage, findPrograms } = require('../ask-claude.js');
const { tempDir, write } = require('./helpers.js');

const EXE = process.platform === 'win32' ? 'claude.exe' : 'claude';
/** A pretend Claude Code. FAKE_MODE says how it behaves. It writes down what it was asked. */
const FAKE = `
const fs = require('fs'), mode = process.argv[2], log = process.argv[3], seen = [];
const note = () => fs.writeFileSync(log, JSON.stringify({ pid: process.pid, args: process.argv.slice(4), env: process.env, cwd: process.cwd(), seen }));
note();
if (mode === 'quit') { console.error("error: unknown option '--x'"); process.exit(1); }
const say = (id, response, subtype = 'success') => JSON.stringify({ type: 'control_response', response: { subtype, request_id: id, ...(subtype === 'success' ? { response } : { error: 'Unsupported' }) } }) + '\\n';
const limits = [{ kind: 'session', percent: 2, resets_at: '2026-12-29T10:10:00+00:00' }, { kind: 'weekly_all', percent: 5, resets_at: null }];
const ANSWERS = { ok: { rate_limits_available: true, rate_limits: { limits } }, offline: { rate_limits_available: true, rate_limits: null }, signedout: { rate_limits_available: false, rate_limits: null },
  empty: { rate_limits_available: true, rate_limits: { limits: [] } } };
let text = '';
process.stdin.setEncoding('utf8').on('data', d => {
  text += d;
  for (let i; (i = text.indexOf('\\n')) >= 0;) {
    const q = JSON.parse(text.slice(0, i));
    text = text.slice(i + 1);
    seen.push(q);
    note();
    if (mode === 'silent') continue;
    if (q.request.subtype !== 'get_usage') { process.stdout.write('not json\\n{"type":"system"}\\n' + say(q.request_id, {})); continue; }
    if (mode === 'old') { process.stdout.write(say(q.request_id, null, 'error')); continue; }
    const s = say(q.request_id, ANSWERS[mode]);
    process.stdout.write(s.slice(0, 40));
    setTimeout(() => process.stdout.write(s.slice(40)), 30);
  }
}).on('end', () => { if (mode !== 'silent') process.exit(0); });
if (mode === 'silent') setInterval(() => {}, 1000);
`;

function fakes() {
  const dir = tempDir(), script = write(path.join(dir, 'fake.js'), FAKE);
  const log = mode => path.join(dir, `${mode}.json`);
  return { dir, program: (mode, cmd = process.execPath) => ({ cmd, args: [script, mode, log(mode)] }), told: mode => JSON.parse(fs.readFileSync(log(mode), 'utf8')) };
}
const gone = pid => { try { process.kill(pid, 0); return false; } catch { return true; } };

test('asks only for the usage, as the right account, without hooks and without a risk for your logs', async t => {
  const f = fakes(), before = { ...process.env };
  t.after(() => { for (const k of ['CLAUDECODE', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_GIT_BASH_PATH']) if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k]; });
  Object.assign(process.env, { CLAUDECODE: '1', CLAUDE_CONFIG_DIR: 'C:\\somewhere-else', ANTHROPIC_API_KEY: 'x', CLAUDE_CODE_GIT_BASH_PATH: 'C:\\bash.exe' });
  const r = await askUsage('D:\\work profile', { cwd: f.dir, programs: [f.program('ok')], env: {} });
  assert.deepEqual(r, { limits: [{ kind: 'session', name: 'Session (5hr)', percent: 2, resets: Date.parse('2026-12-29T10:10:00Z') }, { kind: 'weekly_all', name: 'Weekly (7 day)', percent: 5, resets: 0 }] });
  const { seen, env, args } = f.told('ok');
  assert.deepEqual(seen.map(q => [q.type, q.request.subtype]), [['control_request', 'initialize'], ['control_request', 'get_usage']], 'no message to a model');
  assert.deepEqual([env.CLAUDE_CONFIG_DIR, env.CLAUDECODE, env.ANTHROPIC_API_KEY, env.CLAUDE_CODE_GIT_BASH_PATH], ['D:\\work profile', undefined, undefined, 'C:\\bash.exe']);
  assert.equal(args[args.indexOf('--setting-sources') + 1], '');
  assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]), { disableAllHooks: true, cleanupPeriodDays: 36500 });
  assert.ok(args.includes('--no-session-persistence') && args.includes('--strict-mcp-config'));
  await askUsage('', { cwd: f.dir, programs: [f.program('ok')], env: {} });
  assert.equal(f.told('ok').env.CLAUDE_CONFIG_DIR, undefined, 'the normal account, not the one of a surrounding session');
});

test('every way it can fail has its own answer, and nothing keeps running', async () => {
  const f = fakes(), ask = (programs, wait) => askUsage('', { cwd: f.dir, programs, wait, env: {} });
  const got = await Promise.all([ask([]), ask([f.program('old')]), ask([f.program('quit')]), ask([f.program('ok', path.join(f.dir, 'no-such.exe'))]), ask([f.program('signedout')]), ask([f.program('empty')]), ask([f.program('offline')]), ask([f.program('silent')], 1500)]);
  assert.deepEqual(got.map(r => r.problem), ['missing', 'update', 'update', 'update', 'none', 'none', 'later', 'later']);
  const { pid } = f.told('silent');
  for (let i = 0; i < 30 && !gone(pid); i++) await new Promise(r => setTimeout(r, 100));
  assert.ok(gone(pid), 'a Claude that does not answer is closed');
  assert.deepEqual(await askUsage('', { programs: [f.program('ok')], env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } }), { problem: 'off' });
});

test('an old Claude Code next to a new one does not matter', async () => {
  const f = fakes(), programs = [f.program('old'), f.program('quit'), f.program('ok')];
  assert.equal((await askUsage('', { cwd: f.dir, programs, env: {} })).limits.length, 2);
  fs.rmSync(path.join(f.dir, 'ok.json'));
  assert.equal((await askUsage('', { cwd: f.dir, programs: [f.program('offline'), f.program('ok')], env: {} })).problem, 'later', 'no internet: no reason to try the others');
  assert.ok(!fs.existsSync(path.join(f.dir, 'ok.json')));
});

test('finds Claude Code in all usual places, the newest first', () => {
  const home = tempDir(), roaming = path.join(home, 'AppData', 'Roaming'), other = path.join(tempDir(), 'my tools');
  const pack = ['node_modules', '@anthropic-ai', 'claude-code'];
  const places = [path.join(home, '.local', 'bin', EXE), path.join(roaming, 'npm', ...pack, 'bin', 'claude.exe'), path.join(other, EXE), path.join(other, ...pack, 'cli.js'),
    path.join(home, '.vscode', 'extensions', 'anthropic.claude-code-2.1.358-win32-x64', 'resources', 'native-binary', EXE), path.join(home, '.cursor', 'extensions', 'anthropic.claude-code-2.1.300-win32-x64', 'resources', 'native-binary', EXE),
    path.join(roaming, 'Claude', 'claude-code', '2.1.355', 'abc', EXE), path.join(home, '.claude', 'local', ...pack, 'cli.js')];
  places.forEach((p, i) => { write(p, 'x'); const t = new Date(Date.now() - i * 60_000); fs.utimesSync(p, t, t); });
  write(path.join(home, '.vscode', 'extensions', 'someone.else-1.0.0', 'resources', 'native-binary', EXE), 'x');
  const env = { Path: [`"${other}"`, '.', 'tools', '', path.join(home, 'nothing here')].join(path.delimiter), [process.platform === 'win32' ? 'APPDATA' : 'XDG_CONFIG_HOME']: roaming };
  const got = findPrograms({ home, env });
  assert.deepEqual(got.map(p => p.args[0] || p.cmd), places);
  assert.equal(got[3].cmd, process.execPath, 'an older npm version is a script');
  assert.deepEqual(findPrograms({ home: path.join(home, 'nobody'), env: {} }), []);
});
