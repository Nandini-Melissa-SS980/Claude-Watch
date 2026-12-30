'use strict';
// The phone door of remote.js: a 6-digit code, a cookie, and nothing without them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const path = require('node:path');
const { createApp, createHandler, HEADERS } = require('../server.js');
const { Remote, selfSigned, addresses, CODE_TRIES, FAILS } = require('../remote.js');
const { tempDir, write, you, claude, lines } = require('./helpers.js');

const MIN = 60_000;

/** A dashboard with one closed session of today, and the phone door in front of it. Plain http unless `secure`. */
async function door(t, { secure = false, dataDir = '' } = {}) {
  const dir = tempDir(), folder = path.join(dir, '.claude'), now = Date.now();
  fs.mkdirSync(path.join(folder, 'sessions'), { recursive: true });
  write(path.join(folder, 'projects', 'p', 'aaa.jsonl'), lines([you(now - 3 * MIN, 'go'), claude(now - 2 * MIN, 'm1', { text: 'Done.' })]));
  const data = dataDir || path.join(dir, 'data');
  const app = createApp({ dataDir: data, folders: [folder] });
  const remote = new Remote({ dataDir: data, headers: HEADERS, handler: createHandler(app, { kind: () => 'remote' }), port: 0, serve: secure ? null : h => http.createServer(h), log: () => {} });
  t.after(async () => { await remote.close(); await app.close(); });
  const ask = (url, { method = 'GET', headers = {}, body = '' } = {}) => new Promise((resolve, reject) => {
    const req = (secure ? https : http).request({ host: '127.0.0.1', port: remote.port, path: url, method, rejectUnauthorized: false,
      headers: { Host: `203.0.113.5:${remote.port}`, ...headers } }, res => {           // a public address, as through a router
      let s = '';
      res.setEncoding('utf8').on('data', d => { s += d; }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: s, json: () => JSON.parse(s) }));
    });
    req.on('error', reject);
    req.end(body);
  });
  const pair = code => ask('/api/pair', { method: 'POST', body: code, headers: { 'Content-Type': 'text/plain' } });
  return { app, remote, ask, pair, data };
}
const cookieOf = r => r.headers['set-cookie'][0].split(';')[0];

test('off until it is turned on; then there is only the sign-in page without a code', async t => {
  const { remote, ask } = await door(t);
  assert.equal(remote.status().on, false);
  await remote.set(true);
  assert.ok(remote.port > 0);
  assert.deepEqual([remote.status().on, JSON.parse(fs.readFileSync(remote.file, 'utf8')).on], [true, true]);
  const page = await ask('/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.match(page.body, /sign in/);
  assert.match(page.headers['content-security-policy'], /default-src 'none'/);
  assert.match((await ask('/style.css')).headers['content-type'], /text\/css/);
  assert.deepEqual([(await ask('/app.js')).status, (await ask('/app.js')).headers.location], [302, '/'], 'other files wait behind the sign-in');
  assert.equal((await ask('/api/state')).status, 401);
  assert.equal((await ask('/api/state', { method: 'POST' })).status, 401);
  assert.deepEqual([(await ask('/api/pair', { method: 'POST', body: '123456' })).status], [403], 'no code has been made');
});

test('a code lets one phone in with a cookie, wrong tries use it up, and the phone cannot change the setting', async t => {
  const { remote, ask, pair } = await door(t);
  await remote.set(true);
  const { code } = remote.newCode();
  assert.match(code, /^\d{6}$/);
  const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
  for (let i = 1; i < CODE_TRIES; i++) assert.match((await pair(wrong)).body, /Wrong code/);
  assert.match((await pair(wrong)).body, /used up/);
  assert.equal(remote.status().code, null, 'the code is gone');
  assert.match((await pair(code)).body, /no code right now/, 'and the right one does not work any more');

  const fresh = remote.newCode().code;
  const ok = await pair(`${fresh.slice(0, 3)} ${fresh.slice(3)}`);
  assert.equal(ok.status, 200);
  assert.match(ok.headers['set-cookie'][0], /^cw=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=7776000$/);
  const cookie = cookieOf(ok);
  assert.equal((await pair(fresh)).status, 403, 'a code works once');
  const state = await ask('/api/state', { headers: { Cookie: cookie } });
  assert.equal(state.status, 200);
  assert.ok(Array.isArray(state.json().sessions), 'the real answer, not the sign-in page');
  assert.match((await ask('/', { headers: { Cookie: cookie } })).body, /<title>Claude Watch<\/title>/, 'the real page');
  assert.equal((await ask('/api/remote', { headers: { Cookie: cookie } })).status, 403, 'only this computer sees the phone settings');
  assert.equal((await ask('/api/remote', { method: 'POST', headers: { Cookie: cookie }, body: '{"on":false}' })).status, 405);
  assert.equal(remote.status().on, true);
  assert.equal((await ask('/api/state', { headers: { Cookie: 'cw=' + 'A'.repeat(43) } })).status, 401, 'a made-up cookie');
});

test('a phone that is signed in can send a reply only after you allowed it on the computer', async t => {
  const { app, remote, ask, pair } = await door(t), got = [];
  app.replies = { phone: false, reply: b => got.push(b), dress: s => s };
  await remote.set(true);
  const cookie = cookieOf(await pair(remote.newCode().code));
  const reply = (more = {}) => ask('/api/reply', { method: 'POST', body: '{"session":"a","key":"k","answers":["yes"]}',
    headers: { 'Content-Type': 'application/json', Origin: `https://203.0.113.5:${remote.port}`, 'Sec-Fetch-Site': 'same-origin', Cookie: cookie, ...more } });
  assert.deepEqual([(await reply({ Cookie: 'x=1' })).status, (await reply()).status], [401, 403]);
  app.replies.phone = true;
  assert.deepEqual([(await reply({ Cookie: 'x=1' })).status, (await reply({ Origin: 'https://evil.com' })).status, got.length], [401, 400, 0]);
  assert.deepEqual([(await reply()).status, got], [200, [{ session: 'a', key: 'k', answers: ['yes'] }]]);
  for (const url of ['/api/replies', '/api/hook']) assert.equal((await ask(url, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Claude-Watch': 'hook' }, body: '{"phone":true}' })).status, 405);
});

test('phones are remembered after a restart, and can all be signed out', async t => {
  const first = await door(t);
  await first.remote.set(true);
  const cookie = cookieOf(await first.pair(first.remote.newCode().code));
  await first.remote.close();

  const second = await door(t, { dataDir: first.data });
  assert.equal(second.remote.status().phones, 1);
  await second.remote.start();                                       // it was on, so it comes back on
  assert.equal(second.remote.status().on, true);
  assert.equal((await second.ask('/api/state', { headers: { Cookie: cookie } })).status, 200);
  second.remote.forget();
  assert.equal((await second.ask('/api/state', { headers: { Cookie: cookie } })).status, 401);
  assert.deepEqual(JSON.parse(fs.readFileSync(second.remote.file, 'utf8')).phones, []);
  await second.remote.set(false);
  assert.equal(second.remote.status().on, false);
  await assert.rejects(second.ask('/'), 'nothing listens any more');
});

test('too many wrong codes pause pairing for everyone', async t => {
  const { remote, pair } = await door(t);
  await remote.set(true);
  let r;
  for (let i = 0; i < FAILS; i++) {
    const code = remote.newCode().code;
    r = await pair(code === '000000' ? '000001' : '000000');
    assert.equal(r.status, 403);
  }
  assert.equal((await pair(remote.newCode().code)).status, 429, 'even the right code must wait now');
});

const make = n => new Promise((res, rej) => selfSigned('claude-watch', n, (e, text) => (e ? rej(e) : res(text))));
const days = c => (Date.parse(c.validTo) - Date.parse(c.validFrom)) / (24 * 3600_000);

test('the certificate that Node.js makes alone says what a browser wants to see', async () => {
  const pem = await make(800), c = new crypto.X509Certificate(pem);
  assert.deepEqual([c.subject, c.issuer, c.subjectAltName, c.keyUsage, c.ca], ['CN=claude-watch', 'CN=claude-watch', 'DNS:claude-watch', ['1.3.6.1.5.5.7.3.1'], false]);
  assert.ok(c.verify(c.publicKey) && c.checkPrivateKey(crypto.createPrivateKey(pem)), 'signed with its own key');
  assert.ok(Date.parse(c.validFrom) < Date.now() && Math.round(days(c)) === 800);
  assert.deepEqual([c.publicKey.asymmetricKeyType, c.publicKey.asymmetricKeyDetails.modulusLength], ['rsa', 2048]);
});

test('this computer makes the certificate and the door speaks HTTPS', async t => {
  const { remote, ask } = await door(t, { secure: true });
  await remote.set(true);
  assert.ok(fs.existsSync(remote.cert), 'the certificate file was made');
  if (process.platform !== 'win32') assert.deepEqual([remote.cert, path.dirname(remote.cert)].map(f => (fs.statSync(f).mode & 0o777).toString(8)), ['600', '700'], 'only for your eyes');
  const page = await ask('/');
  assert.equal(page.status, 200);
  assert.match(page.body, /sign in/);
  const cookie = cookieOf(await ask('/api/pair', { method: 'POST', body: remote.newCode().code }));
  assert.equal((await ask('/api/ping', { headers: { Cookie: cookie } })).status, 200);
  // it stays the same, until its last month
  const pem = fs.readFileSync(remote.cert, 'utf8'), again = async () => { await remote.set(false); await remote.set(true); return fs.readFileSync(remote.cert, 'utf8'); };
  assert.ok(days(new crypto.X509Certificate(pem)) <= 825, 'an iPhone refuses more');
  assert.equal(await again(), pem);
  for (const bad of [await make(20), 'not a certificate']) {
    fs.writeFileSync(remote.cert, bad);
    assert.equal(Math.round(days(new crypto.X509Certificate(await again()))), 800, 'a new one');
  }
  assert.equal((await ask('/')).status, 200);
});

test('the addresses shown are the real network ones', () => {
  const at = address => [{ address, family: 'IPv4', internal: false }], own = { eth0: at('192.168.1.5'), wlp2s0: at('10.0.0.7'), br0: at('192.168.2.5'), 'Wi-Fi': at('192.168.3.5') };
  assert.deepEqual(addresses({ lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }], ...own, docker0: at('172.17.0.1'), 'br-0a1b2c3d4e5f': at('172.18.0.1'), virbr0: at('192.168.122.1'), veth12: at('172.19.0.1'), tailscale0: at('100.101.1.2') }),
    ['192.168.1.5', '10.0.0.7', '192.168.2.5', '192.168.3.5'], 'not the ones that exist only inside this computer');
  for (const a of addresses()) assert.match(a, /^(?!169\.254\.)(?!100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)\d+\.\d+\.\d+\.\d+$/);
});
