'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createApp, createHandler, hostKind, PORT, HOST } = require('../server.js');
const { sameUser, myPort, userOf, written } = require('../same-user.js');
const { tempDir, write, you, claude, title, lines, snapshot } = require('./helpers.js');

const MIN = 60_000;

/** A running test server with a pretend Claude folder. `ask` sends a request with any headers. */
async function serve(t, logs = {}) {
  const dir = tempDir(), folder = path.join(dir, '.claude');
  fs.mkdirSync(path.join(folder, 'sessions'), { recursive: true });
  for (const [name, list] of Object.entries(logs)) write(path.join(folder, 'projects', 'p', name), lines(list));
  const before = snapshot(folder);
  const app = createApp({ dataDir: path.join(dir, 'data'), folders: [folder] });
  const server = http.createServer(createHandler(app, { owner: done => done('me@example.com') }));
  await new Promise(r => server.listen(0, HOST, r));
  t.after(async () => { server.closeAllConnections(); server.close(); await app.close(); assert.deepEqual(snapshot(folder), before, 'the Claude folder was changed'); });
  const ask = (url, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
    http.request({ host: HOST, port: server.address().port, path: url, method, headers: { Host: `127.0.0.1:${PORT}`, ...headers } }, res => {
      let body = '';
      res.setEncoding('utf8').on('data', d => { body += d; }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body, json: () => JSON.parse(body) }));
    }).on('error', reject).end();
  });
  return { ask, folder };
}

test('listens on this computer only, on port 4317', () => {
  assert.deepEqual([HOST, PORT], ['127.0.0.1', 4317]);
});

test('only known addresses are allowed', () => {
  for (const h of ['127.0.0.1:4317', 'localhost:4317', 'LOCALHOST', '127.0.0.1']) assert.equal(hostKind(h), 'local', h);
  for (const h of ['my-pc.tail1234.ts.net', 'my-pc.tail1234.ts.net:443', 'MY-PC.Tail1234.TS.NET']) assert.equal(hostKind(h), 'phone', h);
  for (const h of ['', undefined, 'evil.com', 'evil.com:4317', 'ts.net', 'evilts.net', 'x.ts.net.evil.com', '127.0.0.1.evil.com', '192.168.1.5:4317', 'a b.ts.net', '127.0.0.1:4317@evil.com']) assert.equal(hostKind(h), null, String(h));
});

test('Linux: knows which user has a connection', () => {
  const table = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:10DD 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5550 1 0000000000000000 100 0 0 10 0
   1: 0100007F:10DD 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 5551 1 0000000000000000 20 4 30 10 -1
   2: 0100007F:D431 0100007F:10DD 01 00000000:00000000 00:00000000 00000000  1000        0 5552 1 0000000000000000 20 4 30 10 -1
   3: 0200007F:D431 0100007F:10DD 01 00000000:00000000 00:00000000 00000000  1001        0 5553 1 0000000000000000 20 4 30 10 -1
   4: 0100007F:D432 0100007F:10DD 01 00000000:00000000 00:00000000 00000000     0        0 5554 1 0000000000000000 20 4 30 10 -1
   5: 0100007F:D433 0100007F:10DD 05 00000000:00000000 00:00000000 00000000     0        0 0 1 0000000000000000 20 4 30 10 -1\n`;
  const me = '0100007F:10DD', who = from => userOf(table, from, me, '01');
  assert.deepEqual([who('0100007F:D431'), who('0200007F:D431'), who('0100007F:D432'), who('0100007F:D433'), who('0100007F:D434')], ['1000', '1001', '0', '', ''], 'the same port at 127.0.0.2 is somebody else');
  assert.equal(userOf(table, me, '00000000:0000', '0A'), '1000', 'who waits for connections');
});

test('Linux: finds a real connection in its table', { skip: process.platform !== 'linux' && 'only on Linux' }, async t => {
  const server = http.createServer((req, res) => res.end()), sockets = [];
  server.on('connection', s => sockets.push(s));
  await new Promise(r => server.listen(0, HOST, r));
  const { port } = server.address(), client = http.get({ host: HOST, port, agent: new http.Agent({ keepAlive: true }) });
  t.after(() => { client.destroy(); server.closeAllConnections(); server.close(); });
  await new Promise(r => client.on('response', r));
  const table = fs.readFileSync('/proc/net/tcp', 'latin1'), [s] = sockets, me = String(process.getuid());
  assert.equal(userOf(table, written(s.remoteAddress, s.remotePort), written(s.localAddress, s.localPort), '01'), me);
  assert.equal(userOf(table, written(HOST, port), '00000000:0000', '0A'), me);
  assert.ok(sameUser(s) && myPort(port));
});

test('the start files for Linux have the line ends of Linux', () => {
  for (const f of ['start.sh', 'phone.sh']) assert.match(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), /^#!\/bin\/sh\n[^\r]*$/, f);
});

test('refuses unknown addresses, other websites, other people and changes', async t => {
  const { ask } = await serve(t);
  assert.equal((await ask('/')).status, 200);
  assert.equal((await ask('/', { Host: 'evil.com' })).status, 403);
  assert.equal((await ask('/api/state', { Host: 'evil.com' })).status, 403);
  assert.equal((await ask('/api/state', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await ask('/api/state', { 'Sec-Fetch-Site': 'same-origin' })).status, 200);
  assert.equal((await ask('/api/state', {}, 'POST')).status, 405);
  const phone = { Host: 'my-pc.tail1234.ts.net' };
  assert.equal((await ask('/', phone)).status, 403, 'no login, for example from the internet');
  assert.equal((await ask('/', { ...phone, 'Tailscale-User-Login': 'somebody@example.com' })).status, 403);
  assert.equal((await ask('/', { ...phone, 'Tailscale-User-Login': 'Me@Example.com' })).status, 200);
});

test('gives out only the files of the page', async t => {
  const { ask } = await serve(t);
  for (const f of ['/', '/app.js', '/style.css', '/icon.svg', '/ticker.js', '/app.webmanifest']) assert.equal((await ask(f)).status, 200, f);
  for (const f of ['/server.js', '/../server.js', '/..%2fserver.js', '/data/history.db', '/public/app.js', '/.git', '/x', '/api/x', '//evil.com/app.js']) assert.equal((await ask(f)).status, 404, f);
  const { headers } = await ask('/');
  assert.match(headers['content-security-policy'], /default-src 'none'; script-src 'self';/);
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['access-control-allow-origin'], undefined);
});

test('the page never puts log text in as HTML, and loads nothing from outside', () => {
  const dir = path.join(__dirname, '..', 'public');
  const js = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|new Function|DOMParser|srcdoc/);
  for (const f of fs.readdirSync(dir)) {
    const outside = (fs.readFileSync(path.join(dir, f), 'utf8').match(/https?:\/\/[^\s'"`)]+/g) || []).filter(u => !u.startsWith('http://www.w3.org/'));
    // Not a load from outside: a pattern in a regex, or an address shown to the user with a placeholder in it.
    assert.deepEqual(outside.filter(u => !u.includes('[^') && !u.includes('${') && !u.startsWith('https://your-')), [], f);
  }
});

test('closed sessions of today are finished, their details can be read, and automatic runs are only counted', async t => {
  const now = Date.now(), evil = '<img src=x onerror=alert(1)>';
  const { ask } = await serve(t, {
    'aaa.jsonl': [title(`Fix ${evil}`), you(now - 3 * MIN, `please ${evil}`), claude(now - 2 * MIN, 'm1', { text: 'Done. Shall I go on?', usage: { output_tokens: 1000 } })],
    'robot.jsonl': [you(now - 3 * MIN, 'tick', { entrypoint: 'sdk-cli' }), claude(now - 2 * MIN, 'm2', { text: 'ok', entrypoint: 'sdk-cli' })],
  });
  let state;
  for (let i = 0; i < 100; i++) {
    state = (await ask('/api/state')).json();
    if (state.sessions.length && state.autoToday) break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(state.sessions.length, 1);
  const [s] = state.sessions;
  assert.deepEqual([s.id, s.state, s.open, s.title, s.where, s.file], ['aaa', 'finished', false, `Fix ${evil}`, 'Terminal', undefined]);
  assert.equal(state.autoToday, 1);
  assert.equal((await ask('/api/state?auto=1')).json().sessions.length, 2);

  const d = (await ask('/api/session?id=aaa')).json();
  assert.deepEqual([d.request.text, d.reply.text], [`please ${evil}`, 'Done. Shall I go on?']);
  for (const id of ['', 'zzz', '../../x', '..%5C..%5Cx']) assert.equal((await ask(`/api/session?id=${id}`)).status, 404);

  const r = (await ask('/api/report?range=today')).json();
  assert.deepEqual([r.total.sessions, r.total.finished, r.total.out, r.autoRuns.sessions], [1, 1, 1000, 1]);
  const csv = await ask('/api/report.csv?range=7d');
  assert.match(csv.headers['content-disposition'], /filename="claude-watch-7d\.csv"/);
  assert.match(csv.body, /^\ufeffRepo,/);
  assert.equal((await ask('/api/report?range=nonsense')).json().range, 'today');
});

test('an answer that did not change is not sent again', async t => {
  const { ask } = await serve(t);
  await new Promise(r => setTimeout(r, 600));
  const one = await ask('/api/state');
  const two = await ask('/api/state', { 'X-Have': one.headers['x-tag'] });
  assert.deepEqual([two.status, two.body], [204, '']);
  assert.ok(Math.abs(Number(two.headers['x-now']) - Date.now()) < 5000);
});

test('the phone setting is seen and changed only from this computer, and a phone that remote.js let in is served', async t => {
  const { ask } = await serve(t);
  assert.equal((await ask('/api/remote')).status, 404, 'no phone door in tests');
  const app = { remote: { status: () => ({ on: false, port: 4319 }), act: async b => { app.last = b; } } }, JSON_TYPE = { 'Content-Type': 'application/json' };
  const server = http.createServer(createHandler(app, { owner: done => done('me@example.com') }));
  await new Promise(r => server.listen(0, HOST, r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const send = (url, headers = {}, method = 'GET', body = '') => new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port: server.address().port, path: url, method, headers: { Host: `127.0.0.1:${PORT}`, ...headers } }, res => {
      let s = '';
      res.setEncoding('utf8').on('data', d => { s += d; }).on('end', () => resolve({ status: res.statusCode, body: s }));
    });
    req.on('error', reject);
    req.end(body);
  });
  assert.equal((await send('/api/remote')).status, 200);
  assert.equal((await send('/api/remote', JSON_TYPE, 'POST', '{"on":true}')).status, 200);
  assert.deepEqual(app.last, { on: true });
  assert.equal((await send('/api/remote', JSON_TYPE, 'POST', 'not json')).status, 400);
  assert.equal((await send('/api/remote', {}, 'POST', '{"on":false}')).status, 400, 'a form of another website cannot say it is JSON');
  assert.equal((await send('/api/remote', { ...JSON_TYPE, Origin: 'https://evil.com' }, 'POST', '{"on":false}')).status, 400);
  assert.deepEqual(app.last, { on: true });
  assert.equal((await send('/api/state', {}, 'POST')).status, 405, 'nothing else takes a POST');
  assert.equal((await send('/api/remote', { Host: 'pc.tail1.ts.net', 'Tailscale-User-Login': 'me@example.com' })).status, 403, 'not through Tailscale');
  assert.equal((await send('/api/remote', { Host: 'pc.tail1.ts.net', 'Tailscale-User-Login': 'me@example.com' }, 'POST', '{"on":false}')).status, 405);
  assert.equal((await send('/api/remote', { 'Sec-Fetch-Site': 'cross-site' }, 'POST', '{"on":false}')).status, 403, 'not from another website');
  const phone = http.createServer(createHandler(app, { kind: () => 'remote' }));
  await new Promise(r => phone.listen(0, HOST, r));
  t.after(() => { phone.closeAllConnections(); phone.close(); });
  const through = await new Promise((resolve, reject) => http.get({ host: HOST, port: phone.address().port, path: '/api/ping', headers: { Host: '203.0.113.5:4318' } }, res => resolve(res.statusCode)).on('error', reject));
  assert.equal(through, 200, 'any address, because remote.js already checked the cookie');
});

/** A server with a pretend reply part, and a way to send it anything. */
async function withReplies(t, replies, options = {}) {
  const server = http.createServer(createHandler({ replies, state: (auto, who) => who, session: (id, who) => who }, { owner: done => done('me@example.com'), ...options }));
  await new Promise(r => server.listen(0, HOST, r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const send = (url, headers = {}, method = 'GET', body = '') => new Promise((resolve, reject) => {
    send.last = http.request({ host: HOST, port: server.address().port, path: url, method, headers: { Host: `127.0.0.1:${PORT}`, ...headers } }, res => {
      let s = '';
      res.setEncoding('utf8').on('data', d => { s += d; }).on('end', () => resolve({ status: res.statusCode, body: s }));
    });
    send.last.on('error', reject);
    send.last.end(body);
  });
  return send;
}
const JSON_TYPE = { 'Content-Type': 'application/json' }, HOOK = { ...JSON_TYPE, 'X-Claude-Watch': 'hook' }, PHONE = { Host: 'pc.tail1.ts.net', 'Tailscale-User-Login': 'me@example.com' };

test('the reply settings and the hooks are only for this computer, and a hook can wait for its answer', async t => {
  const { ask } = await serve(t);
  assert.equal((await ask('/api/replies')).status, 404, 'no reply part in this test');
  const acts = [];
  let reply;
  const send = await withReplies(t, { phone: true, status: () => ({ phone: true }), act: b => { acts.push(b); if (b.hooks === 'bad') throw new Error('This is not one of your Claude folders.'); },
    hook: (b, gone) => { acts.push(b); return b.kind === 'stop' ? new Promise(r => { reply = r; gone(() => acts.push('gone')); }) : {}; } });
  assert.deepEqual(await send('/api/replies'), { status: 200, body: '{"phone":true}' });
  assert.equal((await send('/api/replies', JSON_TYPE, 'POST', '{"phone":false}')).status, 200);
  assert.deepEqual(acts, [{ phone: false }]);
  assert.deepEqual(await send('/api/replies', JSON_TYPE, 'POST', '{"hooks":"bad"}'), { status: 409, body: 'This is not one of your Claude folders.' });
  acts.length = 0;
  const no = [[{}, 400], [{ 'Content-Type': 'text/plain' }, 400], [{ ...JSON_TYPE, Origin: 'https://evil.com' }, 400], [{ ...JSON_TYPE, 'Sec-Fetch-Site': 'cross-site' }, 403], [{ ...JSON_TYPE, Host: 'evil.com' }, 403], [{ ...JSON_TYPE, ...PHONE }, 405]];
  for (const [headers, status] of no) assert.equal((await send('/api/replies', headers, 'POST', '{"phone":true}')).status, status, JSON.stringify(headers));
  assert.equal((await send('/api/replies', JSON_TYPE, 'POST', 'null')).status, 400);
  assert.equal((await send('/api/replies', PHONE)).status, 403);
  for (const [headers, method] of [[JSON_TYPE, 'POST'], [HOOK, 'GET'], [{ ...HOOK, 'Sec-Fetch-Site': 'cross-site' }, 'POST']]) assert.equal((await send('/api/hook', headers, method, method === 'GET' ? '' : '{}')).status, 403);
  assert.equal((await send('/api/hook', { ...HOOK, ...PHONE }, 'POST', '{}')).status, 405);
  assert.equal((await send('/api/hook', HOOK, 'POST', 'x')).status, 400);
  assert.deepEqual(acts, [], 'none of these reached it');

  assert.deepEqual(await send('/api/hook', HOOK, 'POST', '{"kind":"ask"}'), { status: 200, body: '{}' });
  const waiting = send('/api/hook', HOOK, 'POST', '{"kind":"stop"}');
  while (!reply) await new Promise(r => setTimeout(r, 5));
  reply({ say: 'yes' });
  assert.deepEqual(await waiting, { status: 200, body: '{"say":"yes"}' });
  // A hook that ends by itself is noticed.
  acts.length = 0;
  reply = null;
  send('/api/hook', HOOK, 'POST', '{"kind":"stop"}').catch(() => {});
  while (!reply) await new Promise(r => setTimeout(r, 5));
  send.last.destroy();
  for (let i = 0; i < 200 && acts.length < 2; i++) await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(acts, [{ kind: 'stop' }, 'gone']);
});

test('a reply comes from our own page only, and from a phone only when you allowed it', async t => {
  const got = [], replies = { phone: false, reply: b => { got.push(b); if (b.key === 'old') throw new Error('Claude is not waiting for this any more.'); } };
  const send = await withReplies(t, replies), remote = await withReplies(t, replies, { kind: () => 'remote' });
  const body = '{"session":"a","key":"k","answers":["yes"]}', OUT = { Host: '203.0.113.5:4319' };
  assert.deepEqual(await send('/api/reply', { ...JSON_TYPE, Origin: `http://127.0.0.1:${PORT}` }, 'POST', body), { status: 200, body: '{"ok":true}' });
  assert.deepEqual(got, [{ session: 'a', key: 'k', answers: ['yes'] }]);
  assert.deepEqual(await send('/api/reply', JSON_TYPE, 'POST', '{"key":"old"}'), { status: 409, body: 'Claude is not waiting for this any more.' });
  got.length = 0;
  const no = [[{}, 400], [{ 'Content-Type': 'text/plain' }, 400], [{ ...JSON_TYPE, Origin: 'https://evil.com' }, 400], [{ ...JSON_TYPE, Origin: 'null' }, 400], [{ ...JSON_TYPE, 'Sec-Fetch-Site': 'cross-site' }, 403], [{ ...JSON_TYPE, 'Sec-Fetch-Site': 'same-site' }, 403],
    [{ ...JSON_TYPE, Host: 'evil.com' }, 403], [{ ...JSON_TYPE, ...PHONE }, 403], [{ ...JSON_TYPE, ...PHONE, 'Tailscale-User-Login': 'other@example.com' }, 403]];
  for (const [headers, status] of no) assert.equal((await send('/api/reply', headers, 'POST', body)).status, status, JSON.stringify(headers));
  assert.equal((await remote('/api/reply', { ...JSON_TYPE, ...OUT }, 'POST', body)).status, 403);
  assert.equal((await send('/api/reply')).status, 404);
  assert.deepEqual(got, [], 'none of these reached a session');
  assert.deepEqual((await send('/api/state')).body, '{"here":true,"may":true}');
  assert.deepEqual([(await send('/api/state', PHONE)).body, (await remote('/api/session?id=a', OUT)).body], ['{"here":false,"may":false}', '{"here":false,"may":false}']);

  replies.phone = true;                                                            // you allowed it on the computer
  assert.equal((await send('/api/reply', { ...JSON_TYPE, ...PHONE, Origin: 'https://pc.tail1.ts.net' }, 'POST', body)).status, 200);
  assert.equal((await remote('/api/reply', { ...JSON_TYPE, ...OUT, Origin: 'https://203.0.113.5:4319' }, 'POST', body)).status, 200);
  assert.equal((await remote('/api/reply', { ...JSON_TYPE, ...OUT, Origin: 'https://evil.com' }, 'POST', body)).status, 400);
  assert.equal((await send('/api/reply', { ...JSON_TYPE, ...PHONE, 'Tailscale-User-Login': 'other@example.com' }, 'POST', body)).status, 403);
  for (const url of ['/api/replies', '/api/remote', '/api/hook']) assert.equal((await remote(url, { ...HOOK, ...OUT }, 'POST', '{}')).status, 405, 'only the reply itself');
  assert.equal(got.length, 2);
});

test('the Chat is only for this computer and our own page: list, read, ask, stop and hide', async t => {
  const did = [];
  const chat = {
    list: () => [{ id: 'cabc123-0a0b0c', title: 'Pro plan storage' }],
    identity: async ({ fresh }) => ({ ok: true, key: 'team', handle: null, fresh }),
    running: () => null,
    get: id => (id === 'cabc123-0a0b0c' ? { id, turns: [] } : null),
    ask: async (id, question) => {
      did.push(['ask', id, question]);
      if (question === 'busy') throw Object.assign(new Error('An answer is still being written.'), { status: 409 });
      return { id: 'cabc123-0a0b0c' };
    },
    stop: id => { did.push(['stop', id]); return id === 'cabc123-0a0b0c'; },
    hide: id => { did.push(['hide', id]); return id === 'cabc123-0a0b0c'; },
  };
  const send = await withReplies(t, null);
  const server = http.createServer(createHandler({ chat }, { owner: done => done('me@example.com') }));
  await new Promise(r => server.listen(0, HOST, r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const go = (url, headers = {}, method = 'GET', body = '') => new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port: server.address().port, path: url, method, headers: { Host: `127.0.0.1:${PORT}`, ...headers } }, res => {
      let s = '';
      res.setEncoding('utf8').on('data', d => { s += d; }).on('end', () => resolve({ status: res.statusCode, body: s }));
    });
    req.on('error', reject);
    req.end(body);
  });
  assert.equal((await send('/api/chat')).status, 404, 'no chat part, no chat');

  const list = await go('/api/chat?fresh=1');
  assert.equal(list.status, 200);
  assert.deepEqual(JSON.parse(list.body), { chats: chat.list(), me: { ok: true, key: 'team', handle: null, fresh: true }, running: null });
  assert.equal((await go('/api/chat/get?id=cabc123-0a0b0c')).status, 200);
  assert.equal((await go('/api/chat/get?id=nope')).status, 404);

  const asked = await go('/api/chat/ask', JSON_TYPE, 'POST', JSON.stringify({ chat: null, question: 'What storage on Pro?' }));
  assert.deepEqual([asked.status, JSON.parse(asked.body)], [200, { id: 'cabc123-0a0b0c' }]);
  const busy = await go('/api/chat/ask', JSON_TYPE, 'POST', JSON.stringify({ chat: 'cabc123-0a0b0c', question: 'busy' }));
  assert.deepEqual([busy.status, JSON.parse(busy.body)], [409, { error: 'An answer is still being written.' }]);
  assert.equal((await go('/api/chat/stop', JSON_TYPE, 'POST', '{"id":"cabc123-0a0b0c"}')).status, 200);
  assert.equal((await go('/api/chat/hide', JSON_TYPE, 'POST', '{"id":"other"}')).status, 404);
  assert.deepEqual(did, [['ask', null, 'What storage on Pro?'], ['ask', 'cabc123-0a0b0c', 'busy'], ['stop', 'cabc123-0a0b0c'], ['hide', 'other']]);

  assert.equal((await go('/api/chat/ask', {}, 'POST', '{"question":"x"}')).status, 400, 'a form of another website cannot say it is JSON');
  assert.equal((await go('/api/chat/ask', { ...JSON_TYPE, 'Sec-Fetch-Site': 'cross-site' }, 'POST', '{"question":"x"}')).status, 403);
  assert.equal((await go('/api/chat', PHONE)).status, 403, 'not from a phone');
  assert.equal((await go('/api/chat/ask', { ...PHONE, ...JSON_TYPE }, 'POST', '{"question":"x"}')).status, 405);
  assert.equal(did.length, 4, 'nothing refused reached the chat');
});

test('the Kafa Brain data: only this computer, only from our page, and a failure in plain words', async t => {
  const did = [];
  const kafa = {
    section: async (name, o) => { did.push([name, o]); if (name === 'down') throw new Error('not reachable'); if (name === 'nope') throw Object.assign(new Error('There is no such section.'), { status: 400 }); return { rows: [], total: 0 }; },
    item: async (kind, id) => ({ kind, id }), lines: async (call, after) => ({ call, after }),
  };
  const server = http.createServer(createHandler({ kafa }, { owner: done => done('me@example.com') }));
  await new Promise(r => server.listen(0, HOST, r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const go = (url, headers = {}) => new Promise((resolve, reject) => {
    http.get({ host: HOST, port: server.address().port, path: url, headers: { Host: `127.0.0.1:${PORT}`, ...headers } }, res => {
      let s = '';
      res.setEncoding('utf8').on('data', d => { s += d; }).on('end', () => resolve({ status: res.statusCode, body: s }));
    }).on('error', reject);
  });
  assert.equal((await go('/api/kafa/section?name=team', PHONE)).status, 403);
  assert.equal((await go('/api/kafa/section?name=team', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal(did.length, 0, 'nothing refused reached the Kafa brain');
  assert.deepEqual(JSON.parse((await go('/api/kafa/section?name=tickets&only=blocked&fresh=1')).body), { rows: [], total: 0 });
  assert.deepEqual(did, [['tickets', { fresh: true, only: 'blocked' }]]);
  assert.deepEqual(JSON.parse((await go('/api/kafa/item?kind=call&id=3')).body), { kind: 'call', id: '3' });
  assert.deepEqual(JSON.parse((await go('/api/kafa/lines?call=3&after=200')).body), { call: '3', after: '200' });
  const down = await go('/api/kafa/section?name=down');
  assert.deepEqual([down.status, JSON.parse(down.body)], [502, { error: 'not reachable' }]);
  assert.equal((await go('/api/kafa/section?name=nope')).status, 400);
  assert.equal((await go('/api/kafa/other')).status, 404);
});
