'use strict';
// Makes a small pretend Claude folder in a temporary place, with log lines that look like the real ones.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dirs = [];
process.on('exit', () => { for (const d of dirs) try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows still holds it */ } });

/** A new empty folder that is removed when all tests of this file are done. */
function tempDir(base = os.tmpdir()) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(base), 'claude-watch-test-'));
  dirs.push(dir);
  return dir;
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

/** A made-up folder the way this system writes it: place('work/shop') is D:\work\shop on Windows and /work/shop on Linux. */
const place = p => (process.platform === 'win32' ? `D:\\${p.replace(/\//g, '\\')}` : `/${p}`);

let n = 0;
const common = (ts, more) => ({ uuid: `u${++n}`, timestamp: new Date(ts).toISOString(), entrypoint: 'cli', cwd: place('work/shop'), sessionId: 's', version: '2.1.358', gitBranch: 'HEAD', isSidechain: false, ...more });

/** Something you typed. */
const you = (ts, text, more) => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, origin: { kind: 'human' }, promptSource: 'typed', ...common(ts, more) });
/** One line of a reply. usage and tools are optional. */
const claude = (ts, id, { text, tools = [], stop = tools.length ? 'tool_use' : 'end_turn', model = 'claude-opus-5-6', usage = {}, ...more } = {}) => ({
  type: 'assistant',
  message: {
    id, role: 'assistant', model, stop_reason: stop,
    content: [...(text ? [{ type: 'text', text }] : []), ...tools.map(([tid, name, input]) => ({ type: 'tool_use', id: tid, name, input }))],
    usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, speed: 'standard', inference_geo: 'global', ...usage },
  },
  ...common(ts, more),
});
/** The answer of a tool. */
const result = (ts, tid, content = 'ok', more) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content }] }, toolUseResult: { stdout: content }, ...common(ts, more) });
const apiError = (ts, text) => ({ type: 'assistant', isApiErrorMessage: true, error: 'rate_limit', message: { id: `e${++n}`, model: '<synthetic>', role: 'assistant', stop_reason: 'stop_sequence', content: [{ type: 'text', text }], usage: { input_tokens: 0, output_tokens: 0 } }, ...common(ts) });
const title = customTitle => ({ type: 'custom-title', customTitle, sessionId: 's' });

const lines = list => list.map(x => JSON.stringify(x)).join('\n') + '\n';

/** Every file below a folder with its content and time, to prove that nothing was changed. */
function snapshot(dir) {
  const out = {};
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const f = path.join(e.parentPath, e.name);
    out[f] = `${fs.statSync(f).mtimeMs} ${fs.readFileSync(f, 'latin1')}`;
  }
  return out;
}

module.exports = { tempDir, write, place, you, claude, result, apiError, title, lines, snapshot };
