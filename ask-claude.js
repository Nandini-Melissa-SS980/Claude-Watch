'use strict';
/*
 * ask-claude.js: live usage numbers. It starts the Claude Code of this computer, hidden, for about two seconds and asks it
 * how much of the plan is used: the same question as the usage panel in VS Code. Claude itself asks Anthropic, with its own
 * sign-in. This file never sees a password or a key, sends nothing from your logs, and no model is asked, so it costs no tokens.
 *
 * "get_usage" is not documented by Anthropic and can change. Then the page keeps showing the numbers that Claude saved.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const core = require('./core.js');

const EXE = process.platform === 'win32' ? 'claude.exe' : 'claude';
const WAIT = 20_000;

/*
 * None of your settings are loaded, so no plugin and no MCP server starts. Two things are said on purpose:
 * no hooks, and keep all logs. Without your own "cleanupPeriodDays" Claude could remove logs after 30 days.
 */
const ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config',
  '--settings', JSON.stringify({ disableAllHooks: true, cleanupPeriodDays: 36500 })];
const QUESTIONS = [['start', { subtype: 'initialize' }], ['usage', { subtype: 'get_usage', skip_behaviors: true }]]
  .map(([request_id, request]) => `${JSON.stringify({ type: 'control_request', request_id, request })}\n`).join('');

const list = dir => { try { return fs.readdirSync(dir); } catch { return []; } };

/** Every Claude Code on this computer, the newest first: the normal install, npm, VS Code and its relatives, and the desktop app. */
function findPrograms({ home = os.homedir(), env = process.env } = {}) {
  const found = new Map();
  const add = (file, script) => {
    try {
      const s = fs.statSync(file);
      if (s.isFile() && s.size) found.set(core.pathKey(file), { cmd: script ? process.execPath : file, args: script ? [file] : [], at: s.mtimeMs });
    } catch { /* not there */ }
  };
  const npm = dir => {
    const pack = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code');
    for (const n of new Set([EXE, 'claude.exe'])) add(path.join(pack, 'bin', n));          // npm calls it claude.exe on Linux too
    add(path.join(pack, 'cli.js'), true);
  };
  const value = name => { const k = Object.keys(env).find(x => x.toLowerCase() === name); return k ? env[k] : ''; };
  const apps = process.platform === 'win32' ? value('appdata') || path.join(home, 'AppData', 'Roaming') : value('xdg_config_home') || path.join(home, '.config');
  add(path.join(home, '.local', 'bin', EXE));
  npm(path.join(apps, 'npm'));
  npm(path.join(home, '.claude', 'local'));
  for (const part of value('path').split(path.delimiter)) {
    const dir = part.trim().replace(/^"|"$/g, '');
    if (path.isAbsolute(dir)) { add(path.join(dir, EXE)); npm(dir); }
  }
  for (const n of list(home)) {                    // .vscode, .cursor, .windsurf and so on
    if (!n.startsWith('.')) continue;
    const dir = path.join(home, n, 'extensions');
    for (const x of list(dir)) if (x.startsWith('anthropic.claude-code-')) add(path.join(dir, x, 'resources', 'native-binary', EXE));
  }
  const desktop = path.join(apps, 'Claude', 'claude-code');
  for (const v of list(desktop)) for (const x of ['', ...list(path.join(desktop, v))]) add(path.join(desktop, v, x, EXE));
  return [...found.values()].sort((a, b) => b.at - a.at);
}

/** Nothing of a surrounding Claude session, and no API key: the question is about the plan of the signed-in account. */
function cleanEnv(dir, from = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(from)) {
    if (!/^(CLAUDE|ANTHROPIC|MCP_|NODE_OPTIONS)/i.test(k) || /^CLAUDE_CODE_(GIT_BASH_PATH|CERT_STORE|CLIENT_(CERT|KEY|KEY_PASSPHRASE))$/i.test(k)) env[k] = v;
  }
  if (dir) env.CLAUDE_CONFIG_DIR = dir;
  return { ...env, DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1' };
}

function askOne(program, dir, cwd, wait) {
  return new Promise(resolve => {
    let child, timer, text = '', over = false;
    const end = result => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      if (child && child.pid) {
        child.stdin.end();                         // it closes by itself now
        setTimeout(() => { if (child.exitCode === null) child.kill(); }, result.problem === 'later' ? 0 : 5000).unref();
      }
      resolve(result);
    };
    try { child = spawn(program.cmd, [...program.args, ...ARGS], { cwd, env: cleanEnv(dir), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }); } catch { return end({ problem: 'update' }); }
    timer = setTimeout(() => end({ problem: 'later' }), wait);
    child.on('error', () => end({ problem: 'update' }));
    child.on('close', () => end({ problem: 'update' }));               // it ended without an answer, for example because it is too old
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8').on('data', d => {
      text += d;
      for (let i; (i = text.indexOf('\n')) >= 0;) {
        const line = text.slice(0, i);
        text = text.slice(i + 1);
        let r;
        try { r = JSON.parse(line).response; } catch { continue; }
        if (!r || r.request_id !== 'usage') continue;
        if (r.subtype !== 'success') return end({ problem: 'update' });
        const said = r.response || {}, limits = core.limitsIn(said.rate_limits);
        return end(limits.length ? { limits } : { problem: said.rate_limits_available && !said.rate_limits ? 'later' : 'none' });
      }
      return undefined;
    });
    child.stdin.write(QUESTIONS);
    return undefined;
  });
}

let good = '';                                     // the program that answered last time is asked first
/**
 * The limits of the account that is signed in. dir is the folder of a profile, or '' for the normal one.
 * { limits } or { problem }: 'missing' no Claude Code here, 'update' it does not know the question, 'none' it has no numbers, 'later' no answer now, 'off' you want less traffic.
 */
async function askUsage(dir, { cwd, programs = findPrograms(), wait = WAIT, env = process.env } = {}) {
  if (/^(1|true|yes|on)$/i.test(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC || '')) return { problem: 'off' };
  let result = { problem: 'missing' };
  for (const p of [...programs].sort((a, b) => (b.cmd === good) - (a.cmd === good)).slice(0, 4)) {
    result = await askOne(p, dir, cwd, wait);
    if (result.limits) good = p.cmd;
    if (result.problem !== 'update') break;
  }
  return result;
}

module.exports = { askUsage, findPrograms, cleanEnv };
