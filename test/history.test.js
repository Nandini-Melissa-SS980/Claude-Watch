'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const core = require('../core.js');
const prices = require('../prices.js');
const { History, toCsv, rangeStart, dayOf, startWorker } = require('../history.js');
const { tempDir, write, place, you, claude, result, lines, snapshot } = require('./helpers.js');

const MIN = 60_000, HOUR = 60 * MIN;
const NOON = new Date(2026, 11, 24, 12, 0, 0).getTime();
const K = 1000, M = 1_000_000;

/** A pretend Claude folder with these logs, read into a new history file. */
function setup(t, logs) {
  const dir = tempDir(), folder = path.join(dir, '.claude');
  const put = (name, list) => write(path.join(folder, 'projects', 'p', name), typeof list === 'string' ? list : lines(list));
  for (const [name, list] of Object.entries(logs)) put(name, list);
  const history = new History(path.join(dir, 'data', 'history.db'));
  t.after(() => history.close());
  const repos = new core.Repos();
  const read = () => history.transaction(() => core.listLogs([folder]).sort((a, b) => a.file.localeCompare(b.file)).reduce((n, f) => n + history.read(f, repos), 0));
  read();
  const report = (range = 'all', more = {}) => history.report({ range, now: NOON + HOUR, ...more });
  return { dir, folder, history, put, read, report };
}
const turn = (at, id, usage, more) => [you(at, 'go', more), claude(at + MIN, id, { text: 'Done.', usage, ...more })];

test('a message is counted once: over several lines, in copied logs, and when it is read again', t => {
  const usage = { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50, cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 30 } };
  const first = [you(NOON, 'go'), claude(NOON + MIN, 'm1', { text: 'a', usage, stop: 'tool_use', tools: [['t', 'Read', {}]] }), claude(NOON + MIN, 'm1', { text: 'b', usage })];
  const s = setup(t, { 'a.jsonl': first, 'b.jsonl': [...first, ...turn(NOON + 9 * MIN, 'm2', { output_tokens: 7 })] });
  const all = s.report().total;
  assert.deepEqual([all.tin, all.w5, all.w1, all.read, all.out, all.sessions], [10, 20, 30, 1000, 107, 2]);
  s.read();
  assert.equal(s.report().total.out, 107, 'nothing new, nothing added');
  assert.equal(s.read(), 0, 'and nothing is read twice');
});

test('new lines are added, and a message that grew counts with its last size', t => {
  const s = setup(t, { 'a.jsonl': [you(NOON, 'go'), claude(NOON + MIN, 'm1', { text: 'x', stop: null, usage: { input_tokens: 5, output_tokens: 3 } })] });
  const file = path.join(s.folder, 'projects', 'p', 'a.jsonl');
  fs.appendFileSync(file, lines([claude(NOON + MIN, 'm1', { text: 'x y', usage: { input_tokens: 5, output_tokens: 40 } }), ...turn(NOON + 5 * MIN, 'm2', { output_tokens: 2 })]));
  s.read();
  assert.deepEqual([s.report().total.tin, s.report().total.out], [5, 42]);
});

test('helper agents belong to their session: tokens add up, overlapping time does not', t => {
  const s = setup(t, {
    'a.jsonl': [you(NOON, 'go'), claude(NOON + MIN, 'm1', { tools: [['t1', 'Agent', { description: 'x' }]], usage: { output_tokens: 1 } }), result(NOON + 6 * MIN, 't1'), claude(NOON + 7 * MIN, 'm2', { text: 'ok', usage: { output_tokens: 1 } })],
    'a/subagents/agent-1.jsonl': [you(NOON + MIN, 'x', { isSidechain: true }), claude(NOON + 5 * MIN, 'm3', { text: 'ok', usage: { output_tokens: 10 }, isSidechain: true })],
    'a/subagents/workflows/wf_1/agent-2.jsonl': [you(NOON + 2 * MIN, 'x', { isSidechain: true }), claude(NOON + 4 * MIN, 'm4', { text: 'ok', usage: { output_tokens: 10 }, isSidechain: true })],
  });
  const r = s.report().total;
  assert.deepEqual([r.sessions, r.out, r.ms], [1, 22, 7 * MIN]);
});

test('working time: only inside a turn, a long silence counts for 10 minutes, and not while Claude waits for your answer', t => {
  const s = setup(t, {
    'a.jsonl': [...turn(NOON - 5 * HOUR, 'm1', {}), ...turn(NOON - 3 * HOUR, 'm2', {}),                                    // 1 + 1 minutes; the time between does not count
      you(NOON - 2 * HOUR, 'go'), claude(NOON - 2 * HOUR + MIN, 'm3', { tools: [['t1', 'Bash', { command: 'x' }]] }),       // 1 minute
      result(NOON - HOUR, 't1'), claude(NOON - HOUR + MIN, 'm4', { tools: [['t2', 'AskUserQuestion', { questions: [] }]] }),      // 10 + 1 minutes
      result(NOON - HOUR + 9 * MIN, 't2'), claude(NOON - HOUR + 11 * MIN, 'm5', { text: 'ok' })],                              // 2 minutes, not the 8 before the answer
  });
  assert.equal(s.report().total.ms / MIN, 16);
});

test('today starts at midnight, and work over midnight is split', t => {
  const midnight = core.startOfDay(NOON);
  const s = setup(t, { 'a.jsonl': turn(midnight - MIN / 2, 'm1', { output_tokens: 5 }), 'b.jsonl': turn(midnight - 40 * 24 * HOUR, 'm2', { output_tokens: 9 }) });
  assert.deepEqual([s.report('today').total.sessions, s.report('today').total.ms, s.report('today').total.out], [1, MIN / 2, 5]);
  assert.deepEqual([s.report('30d').total.sessions, s.report('all').total.sessions], [1, 2]);
  assert.equal(rangeStart('today', NOON), midnight);
  assert.deepEqual([dayOf(rangeStart('7d', NOON)), dayOf(rangeStart('30d', NOON)), rangeStart('all', NOON)], ['2026-12-18', '2026-11-25', 0]);
});

test('the estimated cost follows the price list', t => {
  const cost = (model, usage) => prices.cost(prices.priceKey(model, usage), { tin: usage.input_tokens || 0, w5: 0, w1: 0, read: usage.cache_read_input_tokens || 0, out: usage.output_tokens || 0, web: 0 });
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
  near(cost('claude-opus-5-6', { input_tokens: M, output_tokens: M }), 24);
  near(cost('claude-opus-4-5-20251101', { output_tokens: M }), 25);
  near(cost('us.anthropic.claude-sonnet-5-6-v1:0', { input_tokens: M }), 2);
  near(cost('claude-haiku-5-5', { input_tokens: 100 * K }), 0.01);
  near(cost('claude-haiku-5-5', { input_tokens: 1, cache_read_input_tokens: 100 * K }), (0.5 + 100 * K * 0.05) / M);        // over 100,000 with the cache
  near(cost('claude-opus-5-6', { output_tokens: M, speed: 'fast' }), 40);
  near(cost('claude-opus-5-6', { output_tokens: M, inference_geo: 'us' }), 22);
  assert.equal(cost('claude-future-9', { output_tokens: M }), null);
  near(prices.cost('claude-opus-5-6', { tin: 0, w5: M, w1: M, read: M, out: 0, web: 100 }), 5 + 8 + 0.2 + 1);

  const s = setup(t, { 'a.jsonl': [...turn(NOON, 'm1', { output_tokens: M }), claude(NOON + 2 * MIN, 'm2', { text: 'x', model: 'claude-future-9', usage: { output_tokens: 5 } })] });
  const r = s.report();
  near(r.total.cost, 20);
  assert.deepEqual(r.unknownModels, ['claude-future-9'], 'a model without a price is named, not guessed');
});

test('per repo: worktrees under their main repo, also when they are deleted, and a parent folder under the repo of the session', t => {
  const dir = tempDir(__dirname);
  const shop = path.join(dir, 'shop'), blog = path.join(dir, 'blog'), wt = path.join(dir, 'shop-fix'), gone = path.join(dir, 'gone'), gone2 = path.join(dir, 'gone2');
  for (const r of [shop, blog]) write(path.join(r, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(shop, '.git', 'worktrees', 'fix', 'HEAD'), 'ref: refs/heads/fix\n');
  write(path.join(wt, '.git'), `gitdir: ${path.join(shop, '.git', 'worktrees', 'fix')}\n`);
  const at = cwd => ({ cwd });
  const s = setup(t, {
    'a.jsonl': turn(NOON, 'm1', { output_tokens: 1 }, at(shop)),
    'b.jsonl': turn(NOON, 'm2', { output_tokens: 10 }, at(path.join(wt, 'src'))),
    'c.jsonl': turn(NOON, 'm3', { output_tokens: 100 }, at(path.join(gone, 'src'))),
    'd.jsonl': [you(NOON, 'x', at(shop)), claude(NOON, 'm4', { ...at(shop), tools: [['t1', 'Bash', { command: `git worktree add "${gone}" main` }], ['t2', 'Bash', { command: `git -C "${gone}" worktree add "${gone2}"` }]], usage: { output_tokens: 1000 } })],
    'e.jsonl': turn(NOON, 'm5', { output_tokens: 10_000 }, at(gone2)),
    'f.jsonl': [...turn(NOON, 'm6', { output_tokens: 7 }, at(dir)), ...turn(NOON + 2 * MIN, 'm7', { output_tokens: 1 }, at(blog))],
  });
  const rows = Object.fromEntries(s.report().rows.map(r => [r.name, r.out]));
  assert.deepEqual(rows, { shop: 11_111, blog: 8 });
});

test('the four counts per repo, and automatic runs are kept apart', t => {
  const s = setup(t, { 'a.jsonl': turn(NOON, 'm1', { output_tokens: M }), 'b.jsonl': turn(NOON, 'm2', {}), 'c.jsonl': turn(NOON, 'm3', {}), 'robot.jsonl': turn(NOON, 'm4', { output_tokens: M }, { entrypoint: 'sdk-cli' }) });
  const repo = { key: core.pathKey(place('work/shop')), name: 'shop', root: place('work/shop'), isRepo: false };
  const live = [['a', 'needs'], ['b', 'working'], ['new', 'stuck'], ['c', 'finished']].map(([id, state]) => ({ id, state, repo, auto: false, since: NOON }));
  const r = s.report('today', { live });
  assert.equal(r.rows.length, 1);
  const { needs, working, stuck, finished, sessions, cost } = r.rows[0];
  assert.deepEqual({ needs, working, stuck, finished, sessions, cost }, { needs: 1, working: 1, stuck: 1, finished: 1, sessions: 3, cost: 20 });
  assert.deepEqual([r.autoRuns.sessions, r.autoRuns.cost, r.autoRuns.included], [1, 20, false]);
  const both = s.report('today', { live, auto: true });
  assert.deepEqual([both.total.sessions, both.total.cost], [4, 40]);
});

test('the CSV is safe to open in Excel', () => {
  const row = { name: '=HYPERLINK("http://x")', root: 'D:\\a, b', needs: 1, working: 0, stuck: 0, finished: 2, sessions: 3, ms: 90 * MIN, tin: 1, w5: 2, w1: 3, read: 4, out: 5, tokens: 15, cost: 1.239 };
  const csv = toCsv({ rows: [row], total: { ...row, name: 'Total', root: '' } });
  const [head, first, total] = csv.split('\r\n');
  assert.ok(head.startsWith('\ufeffRepo,Folder,Needs you now') && head.includes('not your bill'));
  assert.equal(first, '"\'=HYPERLINK(""http://x"")","D:\\a, b",1,0,0,2,3,1.50,1,5,4,5,15,1.24');
  assert.ok(total.startsWith('Total,,1,'));
});

test('a damaged history file is kept, and the Claude folder is never changed', t => {
  const s = setup(t, { 'a.jsonl': turn(NOON, 'm1', { output_tokens: 1 }), 'broken.jsonl': '{"type":"assistant","message":{"id":"x","usage":{}}\nnot json\n' });
  const before = snapshot(s.folder);
  s.read();
  s.report();
  assert.deepEqual(snapshot(s.folder), before);
  const file = path.join(s.dir, 'other', 'history.db');
  write(file, 'this is not a database, but it could still be precious to somebody');
  const quiet = console.error;
  console.error = () => {};
  try { new History(file).close(); } finally { console.error = quiet; }
  const kept = fs.readdirSync(path.dirname(file)).filter(n => n.includes('.damaged-'));
  assert.equal(kept.length, 1);
  assert.match(fs.readFileSync(path.join(path.dirname(file), kept[0]), 'utf8'), /precious/);
});

test('the chart has one bar an hour today, a day for a week, a month for all, and work is split over them', t => {
  const ten50 = NOON - HOUR - 10 * MIN;        // 10:50
  const s = setup(t, {
    'a.jsonl': [you(ten50, 'go'), claude(ten50 + 5 * MIN, 'm1', { tools: [['t1', 'Bash', { command: 'x' }]], usage: { output_tokens: 100 } }), result(ten50 + 10 * MIN, 't1'),
      claude(ten50 + 15 * MIN, 'm2', { tools: [['t2', 'Bash', { command: 'y' }]] }), result(ten50 + 20 * MIN, 't2'), claude(ten50 + 22 * MIN, 'm3', { text: 'ok' })],
  });
  const today = s.report('today');
  assert.equal(today.series.unit, 'hour');
  assert.equal(today.series.t0.length, 24);
  assert.deepEqual([today.total.series.ms[10], today.total.series.ms[11], today.total.series.ms.reduce((a, b) => a + b)], [10 * MIN, 12 * MIN, today.total.ms]);
  assert.deepEqual(today.rows[0].series.ms[11], 12 * MIN);
  assert.equal(today.total.series.cost, undefined, 'the cost is only known by the day');
  const week = s.report('7d');
  assert.deepEqual([week.series.unit, week.series.t0.length, dayOf(week.series.t0[6])], ['day', 7, dayOf(NOON)]);
  assert.deepEqual([week.total.series.ms[6], week.total.series.cost[6], week.total.series.tokens[6]], [22 * MIN, week.total.cost, 100]);
  const all = s.report('all');
  assert.deepEqual([all.series.unit, all.series.t0.length, dayOf(all.series.t0[0])], ['month', 1, '2026-12-01']);
  assert.equal(all.total.series.ms[0], 22 * MIN);
});

test('the history thread answers report questions, and says so when it has stopped', async t => {
  const s = setup(t, { 'a.jsonl': turn(NOON, 'm1', { output_tokens: 5 }) });
  let ready;
  const read = new Promise(r => { ready = r; });
  const worker = startWorker({ dbFile: path.join(s.dir, 'data', 'history.db'), folders: [s.folder], onProgress: p => { if (!p.reading) ready(); } });
  t.after(() => worker.terminate());
  await read;
  const live = [{ id: 'x', state: 'working', since: NOON, repo: null, auto: false }];
  const r = await worker.ask({ range: 'all', now: NOON + HOUR, live });
  assert.deepEqual([r.total.sessions, r.total.out, r.total.working, r.series.unit], [1, 5, 1, 'month']);
  await assert.rejects(worker.ask({ live: 5 }), 'a bad question is answered with an error, not silence');
  assert.equal(worker.alive, true);
  await worker.terminate();
  assert.equal(worker.alive, false);
  await assert.rejects(worker.ask({}), /stopped/);
});
