'use strict';
/*
 * server.js: Claude Watch. Serves the dashboard on this computer only, at http://127.0.0.1:4317
 *
 * It reads your Claude folders. Only "Reply settings" on the page changes one file there, after a backup: see hooks-setup.js.
 * What you answer on the page goes to the session that asked: see replies.js. It sends nothing outside this computer.
 * Only for the live usage numbers it starts your own Claude Code, which asks Anthropic: see ask-claude.js.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { sameUser, myPort } = require('./same-user.js');

const WIN = process.platform === 'win32';
const PORT = 4317;
const HOST = '127.0.0.1';
const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webmanifest': 'application/manifest+json' };
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self' blob:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; "
    + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Cache-Control': 'no-store',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
};

/** The only requests that may do something: phone access, the reply settings and what a hook tells, all from this computer only, and your reply. */
const CHANGES = new Set(['/api/remote', '/api/replies', '/api/hook', '/api/reply', '/api/videos/upload', '/api/videos/hide', '/api/videos/open', '/api/videos/publish',
  '/api/chat/ask', '/api/chat/stop', '/api/chat/hide', '/api/users']);

/** 'local' for this computer, 'phone' for Tailscale, and null for any other name: that request is refused. */
function hostKind(host) {
  const h = String(host || '').toLowerCase().replace(/:\d{1,5}$/, '');
  if (h === '127.0.0.1' || h === 'localhost') return 'local';
  return /^(?:[a-z0-9-]+\.)+ts\.net$/.test(h) ? 'phone' : null;
}

/** Your own Tailscale login. Other people can be on the same Tailscale network, so only this one gets in. */
function tailscaleOwner(done) {
  const run = (exes) => {
    if (!exes.length) return done(null);
    execFile(exes[0], ['status', '--json'], { windowsHide: true, timeout: 8000, maxBuffer: 16 << 20 }, (err, out) => {
      if (err) return run(exes.slice(1));
      try {
        const s = JSON.parse(out);
        done(s.User[s.Self.UserID].LoginName.toLowerCase());
      } catch { done(null); }
    });
  };
  run([...(WIN ? [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe')] : []), 'tailscale']);
}

/** Only our own page can send this. Another website cannot say "JSON" without asking first, and it has another address. */
const fromPage = req => /^application\/json\b/.test(req.headers['content-type'] || '') && (!req.headers.origin || req.headers.origin.replace(/^https?:\/\//, '') === req.headers.host);

/** The body of a small request, as text. Anything bigger than `max` bytes is refused. */
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.setEncoding('utf8');
    req.on('data', d => { s += d; if (s.length > max) { reject(new Error('Too much.')); req.destroy(); } });
    req.on('end', () => resolve(s));
    req.on('error', reject);
  });
}

/**
 * Answers page requests. `app` gives the data; see createApp.
 * `kind` says who asks: 'local' (this computer), 'phone' (Tailscale), 'remote' (a phone that remote.js let in), 'other' (somebody
 * else who uses this computer) or null (an unknown address). The last two are refused.
 */
function createHandler(app, { owner = tailscaleOwner, kind: kindOf = req => (sameUser(req.socket) ? hostKind(req.headers.host) : 'other') } = {}) {
  let known = { login: null, until: 0 };
  const isOwner = (login, done) => {
    if (!login) return done(false);
    if (known.until > Date.now()) return done(known.login === login.toLowerCase());
    owner(me => {
      known = { login: me, until: Date.now() + (me ? 10 * 60_000 : 5000) };
      done(!!me && me === login.toLowerCase());
    });
  };

  const send = (req, res, status, type, body, extra) => {
    const headers = { ...HEADERS, 'Content-Type': type, ...extra };
    let data = Buffer.from(body);
    if (data.length > 1400 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      data = zlib.gzipSync(data, { level: 5 });
      headers['Content-Encoding'] = 'gzip';
    }
    headers['Content-Length'] = data.length;
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' ? undefined : data);
  };
  const sendJson = (req, res, value) => {
    const body = JSON.stringify(value);
    const tag = crypto.createHash('sha1').update(body).digest('base64url');
    const extra = { 'X-Tag': tag, 'X-Now': String(Date.now()) };
    if (req.headers['x-have'] === tag) { res.writeHead(204, { ...HEADERS, ...extra }); return res.end(); }      // nothing changed since the last time
    send(req, res, 200, 'application/json; charset=utf-8', body, extra);
  };
  const no = (req, res, status, text) => send(req, res, status, 'text/plain; charset=utf-8', text);
  /** What our page sends, or null after refusing it. */
  const posted = async (req, res, max) => {
    let body = null;
    if (fromPage(req)) try { body = JSON.parse(await readBody(req, max)); } catch { /* not ours */ }
    if (!body || typeof body !== 'object') { no(req, res, 400, 'Bad request.'); return null; }
    return body;
  };

  /** Remote User (remote-users.js): a request of another user's page is passed on to that user's computer. Looking only. */
  const relayed = async (req, res, id, name, search) => {
    try {
      const r = await app.users.relay(id, name, search, req.headers['x-have']);
      const extra = { ...(r.tag ? { 'X-Tag': r.tag } : {}), 'X-Now': String(r.now) };
      if (r.status === 204) { res.writeHead(204, { ...HEADERS, ...extra }); return res.end(); }
      if (name === 'report.csv') extra['Content-Disposition'] = 'attachment; filename="claude-watch.csv"';
      return send(req, res, r.status, r.type, r.body, extra);
    } catch (e) {
      // The page shows a text that starts with "Refused" or "Can't reach" as it is.
      const hint = e.problem === 'sign-in' ? ' Click Remote User, then Edit.' : '';
      return no(req, res, e.status || 502, e.problem === 'offline' ? e.message : `Refused: ${e.message}${hint}`);
    }
  };

  const answer = async (req, res, kind) => {
    const at = req.url.indexOf('?');
    let name = at < 0 ? req.url : req.url.slice(0, at);
    const theirs = /^\/u\/([\w-]{1,64})(\/.*)?$/.exec(name);
    if (theirs) {
      if (kind !== 'local') return no(req, res, 403, 'Only from this computer.');
      if (!app.users || !app.users.has(theirs[1])) {
        if ((theirs[2] || '/') !== '/') return no(req, res, 404, 'Refused: this user was removed. Reload this page.');
        res.writeHead(302, { ...HEADERS, Location: '/' });
        return res.end();
      }
      // The page of a user is /u/<id>/, so that its relative addresses stay below it.
      if (!theirs[2]) { res.writeHead(302, { ...HEADERS, Location: `/u/${theirs[1]}/` }); return res.end(); }
      name = theirs[2];
      if (name.startsWith('/api/')) {
        const site = req.headers['sec-fetch-site'];
        if (site && site !== 'same-origin' && site !== 'none') return no(req, res, 403, 'Refused: asked from another website.');
        if (req.method !== 'GET') return no(req, res, 403, 'Only from this computer.');
        return relayed(req, res, theirs[1], name.slice(5), at < 0 ? '' : req.url.slice(at));
      }
    }
    const query = new URLSearchParams(at < 0 ? '' : req.url.slice(at));
    if (name.startsWith('/api/')) {
      // Another website open in your browser must not be able to ask for this.
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin' && site !== 'none') return no(req, res, 403, 'Refused: asked from another website.');
      const auto = query.get('auto') === '1';
      const here = kind === 'local', who = { here, may: here || !!(app.replies && app.replies.phone) };       // a phone replies only when you allowed it
      if (name === '/api/ping') return sendJson(req, res, { app: 'claude-watch' });
      if (name === '/api/state') return sendJson(req, res, app.state(auto, who));
      if (name === '/api/session') {
        const s = app.session(query.get('id') || '', who);
        return s ? sendJson(req, res, s) : no(req, res, 404, 'This session is not on the dashboard any more.');
      }
      if (name === '/api/report') return sendJson(req, res, await app.report(query.get('range'), auto));
      if (name === '/api/report.csv') {
        const range = query.get('range');
        const file = `claude-watch-${/^[a-z0-9]+$/.test(range || '') ? range : 'today'}.csv`;
        return send(req, res, 200, 'text/csv; charset=utf-8', await app.csv(range, auto), { 'Content-Disposition': `attachment; filename="${file}"` });
      }
      if (name === '/api/users') {               // Remote User: only this computer sees or changes the list
        if (!here) return no(req, res, 403, 'Only from this computer.');
        if (!app.users) return no(req, res, 404, 'Not found.');
        try {
          if (req.method !== 'POST') return sendJson(req, res, await app.users.list({ check: query.get('check') === '1' }));
          const body = await posted(req, res, 4096);
          if (!body) return undefined;
          return sendJson(req, res, body.remove ? app.users.remove(body.remove) : await app.users.put(body));
        } catch (e) { return send(req, res, e.status || 502, 'application/json; charset=utf-8', JSON.stringify({ error: e.message, problem: e.problem })); }
      }
      if (name === '/api/remote') {              // phone access by port forward: only this computer sees or changes it
        if (!here) return no(req, res, 403, 'Only from this computer.');
        if (!app.remote) return no(req, res, 404, 'Not found.');
        if (req.method === 'POST') {
          const body = await posted(req, res, 4096);
          if (!body) return undefined;
          await app.remote.act(body);
        }
        return sendJson(req, res, app.remote.status());
      }
      if (name === '/api/replies') {             // the reply settings, also only for this computer
        if (!here) return no(req, res, 403, 'Only from this computer.');
        if (!app.replies) return no(req, res, 404, 'Not found.');
        if (req.method === 'POST') {
          const body = await posted(req, res, 4096);
          if (!body) return undefined;
          try { app.replies.act(body); } catch (e) { return no(req, res, 409, e.message); }
        }
        return sendJson(req, res, app.replies.status());
      }
      if (name === '/api/reply') {               // your answer to a question
        if (req.method !== 'POST' || !app.replies) return no(req, res, 404, 'Not found.');
        if (!who.may) return no(req, res, 403, 'Your phone can only look. To reply from it, open Reply settings on your computer.');
        const body = await posted(req, res, 1 << 18);
        if (!body) return undefined;
        try { app.replies.reply(body); } catch (e) { return no(req, res, 409, e.message); }
        return sendJson(req, res, { ok: true });
      }
      if (name === '/api/hook') {                // claude-watch-hook.js: the answer comes when you reply, which can take hours
        if (!here || req.method !== 'POST' || req.headers['x-claude-watch'] !== 'hook') return no(req, res, 403, 'Only for the hooks of Claude Watch.');
        let body;
        try { body = JSON.parse(await readBody(req, 1 << 20)); } catch { return no(req, res, 400, 'Bad request.'); }
        const answer = app.replies ? await app.replies.hook(body || {}, gone => res.on('close', gone)) : {};
        return res.destroyed ? undefined : sendJson(req, res, answer);
      }
      if (name === '/api/chat' || name.startsWith('/api/chat/')) {   // the Chat tab (Exception 5): only this computer asks
        if (!here) return no(req, res, 403, 'Only from this computer.');
        if (!app.chat) return no(req, res, 404, 'Not found.');
        const failed = e => send(req, res, e.status || 500, 'application/json; charset=utf-8', JSON.stringify({ error: e.message }));
        if (name === '/api/chat') return sendJson(req, res, { chats: app.chat.list(), me: await app.chat.identity({ fresh: query.get('fresh') === '1' }), running: app.chat.running() });
        if (name === '/api/chat/get') {
          const c = app.chat.get(String(query.get('id')));
          return c ? sendJson(req, res, { ...c, running: app.chat.running() === c.id }) : no(req, res, 404, 'This chat is not there any more.');
        }
        if (name === '/api/chat/ask') {
          const body = await posted(req, res, 64 * 1024);
          if (!body) return undefined;
          try { return sendJson(req, res, await app.chat.ask(body.chat ? String(body.chat) : null, String(body.question ?? ''))); } catch (e) { return failed(e); }
        }
        if (name === '/api/chat/stop' || name === '/api/chat/hide') {
          const body = await posted(req, res, 4096);
          if (!body) return undefined;
          const ok = name === '/api/chat/stop' ? app.chat.stop(String(body.id)) : app.chat.hide(String(body.id));
          return ok ? sendJson(req, res, { ok: true }) : no(req, res, 404, 'Not found.');
        }
        return no(req, res, 404, 'Not found.');
      }
      if (name.startsWith('/api/kafa/')) {          // the data of the Kafa Brain tab (kafa-data.js): read only, only this computer
        if (!here) return no(req, res, 403, 'Only from this computer.');
        if (!app.kafa) return no(req, res, 404, 'Not found.');
        const q = key => String(query.get(key) || '');
        try {
          if (name === '/api/kafa/section') return sendJson(req, res, await app.kafa.section(q('name'), { fresh: q('fresh') === '1', only: q('only') }));
          if (name === '/api/kafa/item') return sendJson(req, res, await app.kafa.item(q('kind'), q('id')));
          if (name === '/api/kafa/lines') return sendJson(req, res, await app.kafa.lines(q('call'), q('after') || '-1'));
        } catch (e) { return send(req, res, e.status || 502, 'application/json; charset=utf-8', JSON.stringify({ error: e.message })); }
        return no(req, res, 404, 'Not found.');
      }
      if (name.startsWith('/api/videos')) {         // the Videos tab: only this computer uploads, sees or downloads
        if (!here) return no(req, res, 403, 'Only from this computer.');
        if (!app.videos) return no(req, res, 404, 'Not found.');
        if (name === '/api/videos') return sendJson(req, res, { videos: app.videos.list(), folder: app.videos.root });
        if (name === '/api/videos/upload') {
          // Another website cannot send video/mp4 without asking first, and it would have another Origin.
          const origin = req.headers.origin;
          if (!/^video\/mp4\b/.test(req.headers['content-type'] || '') || (origin && origin.replace(/^https?:\/\//, '') !== req.headers.host)) return no(req, res, 400, 'Bad request.');
          try { const job = await app.videos.upload(req, query.get('name')); return sendJson(req, res, { id: job.id }); } catch (e) { return no(req, res, 400, e.message); }
        }
        if (name === '/api/videos/hide') {
          const body = await posted(req, res, 4096);
          if (!body) return undefined;
          return app.videos.hide(String(body.id)) ? sendJson(req, res, { ok: true }) : no(req, res, 404, 'Not found.');
        }
        if (name === '/api/videos/open') {           // shows the video's folder in the file manager of this computer
          const body = await posted(req, res, 4096);
          if (!body) return undefined;
          return app.videos.openFolder(String(body.id)) ? sendJson(req, res, { ok: true }) : no(req, res, 404, 'Not found.');
        }
        if (name === '/api/videos/review') {         // what the "Review and send to Kafa brain" form starts with
          const data = app.videos.reviewData(String(query.get('id')));
          return data ? sendJson(req, res, data) : no(req, res, 404, 'Not ready.');
        }
        if (name === '/api/videos/publish') {        // Exception 4: a reviewed call goes to the Kafa Brain server, only on Send
          const body = await posted(req, res, 1 << 20);
          if (!body) return undefined;
          try {
            return sendJson(req, res, await app.videos.publish(String(body.id), body.review && typeof body.review === 'object' ? body.review : {}));
          } catch (e) {
            return send(req, res, e.status || 502, 'application/json; charset=utf-8', JSON.stringify({ error: e.message }));
          }
        }
        if (name === '/api/videos/play') {           // the recording itself, in pieces (Range), so the player can jump
          const file = app.videos.source(String(query.get('id')));
          if (!file) return no(req, res, 404, 'Not found.');
          const size = fs.statSync(file).size;
          const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
          let start = 0, end = size - 1;
          if (m) {
            start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
            end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
            if (start > end || start >= size) { res.writeHead(416, { ...HEADERS, 'Content-Range': `bytes */${size}` }); return res.end(); }
          }
          res.writeHead(m ? 206 : 200, { ...HEADERS, 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
            ...(m ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}) });
          if (req.method === 'HEAD') return res.end();
          return fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
        }
        if (name === '/api/videos/file') {
          const kind = query.get('kind'), got = app.videos.result(String(query.get('id')), kind);
          if (!got) return no(req, res, 404, 'Not ready.');
          const base = got.name.replace(/\.mp4$/i, '').replace(/[^\w.-]+/g, '-').slice(0, 80) || 'video';
          const type = { json: 'application/json; charset=utf-8', md: 'text/markdown; charset=utf-8', txt: 'text/plain; charset=utf-8' }[kind];
          const extra = query.get('view') === '1' ? {} : { 'Content-Disposition': `attachment; filename="${base}-${kind === 'txt' ? 'transcript.txt' : `report.${kind}`}"` };
          return send(req, res, 200, type, got.body, extra);
        }
        return no(req, res, 404, 'Not found.');
      }
      return no(req, res, 404, 'Not found.');
    }
    const file = name === '/' ? 'index.html' : name.slice(1);
    const type = TYPES[path.extname(file)];
    if (!type || !/^[a-z0-9-]+\.[a-z]+$/.test(file)) return no(req, res, 404, 'Not found.');
    fs.readFile(path.join(PUBLIC, file), (err, body) => (err ? no(req, res, 404, 'Not found.') : send(req, res, 200, type, body)));
  };

  return (req, res) => {
    const kind = kindOf(req);
    const safely = () => answer(req, res, kind).catch(e => {
      console.error(e);
      if (!res.headersSent) no(req, res, 500, 'Something went wrong. The window where Claude Watch runs shows the details.');
    });
    if (!kind) return no(req, res, 403, 'Refused: unknown address.');
    if (kind === 'other') return no(req, res, 403, 'Refused: this Claude Watch belongs to another user of this computer.');
    const asked = req.url.split('?')[0], change = req.method === 'POST' && CHANGES.has(asked) && (kind === 'local' || asked === '/api/reply');
    if (req.method !== 'GET' && req.method !== 'HEAD' && !change) return no(req, res, 405, 'This cannot be done from here.');
    if (kind === 'local' || kind === 'remote') return safely();
    isOwner(req.headers['tailscale-user-login'], ok => (ok ? safely() : no(req, res, 403, 'Refused: sign in to Tailscale with the same account as this computer.')));
  };
}

/** Collects the data for the pages. */
function createApp({ dataDir, folders, history: watchHistory = true, findFolders, askUsage }) {
  const core = require('./core.js');
  const { History, startWorker, toCsv } = require('./history.js');
  const dbFile = path.join(dataDir, 'history.db');
  const history = new History(dbFile);
  const usage = new (require('./usage.js').Usage)(dataDir, { ask: askUsage });
  const repos = new core.Repos(history.worktrees());
  const live = new core.Live({ folders, repos, mainRepo: id => history.mainRepo(id) });
  const closedLogs = new Map();        // session id -> SessionLog of a session that is closed
  const lastOpen = new Map();          // session id -> what an open session looked like, for when it closes
  let progress = { reading: true, first: true, done: 0, bytes: 0, ready: '' };
  let cache = { at: 0, value: null };
  const reports = new Map();         // range|auto -> { at, value } or { at, pending }
  let cleared = 0;                     // goes up each time the reports are thrown away, so a late answer is not kept
  const worker = watchHistory ? startWorker({ dbFile, folders, onProgress: p => { progress = p; if (!p.reading) { reports.clear(); cleared++; } } }) : null;
  let checked = Date.now();

  const refreshFolders = now => {
    if (!findFolders || now - checked < 60_000) return;
    checked = now;
    const next = findFolders();
    if (next.join('|') === live.folders.join('|')) return;
    live.folders = next;
    if (worker) worker.postMessage({ folders: next });
  };

  /** A session without a status file is closed. If it did something today, it is in Finished. */
  const closed = (row, now) => {
    let log = closedLogs.get(row.sid);
    if (!log) closedLogs.set(row.sid, log = new core.SessionLog(row.file, repos));
    const s = live.describe({ sessionId: row.sid, status: 'idle', entrypoint: row.via }, log, now);
    const cut = log.turnOpen && !log.stopped;
    return { ...s, open: false, state: 'finished', why: cut ? 'cut' : s.why === 'error' ? 'error' : 'done', since: log.lastTs || row.last,
      text: cut ? 'Closed before Claude was done' : s.why === 'error' ? 'Ended with an error' : s.why === 'stopped' ? 'You stopped it' : '', code: false, options: [], verb: undefined };
  };

  const collect = () => {
    const now = Date.now();
    if (cache.value && now - cache.at < 2000) return cache.value;
    refreshFolders(now);
    const today = core.startOfDay(now);
    const open = live.poll(now), openIds = new Set(open.map(s => s.id));
    const rows = new Map(history.since(today).map(r => [r.sid, r]));
    for (const s of open) { closedLogs.delete(s.id); lastOpen.set(s.id, s); }
    for (const [id, s] of lastOpen) {
      if (openIds.has(id)) continue;
      // It closed a moment ago, maybe before history has read its last lines.
      if (s.file && s.lastAt >= today) { if (!rows.has(id)) rows.set(id, { sid: id, file: s.file, via: s.via, last: s.lastAt }); } else lastOpen.delete(id);
    }
    const gone = [...rows.values()].filter(r => !openIds.has(r.sid));
    const done = gone.filter(r => !core.isAuto(r.via)).map(r => closed(r, now)).filter(s => s.since >= today && (s.lastAt || s.auto));
    const shown = new Set(done.map(s => s.id));
    for (const id of closedLogs.keys()) if (!shown.has(id) && !rows.has(id)) closedLogs.delete(id);
    cache = { at: now, value: { now, today, open, done, robots: gone.filter(r => core.isAuto(r.via)) } };
    return cache.value;
  };

  const progressInfo = () => ({
    reading: !!progress.reading && !!progress.first, ready: progress.first ? progress.ready : 'all', error: progress.error,
    part: progress.bytes ? Math.min(99, Math.floor((progress.done / progress.bytes) * 100)) : 0,
  });
  const slim = ({ file, via, ...s }) => s;
  const dress = (app, s, who) => slim(app.replies ? app.replies.dress(s, who) : s);       // what the hooks know about it, and your reply
  const newest = list => list.sort((a, b) => b.since - a.since);

  return {
    open: () => collect().open,
    folders: () => live.folders,
    state(auto, who) {
      const { open, done, robots, now } = collect();
      const seen = auto ? open : open.filter(s => !s.auto);
      const extra = auto ? robots.slice(0, 60).map(r => closed(r, now)) : [];
      const counted = new Map();
      if (auto) for (const r of robots.slice(60)) counted.set(r.repo || '', (counted.get(r.repo || '') || 0) + 1);
      return {
        sessions: newest([...seen, ...done, ...extra]).map(s => dress(this, s, who)),
        moreFinished: Object.fromEntries(counted),
        autoToday: robots.length + open.filter(s => s.auto).length,
        folders: live.folders,
        windows: WIN,
        usage: usage.list(live.folders),
        history: progressInfo(),
      };
    },
    session(id, who) {
      const { open, done } = collect();
      const s = [...open, ...done].find(x => x.id === id) || (closedLogs.has(id) ? closed({ sid: id, file: closedLogs.get(id).file, via: closedLogs.get(id).via, last: 0 }, Date.now()) : null);
      if (!s) return null;
      const log = live.logs.get(id) || closedLogs.get(id);
      return { ...dress(this, s, who), ...(s.file ? core.readDetail(s.file, repos, log) : { request: null, reply: null, error: null }) };
    },
    async report(range, auto) {
      const key = `${range}|${auto}`;
      const hit = reports.get(key);
      const keep = range === '30d' || range === 'all' ? 30_000 : 6000;        // the long periods take longer to add up
      if (hit && hit.value && Date.now() - hit.at < keep) return { ...hit.value, history: progressInfo() };
      if (hit && hit.pending) return { ...(await hit.pending), history: progressInfo() };      // one answer for everyone who asks meanwhile
      const { open, done } = collect();
      const args = { range: range || 'today', auto, live: [...open, ...done].map(s => ({ id: s.id, state: s.state, since: s.since, repo: s.repo, auto: s.auto })) };
      // The long periods take about a second to add up, so the history thread does it and this thread stays quick for the page.
      const pending = worker && worker.alive ? worker.ask(args) : Promise.resolve().then(() => history.report(args));
      const gen = cleared;
      reports.set(key, { at: Date.now(), pending });
      try {
        const value = await pending;
        if (gen === cleared) reports.set(key, { at: Date.now(), value }); else reports.delete(key);
        return { ...value, history: progressInfo() };
      } catch (e) { reports.delete(key); throw e; }
    },
    async csv(range, auto) { return toCsv(await this.report(range, auto)); },
    async close() { if (worker) await worker.terminate(); history.close(); },
  };
}

function openBrowser(url) {
  if (WIN) spawn('cmd', ['/c', 'start', '', url], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
  else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

/** Asks whatever is on our port whether it is Claude Watch, started by you. */
function isOurs(done) {
  if (!myPort(PORT)) return done(false);
  http.get({ host: HOST, port: PORT, path: '/api/ping', timeout: 3000 }, res => {
    let s = '';
    res.on('data', d => { s += d; }).on('end', () => done(s.includes('claude-watch')));
  }).on('error', () => done(false)).on('timeout', function () { this.destroy(); });
}

function main() {
  const core = require('./core.js');
  const dataDir = path.join(__dirname, 'data');
  const url = `http://${HOST}:${PORT}/`;
  const wantsBrowser = process.argv.includes('--open');
  const server = http.createServer();
  server.requestTimeout = 60 * 60_000;              // a big video upload can take longer than the 5 minutes Node allows

  server.on('error', e => {
    if (e.code !== 'EADDRINUSE') throw e;
    isOurs(ours => {
      if (ours) {
        console.log(`\n  Claude Watch is already running in another window: ${url}\n`);
        if (wantsBrowser) openBrowser(url);
        setTimeout(() => process.exit(0), 1500);
      } else {
        console.error(`\n  Another ${myPort(PORT) ? 'program' : 'user of this computer'} is using port ${PORT}, so Claude Watch cannot start.\n`);
        process.exit(1);
      }
    });
  });

  // Take the port first: if Claude Watch already runs, this one must not touch the history file.
  server.listen(PORT, HOST, () => {
    try { fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 }); fs.accessSync(dataDir, fs.constants.W_OK); } catch {
      console.error(`\n  Claude Watch may not write in its own folder: ${__dirname}\n  Move that folder to a place of your own, for example your home folder.\n`);
      process.exit(1);
    }
    let config = {};
    try { config = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')) || {}; } catch { /* no settings file */ }
    const extra = Array.isArray(config.extraFolders) ? config.extraFolders : [];
    const findFolders = () => core.findClaudeFolders({ extra, allUsers: true });
    const folders = findFolders();
    const live = config.liveUsage !== false;
    const app = createApp({ dataDir, folders, findFolders, askUsage: live && (dir => require('./ask-claude.js').askUsage(dir, { cwd: dataDir })) });
    server.on('request', createHandler(app));
    // Your phone through a port forward: off until you turn it on with the phone button. See remote.js.
    const { Remote } = require('./remote.js');
    app.remote = new Remote({ dataDir, headers: HEADERS, handler: createHandler(app, { kind: () => 'remote' }), port: Number(config.remotePort) || undefined });
    app.remote.start().catch(e => console.error(`  Phone access could not start: ${e.message}`));
    // What you answer on the page goes to the session that asked. See replies.js.
    const { Replies } = require('./replies.js');
    app.replies = new Replies({ dataDir, sessions: app.open, folders: app.folders, log: console.log });
    setInterval(() => { try { app.replies.tick(); } catch (e) { console.error(e); } }, 3000);
    // The Videos tab: an uploaded MP4 is cut into pictures and speech here, and your own Claude Code reads them. See video.js.
    const { Videos, videoWords } = require('./video.js');
    app.videos = new Videos({ dataDir, log: console.log, model: typeof config.videoModel === 'string' ? config.videoModel : '',
      fps: Number(config.videoFps) > 0 ? Number(config.videoFps) : 30, speech: typeof config.videoSpeech === 'string' ? config.videoSpeech : 'large-v3-turbo',
      words: typeof config.videoWords === 'string' ? config.videoWords : videoWords() });
    // The Chat tab: your own Claude Code answers from the Kafa brain only. See chat.js. A running answer ends with Claude Watch.
    const { Chat } = require('./chat.js');
    app.chat = new Chat({ dataDir, log: console.log, model: typeof config.chatModel === 'string' ? config.chatModel : '' });
    app.kafa = new (require('./kafa-data.js').KafaData)();
    app.users = new (require('./remote-users.js').RemoteUsers)({ dataDir });
    process.on('exit', () => app.chat.stopAll());
    console.log(`\n  Claude Watch is running:  ${url}\n`);
    console.log(folders.length ? `  Watching:  ${folders.join('\n             ')}` : '  No Claude folder found yet. It will look again every minute.');
    if (live) console.log('  Live usage: your own Claude Code asks Anthropic for it, every 5 minutes while the page is open.');
    console.log('\n  Keep this window open. To stop Claude Watch, close this window or press Ctrl+C.\n');
    if (wantsBrowser) openBrowser(url);
  });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(0));
}

module.exports = { createApp, createHandler, hostKind, PORT, HOST, HEADERS };
if (require.main === module) {
  try { require('node:sqlite'); } catch {
    console.error('\n  Claude Watch needs a newer Node.js (22.13 or later). Get it from https://nodejs.org\n');
    process.exit(1);
  }
  main();
}
