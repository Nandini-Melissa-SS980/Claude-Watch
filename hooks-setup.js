'use strict';
// Adds Claude Watch's two hooks to the settings file of a Claude folder, or takes them out again. It is the only code here that
// changes a file in a Claude folder, it does so only when you ask for it, and it makes a backup first.

const fs = require('node:fs');
const path = require('node:path');

const SCRIPT = path.join(__dirname, 'claude-watch-hook.js');
const DAY = 24 * 60 * 60;                        // how long a question can wait for your reply, in seconds
const WIN = process.platform === 'win32';
const slash = p => (WIN ? p.replace(/\\/g, '/') : p);

const ours = h => !!h && Array.isArray(h.args) && /(?:^|[\\/])claude-watch-hook\.js$/.test(String(h.args[0]));
const wanted = () => {
  const run = (what, more) => ({ type: 'command', command: slash(process.execPath), args: [slash(SCRIPT), what], ...more, timeout: DAY });
  return {
    Stop: { hooks: [run('stop', { asyncRewake: true })] },                 // in the background: the session is not held up
    PermissionRequest: { hooks: [run('ask')] },                            // the question stays on your screen meanwhile
  };
};
/** Is this hook what we want? The order of its fields may differ, because other programs save this file too. On Windows D: is d:. */
function same(have, want) {
  const text = v => { const s = String(JSON.stringify(v)); return WIN ? s.toLowerCase() : s; };
  return !!have && Object.keys(want).every(k => text(have[k]) === text(want[k]));
}
/** If the settings file is a link to another place, that place is changed, so the link stays a link. */
function fileOf(folder) {
  const file = path.join(folder, 'settings.json');
  try { return fs.realpathSync(file); } catch { return file; }
}

function read(folder) {
  let text;
  try { text = fs.readFileSync(fileOf(folder), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { text: '', value: {} }; throw e; }
  const bare = text.replace(/^\uFEFF/, '');
  let value = null;
  try { value = JSON.parse(bare.trim() ? bare : '{}'); } catch { /* the check below says it */ }
  const isMap = v => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isMap(value) || (value.hooks !== undefined && !isMap(value.hooks))) throw new Error('The settings file does not look right, so nothing was changed.');
  return { text, value };
}

/** 'on', 'off', 'old' (they point to another copy of Claude Watch) or 'blocked' (hooks are turned off in this folder). */
function status(folder) {
  let value;
  try { ({ value } = read(folder)); } catch { return 'unreadable'; }
  if (value.disableAllHooks === true) return 'blocked';
  const want = wanted();
  const found = Object.keys(want).map(ev => (Array.isArray((value.hooks || {})[ev]) ? value.hooks[ev] : []).flatMap(g => (g && g.hooks) || []).find(ours));
  if (!found.some(Boolean)) return 'off';
  return Object.keys(want).every((ev, i) => same(found[i], want[ev].hooks[0])) ? 'on' : 'old';
}

/** The same settings without our hooks. Everything else stays as it is, in the same order. */
function without(value) {
  if (!value.hooks) return value;
  const hooks = {};
  for (const [ev, groups] of Object.entries(value.hooks)) {
    if (!Array.isArray(groups) || !groups.some(g => g && Array.isArray(g.hooks) && g.hooks.some(ours))) { hooks[ev] = groups; continue; }
    const rest = groups.map(g => (g && Array.isArray(g.hooks) && g.hooks.some(ours) ? { ...g, hooks: g.hooks.filter(h => !ours(h)) } : g)).filter(g => !g || !Array.isArray(g.hooks) || g.hooks.length);
    if (rest.length) hooks[ev] = rest;
  }
  const next = { ...value, hooks };
  if (!Object.keys(hooks).length) delete next.hooks;
  return next;
}

/** On Linux a settings file can be private, and root can set up the folder of somebody else: the new file gets the same owner and rights. */
function giveRights(file, { uid, gid, mode }) {
  if (WIN) return;
  if (process.getuid() === 0) fs.chownSync(file, uid, gid);
  fs.chmodSync(file, mode & 0o777);
}

function write(folder, change, now = new Date()) {
  const file = fileOf(folder);
  const { text, value } = read(folder);
  const next = change(value);
  if (JSON.stringify(next) === JSON.stringify(value)) return { changed: false, backup: '' };
  const indent = (/^\{\r?\n([ \t]+)"/.exec(text) || [])[1] || '  ';
  let out = JSON.stringify(next, null, indent);
  if (/\r\n/.test(text)) out = out.replace(/\n/g, '\r\n');
  if (!text || /\n$/.test(text)) out += /\r\n/.test(text) ? '\r\n' : '\n';
  if (text.startsWith('\uFEFF')) out = `\uFEFF${out}`;
  const rights = text ? fs.statSync(file) : { ...fs.statSync(folder), mode: 0o600 };
  let backup = '';
  if (text) {
    const p = n => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
    const name = `${file}.before-claude-watch-${stamp}`;
    backup = name;
    for (let i = 2; fs.existsSync(backup); i++) backup = `${name}-${i}`;       // never over an older backup
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
    giveRights(backup, rights);
    if (fs.readFileSync(backup, 'utf8') !== text) throw new Error('The backup is not the same as the settings file, so nothing was changed.');
  }
  // First a new file, then swap: a session that reads the settings never sees half a file.
  const temp = `${file}.claude-watch.tmp`;
  fs.writeFileSync(temp, out, { mode: 0o600 });
  try {
    giveRights(temp, rights);
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== text) throw new Error('Another program changed the settings file just now. Please try again.');
    fs.renameSync(temp, file);
  } catch (e) { fs.rmSync(temp, { force: true }); throw e; }
  return { changed: true, backup };
}

function add(folder, now) {
  return write(folder, value => {
    const base = without(value), hooks = { ...(base.hooks || {}) };
    for (const [ev, group] of Object.entries(wanted())) {
      if (hooks[ev] !== undefined && !Array.isArray(hooks[ev])) throw new Error('The hooks in the settings file do not look right, so nothing was changed.');
      hooks[ev] = [...(hooks[ev] || []), group];
    }
    return { ...base, hooks };
  }, now);
}
const remove = (folder, now) => write(folder, without, now);

module.exports = { status, add, remove, SCRIPT };
