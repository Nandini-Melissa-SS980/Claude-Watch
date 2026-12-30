'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Usage } = require('../usage.js');
const { tempDir, write, snapshot } = require('./helpers.js');

const reset = '2026-12-30T16:00:00+00:00';
const config = (id, at, percent, more = {}) => JSON.stringify({ secret: 'do-not-show', oauthAccount: { accountUuid: id, emailAddress: `${id}@example.com` },
  cachedUsageUtilization: { accountUuid: id, fetchedAtMs: at, utilization: { limits: [{ kind: 'weekly_all', percent, resets_at: reset }, { kind: 'weekly_scoped', percent: 2, resets_at: reset, scope: { model: { display_name: 'Fable' } } }] } }, ...more });
const short = list => list.map(a => [a.email, a.limits.map(l => `${l.name} ${l.percent}`).join(', '), a.folders.join(' ')]);

/** A pretend home with a main folder and a profile. */
function home() {
  const dir = tempDir(), main = path.join(dir, '.claude'), work = path.join(dir, '.claude-work'), data = path.join(dir, 'data');
  for (const d of [main, work, data]) fs.mkdirSync(d);
  return { main, work, data, mainFile: path.join(dir, '.claude.json'), workFile: path.join(work, '.claude.json') };
}

test('shows every account, and gives out nothing else from the file', () => {
  const h = home();
  write(h.mainFile, config('anna', 1000, 77));
  write(h.workFile, config('bob', 2000, 4));
  const before = snapshot(h.work), list = new Usage(h.data).list([h.main, h.work]);
  assert.deepEqual(short(list), [['anna@example.com', 'Weekly (7 day) 77, Fable limit 2', '.claude'], ['bob@example.com', 'Weekly (7 day) 4, Fable limit 2', '.claude-work']]);
  assert.equal(list[0].limits[0].resets, Date.parse(reset));
  assert.doesNotMatch(JSON.stringify(list) + fs.readFileSync(path.join(h.data, 'usage.json'), 'utf8'), /do-not-show/);
  assert.deepEqual(snapshot(h.work), before);
});

test('remembers an account after a switch and a restart, and never goes back to older numbers', () => {
  const h = home();
  write(h.mainFile, config('anna', 5000, 77));
  new Usage(h.data).list([h.main]);
  write(h.mainFile, config('bob', 6000, 4));
  assert.deepEqual(short(new Usage(h.data).list([h.main])), [['bob@example.com', 'Weekly (7 day) 4, Fable limit 2', '.claude'], ['anna@example.com', 'Weekly (7 day) 77, Fable limit 2', '']]);
  write(h.workFile, config('bob', 3000, 1));
  assert.deepEqual(short(new Usage(h.data).list([h.main, h.work]))[0], ['bob@example.com', 'Weekly (7 day) 4, Fable limit 2', '.claude .claude-work']);
});

test('numbers of the account before the switch are not shown under the new name', () => {
  const h = home();
  write(h.mainFile, config('anna', 5000, 77, { oauthAccount: { accountUuid: 'bob', emailAddress: 'bob@example.com' } }));
  assert.deepEqual(short(new Usage(h.data).list([h.main])), [['bob@example.com', '', '.claude'], ['', 'Weekly (7 day) 77, Fable limit 2', '']]);
});

test('finds the file in every place where Claude can keep it, and the newest one counts', () => {
  const h = home(), older = path.join(h.main, '.config.json'), inside = path.join(h.main, '.claude.json'), u = new Usage(h.data);
  const age = (file, minutes) => { const t = new Date(Date.now() - minutes * 60_000); fs.utimesSync(file, t, t); };
  write(older, config('anna', 1000, 1));
  assert.deepEqual(short(u.list([h.main])), [['anna@example.com', 'Weekly (7 day) 1, Fable limit 2', '.claude']]);
  age(older, 30);
  write(h.mainFile, config('anna', 2000, 2));
  assert.equal(u.list([h.main])[0].limits[0].percent, 2);
  age(h.mainFile, 20);
  write(inside, config('anna', 3000, 3));
  assert.equal(u.list([h.main])[0].limits[0].percent, 3);
  write(path.join(path.dirname(h.work), '.claude.json'), config('carl', 9000, 9));
  assert.deepEqual(new Usage(tempDir()).list([h.work]), [], 'a profile never gets the account of the main folder');
});

test('other plans: limits per model or per place, new kinds, an API key instead of an account', () => {
  const h = home(), u = new Usage(h.data);
  const limits = [{ kind: 'weekly_scoped', percent: 5, scope: { model: null, surface: 'cowork' } }, { kind: 'monthly_all', percent: 6.6, resets_at: null }, { kind: 'x', percent: null }, null];
  write(h.mainFile, config('anna', 1000, 0, { cachedUsageUtilization: { accountUuid: 'anna', fetchedAtMs: 1000, utilization: { limits } } }));
  assert.deepEqual(short(u.list([h.main])), [['anna@example.com', 'Cowork limit 5, Monthly all limit 7', '.claude']]);
  write(h.workFile, JSON.stringify({ primaryApiKey: 'do-not-show', cachedUsageUtilization: null }));
  assert.deepEqual(new Usage(tempDir()).list([h.work]), []);
  write(h.workFile, config('bob', 1000, 0, { cachedUsageUtilization: { accountUuid: 'bob', fetchedAtMs: 1000, utilization: { seven_day: { utilization: 3 }, seven_day_opus: { utilization: 4 }, seven_day_sonnet: { utilization: 5 } } } }));
  assert.deepEqual(short(new Usage(tempDir()).list([h.work])), [['bob@example.com', 'Weekly (7 day) 3, Opus limit 4, Sonnet limit 5', '.claude-work']]);
});

test('older layout, half-written file, no file, no sign-in', () => {
  const h = home(), u = new Usage(h.data);
  assert.deepEqual(u.list([h.main, h.work]), []);
  write(h.workFile, '{}');
  assert.deepEqual(u.list([h.main, h.work]), []);
  write(h.mainFile, JSON.stringify({ oauthAccount: { accountUuid: 'a', emailAddress: 'a@example.com' }, cachedUsageUtilization: { accountUuid: 'a', fetchedAtMs: 1, utilization: { five_hour: { utilization: 6.9, resets_at: reset }, seven_day: null } } }));
  const want = [['a@example.com', 'Session (5hr) 7', '.claude']];
  assert.deepEqual(short(u.list([h.main])), want);
  write(h.mainFile, '{"oauthAcc');
  assert.deepEqual(short(u.list([h.main])), want);
});

// ---------------------------------------------------------------- live numbers

const live = percent => ({ limits: [{ kind: 'weekly_all', name: 'Weekly (7 day)', percent, resets: 0 }] });
/** Usage with a pretend clock and a pretend Claude. poll() is one look at the page. */
function watch(h, ask, folders = [h.main, h.work]) {
  const w = { t: Date.parse('2026-12-29T08:00:00Z'), calls: [] };
  w.usage = new Usage(h.data, { home: path.dirname(h.main), now: () => w.t, ask: async dir => { w.calls.push(dir === '' ? 'normal' : path.basename(dir)); return ask(dir, w); } });
  w.poll = async () => { w.usage.list(folders); await w.usage.busy; return w.usage.list(folders); };
  return w;
}

test('live numbers replace the saved ones, every 5 minutes, and once for an account in two folders', async () => {
  const h = home(), third = path.join(path.dirname(h.main), '.claude-third');
  write(h.mainFile, config('anna', 1000, 77));
  write(h.workFile, config('bob', 1000, 4));
  write(path.join(third, '.claude.json'), config('bob', 900, 3));
  let n = 77;
  const w = watch(h, dir => live(dir ? 5 : ++n), [h.main, h.work, third]);
  assert.equal(watch(h, () => new Promise(() => {})).usage.list([h.main])[0].problem, 'asking');
  assert.deepEqual(short(await w.poll()), [['anna@example.com', 'Weekly (7 day) 78', '.claude'], ['bob@example.com', 'Weekly (7 day) 5', '.claude-work .claude-third']]);
  assert.deepEqual(w.calls, ['normal', '.claude-work']);
  w.t += 4 * 60_000;
  await w.poll();
  assert.equal(w.calls.length, 2, 'not again so soon');
  w.t += 60_000;
  const list = await w.poll();
  assert.deepEqual([w.calls.length, list[0].limits[0].percent, list[0].at, list[0].problem], [4, 79, w.t, '']);
  assert.equal(new Usage(h.data).list([])[0].limits[0].percent, 79, 'remembered after a restart');
});

test('when Claude does not answer the old numbers stay, it says why, and it asks less and less often', async () => {
  const h = home();
  write(h.mainFile, config('anna', 1000, 77));
  let ok = false;
  const w = watch(h, () => { if (ok) return live(80); if (w.calls.length === 2) throw new Error('broken'); return { problem: 'none' }; }, [h.main]);
  assert.deepEqual((await w.poll()).map(a => [a.limits[0].percent, a.at, a.problem]), [[77, 1000, 'none']]);
  const waits = [];
  for (let i = 0; i < 6; i++) { const from = w.t, had = w.calls.length; while (w.calls.length === had) { w.t += 60_000; await w.poll(); } waits.push((w.t - from) / 60_000); }
  assert.deepEqual(waits, [5, 10, 20, 40, 60, 60]);
  ok = true;
  w.t += 60 * 60_000;
  assert.deepEqual((await w.poll()).map(a => [a.limits[0].percent, a.problem]), [[80, '']]);
  w.t += 5 * 60_000;
  await w.poll();
  assert.equal(w.calls.length, 9, 'back to every 5 minutes');
});

test('an answer that comes while you switch accounts is not used', async () => {
  const h = home();
  write(h.mainFile, config('anna', 1000, 77));
  const w = watch(h, () => { if (w.calls.length === 1) write(h.mainFile, config('bob', 1000, 4)); return live(w.calls.length * 10); }, [h.main]);
  w.usage.list([h.main]);
  await w.usage.busy;
  assert.deepEqual(short(w.usage.list([h.main])), [['bob@example.com', 'Weekly (7 day) 4, Fable limit 2', '.claude'], ['anna@example.com', 'Weekly (7 day) 77, Fable limit 2', '']]);
  await w.usage.busy;
  assert.deepEqual(short(w.usage.list([h.main]))[0], ['bob@example.com', 'Weekly (7 day) 20', '.claude'], 'the new account is asked at once');
});

test('never asks for somebody else on this computer or for a copy of a folder, and knows which folder is the normal one', async () => {
  const h = home(), users = path.dirname(h.main), me = path.join(users, 'me'), her = path.join(users, 'her'), copy = path.join(tempDir(), '.claude');
  const mine = path.join(me, '.claude'), hers = path.join(her, '.claude'), hersToo = path.join(her, '.claude-work');
  for (const [file, id] of [[path.join(me, '.claude.json'), 'me'], [path.join(her, '.claude.json'), 'her'], [path.join(hersToo, '.claude.json'), 'her2'], [path.join(path.dirname(copy), '.claude.json'), 'copy']]) write(file, config(id, 1000, 1));
  const ask = folders => require('../core.js').readUsage(folders, new Map(), me).map(a => [a.id, a.ask]);
  assert.deepEqual(ask([mine, hers, hersToo, copy]), [['me', ''], ['her', null], ['her2', null], ['copy', null]]);
  write(path.join(mine, '.claude.json'), config('me', 2000, 2));
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(mine, '.claude.json'), later, later);
  assert.deepEqual(ask([mine]), [['me', mine]], 'CLAUDE_CONFIG_DIR is set to the normal folder');
  const w = watch(h, () => live(9), [hers]);
  w.usage.home = me;
  assert.deepEqual((await w.poll()).map(a => [a.email, a.limits[0].percent, a.problem]), [['her@example.com', 1, '']]);
  assert.deepEqual(w.calls, []);
});
