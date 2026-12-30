'use strict';
/*
 * history.js: adds up every log for the reports and keeps the result in data/history.db.
 *
 * The adding up runs in its own thread, so the dashboard stays quick, and that thread also makes the reports: the long
 * ones take a second. Each log is read once, and after that only its new lines. This file knows nothing about how the
 * logs look: core.js does that part.
 *
 * Never delete data/history.db: it also remembers sessions whose logs are long gone.
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const core = require('./core.js');
const prices = require('./prices.js');

const CAP = core.STUCK_AFTER;      // a silence inside a turn counts as working time for at most this long
const HOUR = 60 * core.MIN;
const DAY = 24 * HOUR;
const TOKENS = ['tin', 'w5', 'w1', 'read', 'out', 'web'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS files(id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, sid TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0,
  offset INTEGER NOT NULL DEFAULT 0, mtime INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS seen(h INTEGER PRIMARY KEY, file INTEGER NOT NULL, out INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(sid TEXT PRIMARY KEY, file TEXT, via TEXT NOT NULL DEFAULT '', first INTEGER NOT NULL DEFAULT 0,
  last INTEGER NOT NULL DEFAULT 0, repo TEXT NOT NULL DEFAULT '') WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS sessions_last ON sessions(last);
CREATE TABLE IF NOT EXISTS usage(day TEXT NOT NULL, sid TEXT NOT NULL, repo TEXT NOT NULL, model TEXT NOT NULL, tin INTEGER NOT NULL, w5 INTEGER NOT NULL,
  w1 INTEGER NOT NULL, read INTEGER NOT NULL, out INTEGER NOT NULL, web INTEGER NOT NULL, PRIMARY KEY(day, sid, repo, model)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS spans(file INTEGER NOT NULL, a INTEGER NOT NULL, b INTEGER NOT NULL, sid TEXT NOT NULL, repo TEXT NOT NULL,
  PRIMARY KEY(file, a)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS usage_sid ON usage(sid);
CREATE INDEX IF NOT EXISTS spans_b ON spans(b);
CREATE TABLE IF NOT EXISTS repos(key TEXT PRIMARY KEY, name TEXT NOT NULL, root TEXT NOT NULL, kind TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS worktrees(key TEXT PRIMARY KEY, root TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS added(key TEXT PRIMARY KEY, base TEXT NOT NULL) WITHOUT ROWID;
`;

const days = new Map();
/** The calendar day on this computer, such as "2026-12-24". Remembered per 15 minutes, the smallest step between time zones. */
function dayOf(ts) {
  const k = Math.floor(ts / 900_000);
  let d = days.get(k);
  if (!d) {
    const t = new Date(ts);
    d = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
    if (days.size > 50_000) days.clear();
    days.set(k, d);
  }
  return d;
}

/** A 53-bit number for a message id: smaller to keep and faster to find than the id itself. */
function hash(s) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return 4294967296 * (2097151 & b) + (a >>> 0);
}

const RANGES = { today: 0, '7d': 6, '30d': 29, all: Infinity };
/** When a report starts: midnight today, or midnight 6 or 29 days before. 0 means everything. */
function rangeStart(range, now) {
  const back = RANGES[range];
  if (back === Infinity) return 0;
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - back);     // by calendar, because a day with a clock change is not 24 hours
  return d.getTime();
}

/**
 * The bars of the report chart: the 24 hours of today, one bar a day for 7 and 30 days, one a month for all history.
 * Each is { key, t0, t1 }, where key is the hour, the day ("2026-12-24") or the month ("2026-12").
 */
function buckets(range, from, now, earliest) {
  const out = [];
  if (range === 'today') {
    for (let h = 0; h < 24; h++) out.push({ key: String(h), t0: from + h * HOUR, t1: from + (h + 1) * HOUR });
    return out;
  }
  const d = new Date(range === 'all' ? Math.min(earliest || now, now) : from);
  d.setHours(0, 0, 0, 0);
  if (range === 'all') d.setDate(1);
  while (d.getTime() <= now && out.length < 600) {
    const t0 = d.getTime();
    if (range === 'all') d.setMonth(d.getMonth() + 1); else d.setDate(d.getDate() + 1);
    out.push({ key: range === 'all' ? dayOf(t0).slice(0, 7) : dayOf(t0), t0, t1: d.getTime() });
  }
  return out;
}

function openDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });        // on Linux nobody else may look in
  const start = () => {
    const db = new DatabaseSync(file);
    try { db.exec(`PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; ${SCHEMA}`); } catch (e) { db.close(); throw e; }
    return db;
  };
  try { return start(); } catch (e) {
    if (!/not a database|malformed|corrupt/i.test(e.message)) throw e;
    // Never delete history, not even a damaged file: put it aside and build a new one from the logs.
    const aside = `${file}.damaged-${Date.now()}`;
    for (const end of ['', '-wal', '-shm']) if (fs.existsSync(file + end)) fs.renameSync(file + end, aside + end);
    console.error(`The history file was damaged. It is kept as ${aside}, and a new one is being made.`);
    return start();
  }
}

class History {
  constructor(file) {
    this.db = openDb(file);
    const p = sql => this.db.prepare(sql);
    this.q = {
      file: p('SELECT id, size, offset, mtime, state FROM files WHERE path = ?'),
      addFile: p('INSERT INTO files(path, sid) VALUES(?, ?)'),
      saveFile: p('UPDATE files SET size = ?, offset = ?, mtime = ?, state = ? WHERE id = ?'),
      seen: p('SELECT file, out FROM seen WHERE h = ?'),
      addSeen: p('INSERT INTO seen VALUES(?, ?, ?)'),
      moreSeen: p('UPDATE seen SET out = ? WHERE h = ?'),
      usage: p(`INSERT INTO usage VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(day, sid, repo, model) DO UPDATE SET
        ${TOKENS.map(t => `${t} = ${t} + excluded.${t}`).join(', ')}`),
      span: p('INSERT INTO spans VALUES(?, ?, ?, ?, ?) ON CONFLICT(file, a) DO UPDATE SET b = MAX(b, excluded.b)'),
      session: p(`INSERT INTO sessions VALUES(?, ?, ?, ?, ?, ?) ON CONFLICT(sid) DO UPDATE SET file = excluded.file, via = excluded.via,
        first = CASE WHEN first = 0 THEN excluded.first ELSE MIN(first, excluded.first) END, last = MAX(last, excluded.last), repo = excluded.repo`),
      helperOnly: p("INSERT OR IGNORE INTO sessions(sid, via, repo) VALUES(?, ?, ?)"),
      // A repo that was moved or deleted later stays a repo.
      repo: p(`INSERT INTO repos VALUES(?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET kind = excluded.kind, name = excluded.name, root = excluded.root
        WHERE repos.kind <> 'repo'`),
      worktree: p('INSERT OR REPLACE INTO worktrees VALUES(?, ?)'),
      added: p('INSERT OR REPLACE INTO added VALUES(?, ?)'),
      main: p("SELECT r.root FROM usage u JOIN repos r ON r.key = u.repo AND r.kind = 'repo' WHERE u.sid = ? GROUP BY u.repo ORDER BY SUM(u.out) DESC LIMIT 1"),
      closed: p('SELECT sid, file, via, last, repo FROM sessions WHERE last >= ? AND file IS NOT NULL ORDER BY last DESC'),
    };
    this.repoSaved = new Set();
  }

  worktrees() { return this.db.prepare('SELECT key, root FROM worktrees').all().map(r => [r.key, r.root]); }
  files() { return this.db.prepare('SELECT path, size, mtime FROM files').all(); }
  /** Sessions with something new since `ts`, newest first. */
  since(ts) { return this.q.closed.all(ts); }
  /** The folder of the repo that a session worked on most, or null. */
  mainRepo(sid) { const r = this.q.main.get(sid); return r ? r.root : null; }
  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = work(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  close() { this.db.close(); }

  // -------------------------------------------------------------- adding up one log

  /** Reads what is new in one log. f = { file, sid, sub, size, mtime } from core.listLogs. */
  read(f, repos) {
    const row = this.q.file.get(f.file);
    const id = row ? row.id : Number(this.q.addFile.run(f.file, f.sid).lastInsertRowid);
    const more = row && f.size >= row.offset;       // a smaller file was replaced, so start again
    const from = more ? row.offset : 0;
    const st = { first: 0, last: 0, via: '', repo: null, ts: 0, open: false, asking: false, copied: false, unsure: false, h: 0, out: 0, span: null,
      ...(more ? JSON.parse(row.state) : null) };
    const c = { id, f, repos, st, adds: new Map(), spans: [] };
    const end = f.size > from ? core.readLines(f.file, from, buf => { const e = core.parseEntry(buf); if (e && e.ts) this.entry(c, e); }) : from;

    for (const [k, t] of c.adds) {
      const [day, repo, model] = k.split('\n');
      this.q.usage.run(day, f.sid, repo, model, ...TOKENS.map(n => t[n]));
    }
    if (st.span) c.spans.push(st.span);
    for (const s of c.spans) this.q.span.run(id, s.a, s.b, f.sid, s.repo);
    const repo = st.repo ? st.repo.key : '';
    if (!f.sub && st.last) this.q.session.run(f.sid, f.file, st.via, st.first, st.last, repo);
    else if (f.sub && st.ts) this.q.helperOnly.run(f.sid, st.via, repo);
    this.q.saveFile.run(f.size, end, f.mtime, JSON.stringify(st), id);
    return end - from;
  }

  entry(c, e) {
    const st = c.st;
    const own = c.f.sub || !e.side;                 // old versions wrote helper messages into the main log
    if (e.cwd) {
      const r = c.repos.forEntry(e, st.repo);
      if (!st.repo || st.repo.key !== r.key) {
        st.repo = { key: r.key, name: r.name, root: r.root, isRepo: r.isRepo, holds: !!r.holds };
        this.saveRepo(st.repo);
      }
    }
    if (e.via) st.via = e.via;
    for (const t of e.tools || []) for (const w of core.worktreesAdded(e.cwd, t.input.command)) this.q.added.run(core.pathKey(w.folder), core.pathKey(w.from));
    const copied = e.type === 'assistant' ? this.count(c, e) : st.copied;

    // Working time: the time between two entries of a running turn. Not while Claude waits for your answer.
    if (st.open && !st.asking && !copied && !(st.unsure && e.trigger)) this.work(c, st.ts, e.ts);

    if (own) {
      if (e.type === 'assistant') {
        st.open = !e.error && (!e.stop || e.stop === 'tool_use' || e.stop === 'pause_turn');
        st.unsure = !e.stop && !e.tools.length;     // some versions do not say whether the turn is over
        st.asking = e.tools.some(t => t.name === 'AskUserQuestion' || t.name === 'ExitPlanMode');
      } else if (e.stopped) {
        st.open = st.asking = false;
      } else if (e.trigger || e.results.length) {
        st.open = true;
        st.asking = st.unsure = false;
      }
      if (e.type === 'assistant' || e.stopped || e.trigger || e.results.length) {
        st.first = st.first ? Math.min(st.first, e.ts) : e.ts;
        st.last = Math.max(st.last, e.ts);
      }
      st.copied = copied;
    }
    st.ts = Math.max(st.ts, e.ts);
  }

  /** Counts the tokens of a message once, however often it appears. Returns true if it was copied from another log. */
  count(c, e) {
    const st = c.st, u = e.usage;
    if (!e.id || !u || !e.model || e.model === '<synthetic>') return st.copied;
    const h = hash(e.id), out = u.output_tokens || 0;
    if (h === st.h && out <= st.out) return st.copied;           // one message is often written as several lines
    const old = this.q.seen.get(h);
    st.h = h;
    st.out = Math.max(out, old ? old.out : 0);
    if (!old) {
      this.q.addSeen.run(h, c.id, out);
      const made = u.cache_creation || {};
      const w1 = made.ephemeral_1h_input_tokens || 0;
      this.add(c, e, { tin: u.input_tokens || 0, w5: Math.max(0, (u.cache_creation_input_tokens || 0) - w1), w1, read: u.cache_read_input_tokens || 0, out,
        web: (u.server_tool_use && u.server_tool_use.web_search_requests) || 0 });
      return false;
    }
    if (out > old.out) {
      this.q.moreSeen.run(out, h);
      this.add(c, e, { out: out - old.out });
    }
    return old.file !== c.id;
  }

  add(c, e, t) {
    const k = `${dayOf(e.ts)}\n${c.st.repo ? c.st.repo.key : ''}\n${prices.priceKey(e.model, e.usage)}`;
    let sum = c.adds.get(k);
    if (!sum) c.adds.set(k, sum = Object.fromEntries(TOKENS.map(n => [n, 0])));
    for (const n of TOKENS) sum[n] += t[n] || 0;
  }

  work(c, a, b) {
    if (!a || b <= a) return;
    const st = c.st, repo = st.repo ? st.repo.key : '', end = Math.min(b, a + CAP);
    if (st.span && st.span.repo === repo && a <= st.span.b) st.span.b = Math.max(st.span.b, end);
    else {
      if (st.span) c.spans.push(st.span);
      st.span = { a, b: end, repo };
    }
  }

  saveRepo(r) {
    const kind = r.isRepo ? 'repo' : r.holds ? 'holder' : 'folder';
    const k = `${r.key}\n${kind}`;
    if (this.repoSaved.has(k)) return;
    this.repoSaved.add(k);
    this.q.repo.run(r.key, r.name, r.root, kind);
  }

  // -------------------------------------------------------------- the report

  /**
   * One line per repo. `live` is the list of sessions on the dashboard, for the counts of this moment.
   * Automatic runs are only added up separately, unless `auto` is true.
   */
  report({ range = 'today', auto = false, live = [], now = Date.now() } = {}) {
    if (!(range in RANGES)) range = 'today';
    const from = rangeStart(range, now), fromDay = from ? dayOf(from) : '';
    const repos = new Map(this.db.prepare('SELECT key, name, root, kind FROM repos').all().map(r => [r.key, r]));
    // In a long period nearly every row counts, and reading a whole table is many times quicker than finding its rows one by one through an
    // index: the + keeps SQLite from using one. The short periods hold few rows, so there the index wins.
    const long = range === '30d' || range === 'all';
    const sessions = new Map(), robots = new Set();
    for (const s of this.db.prepare(`SELECT sid, via, last, repo FROM sessions WHERE ${long ? '+last' : 'last'} >= ? OR last = 0`).all(from)) {
      sessions.set(s.sid, s);
      if (core.isAuto(s.via)) robots.add(s.sid);
    }
    const usage = this.db.prepare('SELECT * FROM usage WHERE day >= ?').all(fromDay);
    const spans = this.db.prepare(`SELECT sid, repo, a, b FROM spans WHERE ${long ? '+b' : 'b'} > ?`).all(from);
    const isAuto = sid => robots.has(sid);

    // The bars of the chart, and where a day or a moment belongs in them.
    let earliest = now, firstDay = '';
    for (const s of spans) if (s.a < earliest) earliest = s.a;
    for (const u of usage) if (!firstDay || u.day < firstDay) firstDay = u.day;
    if (firstDay) earliest = Math.min(earliest, new Date(firstDay.slice(0, 4), firstDay.slice(5, 7) - 1, firstDay.slice(8, 10)).getTime());
    const bars = buckets(range, from, now, earliest);
    const unit = range === 'today' ? 'hour' : range === 'all' ? 'month' : 'day';
    const at = new Map(bars.map((b, i) => [b.key, i]));
    const zeros = () => new Array(bars.length).fill(0);
    /** Adds the time between a and b to the bars it falls in. */
    const spread = (arr, a, b) => {
      let i = 0;
      while (i < bars.length && bars[i].t1 <= a) i++;
      for (; i < bars.length && bars[i].t0 < b; i++) arr[i] += Math.min(b, bars[i].t1) - Math.max(a, bars[i].t0);
    };

    // A worktree belongs to its main repo, also when it was made from another worktree or is deleted by now.
    const parent = new Map([...this.db.prepare('SELECT key, base FROM added').all().map(r => [r.key, r.base]), ...this.worktrees().map(([k, root]) => [k, core.pathKey(root)])]);
    const mainRepo = key => {
      for (let d = key, steps = 0; d && steps < 60; steps++) {
        if (repos.has(d) && repos.get(d).kind === 'repo') return d;
        d = parent.has(d) ? parent.get(d) : d.slice(0, Math.max(0, d.lastIndexOf('/')));
      }
      return null;
    };
    const there = new Map();
    const gone = r => { if (!there.has(r.key)) there.set(r.key, fs.existsSync(r.root)); return !there.get(r.key); };

    // Work in a folder that only holds repos, or that is deleted by now, goes to the repo that the session worked on most.
    const main = new Map();
    for (const r of this.db.prepare(`SELECT u.sid, u.repo, SUM(u.out) AS n FROM usage u JOIN repos r ON r.key = u.repo AND r.kind = 'repo'
      GROUP BY u.sid, u.repo`).all()) if (!main.has(r.sid) || main.get(r.sid).n < r.n) main.set(r.sid, r);
    const places = new Map();
    const place = (sid, key) => {
      const r = repos.get(key);
      if (r && r.kind === 'repo') return key;
      if (!places.has(key)) places.set(key, { repo: mainRepo(key), loose: !r || r.kind === 'holder' || gone(r) });
      const p = places.get(key);
      return p.repo || (p.loose && main.has(sid) ? main.get(sid).repo : key);
    };

    const blank = r => ({ key: r.key, name: r.name, root: r.root, isRepo: r.isRepo, needs: 0, working: 0, stuck: 0, finished: 0, sessions: new Set(), ms: 0,
      tin: 0, w5: 0, w1: 0, read: 0, out: 0, web: 0, cost: 0, series: { ms: zeros() } });
    const rows = new Map();
    const row = key => {
      if (!rows.has(key)) {
        const r = repos.get(key);
        rows.set(key, blank({ key, name: r ? r.name : 'Unknown folder', root: r ? r.root : '', isRepo: !!r && r.kind === 'repo' }));
      }
      return rows.get(key);
    };
    const total = blank({ key: '', name: 'Total', root: '', isRepo: false });
    if (unit !== 'hour') Object.assign(total.series, { tokens: zeros(), cost: zeros() });     // tokens are only known by the day
    const autoRuns = { sessions: new Set(), tokens: 0, cost: 0 };
    const unknown = new Set();

    for (const u of usage) {
      const cost = prices.cost(u.model, u), tokens = u.tin + u.w5 + u.w1 + u.read + u.out;
      if (cost === null && tokens) unknown.add(u.model.split('|')[0]);
      const robot = isAuto(u.sid);
      if (robot) { autoRuns.tokens += tokens; autoRuns.cost += cost || 0; autoRuns.sessions.add(u.sid); }
      if (robot && !auto) continue;
      const r = row(place(u.sid, u.repo));
      r.sessions.add(u.sid);
      for (const n of TOKENS) { r[n] += u[n]; total[n] += u[n]; }
      r.cost += cost || 0;
      total.cost += cost || 0;
      const i = at.get(unit === 'month' ? u.day.slice(0, 7) : u.day);
      if (total.series.cost && i !== undefined) { total.series.cost[i] += cost || 0; total.series.tokens[i] += tokens; }
    }

    // Working time: a session and its helpers often work at the same moment, so join what overlaps.
    const groups = new Map(), placed = new Set(usage.map(u => u.sid));
    for (const s of spans) {
      placed.add(s.sid);
      if (isAuto(s.sid) && !auto) continue;
      const key = place(s.sid, s.repo), k = `${s.sid}\n${key}`;
      if (!groups.has(k)) groups.set(k, { sid: s.sid, key, list: [] });
      groups.get(k).list.push([Math.max(s.a, from), Math.min(s.b, now)]);
    }
    for (const g of groups.values()) {
      const r = row(g.key);
      r.sessions.add(g.sid);
      let ms = 0, end = 0;
      for (const [a, b] of g.list.sort((x, y) => x[0] - y[0])) {
        if (b > end) { ms += b - Math.max(a, end); spread(r.series.ms, Math.max(a, end), b); spread(total.series.ms, Math.max(a, end), b); end = b; }
      }
      r.ms += ms;
      total.ms += ms;
    }

    const state = new Map(live.map(s => [s.id, s]));
    for (const s of sessions.values()) {
      if (s.last < from || !s.last) continue;
      if (core.isAuto(s.via)) { autoRuns.sessions.add(s.sid); if (!auto) continue; }
      total.sessions.add(s.sid);
      if (!placed.has(s.sid)) row(place(s.sid, s.repo)).sessions.add(s.sid);
    }
    for (const s of live) {
      if (s.auto && !auto) continue;
      if (s.repo && !repos.has(s.repo.key)) repos.set(s.repo.key, { ...s.repo, kind: s.repo.isRepo ? 'repo' : 'folder' });
      const r = row(place(s.id, s.repo ? s.repo.key : ''));
      if (s.state === 'finished') { if (s.since >= from) { r.sessions.add(s.id); total.sessions.add(s.id); } } else if (s.state in r) { r[s.state]++; total[s.state]++; }
    }
    const waiting = sid => { const s = state.get(sid); return !!s && s.state !== 'finished' && s.state !== 'quiet'; };
    const finish = r => {
      const ids = [...r.sessions];
      return { ...r, sessions: ids.length, finished: ids.filter(id => !waiting(id)).length, tokens: r.tin + r.w5 + r.w1 + r.read + r.out };
    };
    for (const r of rows.values()) for (const id of r.sessions) total.sessions.add(id);
    return {
      range, from, total: finish(total),
      rows: [...rows.values()].map(finish).filter(r => r.sessions || r.needs || r.working || r.stuck).sort((a, b) => b.cost - a.cost || b.ms - a.ms || b.sessions - a.sessions),
      autoRuns: { ...autoRuns, sessions: autoRuns.sessions.size, included: auto },
      unknownModels: [...unknown], pricesChecked: prices.CHECKED, pricesSource: prices.SOURCE,
      series: { unit, t0: bars.map(b => b.t0) },
    };
  }
}

/** The report as a table for Excel. */
function toCsv(report) {
  // A cell that starts with = + - or @ would run as a formula, so put a quote mark before it.
  const cell = v => {
    let s = String(v);
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = ['Repo', 'Folder', 'Needs you now', 'Working now', 'Possibly stuck now', 'Finished', 'Sessions', 'Working hours', 'Input tokens',
    'Cache write tokens', 'Cache read tokens', 'Output tokens', 'All tokens', 'Estimated cost in USD (API list prices, not your bill)'];
  const line = r => [r.name, r.root, r.needs, r.working, r.stuck, r.finished, r.sessions, (r.ms / 3_600_000).toFixed(2), r.tin, r.w5 + r.w1, r.read, r.out, r.tokens, r.cost.toFixed(2)];
  return `\ufeff${[head, ...report.rows.map(line), line(report.total)].map(r => r.map(cell).join(',')).join('\r\n')}\r\n`;
}

// ---------------------------------------------------------------- the thread that keeps history up to date

/**
 * Starts the thread. onProgress gets { reading, done, bytes, ready } where ready is the longest range that is complete.
 * worker.ask(args) promises History.report(args), made in the thread between two reads, so the dashboard's own thread stays quick.
 * worker.alive says whether the thread still runs.
 */
function startWorker({ dbFile, folders, onProgress = () => {} }) {
  const worker = new Worker(__filename, { workerData: { claudeWatch: true, dbFile, folders } });
  const waiting = new Map();
  let n = 0;
  worker.alive = true;
  worker.ask = args => new Promise((resolve, reject) => {
    if (!worker.alive) return reject(new Error('The history thread has stopped.'));
    waiting.set(++n, { resolve, reject });
    worker.postMessage({ id: n, report: args });
  });
  worker.on('message', m => {
    if (m.id === undefined) return onProgress(m);
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    if (w) (m.error ? w.reject(new Error(m.error)) : w.resolve(m.value));
  });
  worker.on('error', e => { console.error('Reading history stopped:', e.message); onProgress({ error: e.message }); });
  worker.on('exit', () => {
    worker.alive = false;
    for (const w of waiting.values()) w.reject(new Error('The history thread has stopped.'));
    waiting.clear();
  });
  return worker;
}

async function runWorker({ dbFile, folders }) {
  const history = new History(dbFile);
  const repos = new core.Repos(history.worktrees());
  const known = new Map(history.files().map(f => [f.path, f]));
  const saved = new Map(repos.saved);
  let dirs = folders;
  parentPort.on('message', m => {
    if (m.folders) dirs = m.folders;
    if (m.id !== undefined) {         // a report question: answered between two reads, never in the middle of one
      try { parentPort.postMessage({ id: m.id, value: history.report(m.report || {}) }); } catch (e) { parentPort.postMessage({ id: m.id, error: e.message }); }
    }
  });
  const pause = ms => new Promise(r => setTimeout(r, ms));

  for (;;) {
    const began = Date.now();
    const today = core.startOfDay(began);
    const age = f => (f.mtime >= today ? 0 : f.mtime >= rangeStart('7d', began) ? 1 : f.mtime >= rangeStart('30d', began) ? 2 : 3);
    const todo = core.listLogs(dirs).filter(f => { const k = known.get(f.file); return !k || k.size !== f.size || k.mtime !== f.mtime; })
      .map(f => { const k = known.get(f.file); return { ...f, age: age(f), fresh: k && k.size <= f.size ? f.size - k.size : f.size }; })
      .sort((a, b) => a.age - b.age || a.size - b.size);
    const bytes = todo.reduce((n, f) => n + f.fresh, 0);
    const first = bytes > 300e6;                     // a lot to read, so the reports are not complete yet
    let done = 0, i = 0;
    const tell = () => parentPort.postMessage({ reading: i < todo.length, first, done, bytes, files: todo.length - i,
      ready: ['', 'today', '7d', '30d', 'all'][i < todo.length ? todo[i].age : 4] });
    tell();
    while (i < todo.length) {
      const until = Date.now() + 400;
      history.transaction(() => {
        do {
          const f = todo[i++];
          try { history.read(f, repos); known.set(f.file, { size: f.size, mtime: f.mtime }); } catch (e) {
            if (e.code !== 'ENOENT' && e.code !== 'EPERM' && e.code !== 'EBUSY' && e.code !== 'EACCES') throw e;     // gone or locked: next time
          }
          done += f.fresh;
        } while (i < todo.length && Date.now() < until);
        for (const [k, root] of repos.saved) if (saved.get(k) !== root) { history.q.worktree.run(k, root); saved.set(k, root); }
      });
      tell();
      await pause(0);
    }
    await pause(Math.max(30_000, (Date.now() - began) * 20));      // at most about 5% of one processor core
  }
}

if (!isMainThread && workerData && workerData.claudeWatch) {
  runWorker(workerData).catch(e => { throw e; });
}

module.exports = { History, startWorker, toCsv, dayOf, hash, rangeStart, RANGES, buckets };
