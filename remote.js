'use strict';
/*
 * remote.js: Claude Watch on your phone through a normal port forward. Off until you turn it on with the phone button.
 *
 * It is a second server, HTTPS on every address of this computer at port 4319, next to the local one on 127.0.0.1:4317.
 * A phone gets in only with a cookie, and the cookie only with a 6-digit code that the dashboard on this computer shows
 * for ten minutes. The certificate is made on this computer (self-signed, so the phone asks once whether to trust it).
 * Everything it remembers is in data/remote.json: on or off, and a hash of each phone's cookie.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');

const PORT = 4319;                     // 4318 is taken by other programs on many computers (OpenTelemetry, dev servers); data/config.json can change it
const CODE_FOR = 10 * 60_000;          // a code lives this long
const CODE_TRIES = 5;                  // wrong tries before a code is thrown away
const FAILS = 20;                      // wrong tries from everyone, within FAIL_WINDOW, before pairing pauses
const FAIL_WINDOW = 10 * 60_000;
const COOKIE_FOR = 90 * 24 * 3600;     // seconds a phone stays signed in without a visit
const MAX_PHONES = 20;
const DAY = 24 * 3600_000;
const CERT_DAYS = 800;                 // an iPhone refuses a certificate that is good for more than 825 days
const LOGIN_FILES = { '/': 'login.html', '/login.html': 'login.html', '/login.js': 'login.js', '/style.css': 'style.css', '/theme.js': 'theme.js', '/icon.svg': 'icon.svg' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Networks that exist only inside a Linux computer, for containers and virtual machines. */
const INSIDE = /^(?:docker\d|br-[0-9a-f]{12}$|veth|virbr|lxcbr|lxdbr|podman|cni|flannel|vboxnet|vmnet)/;
/** The addresses of this computer on its own networks, for the phone when it is on the same Wi-Fi. */
function addresses(networks = os.networkInterfaces()) {
  const out = [];
  for (const [name, list] of Object.entries(networks)) {
    if (INSIDE.test(name)) continue;
    for (const a of list) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (/^169\.254\./.test(a.address)) continue;                                        // no network at all
      if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address)) continue;           // Tailscale has its own way in
      out.push(a.address);
    }
  }
  return out;
}

/**
 * A self-signed certificate, made by Node.js alone, so that it is the same on every system: done(error, text) gets
 * the key and the certificate as PEM. The numbers are the parts of an X.509 certificate (RFC 5280).
 */
function selfSigned(name, days, done) {
  const part = (tag, ...inside) => {
    const body = Buffer.concat(inside.map(x => Buffer.from(x))), n = body.length;
    return Buffer.concat([Buffer.from(n < 128 ? [tag, n] : n < 256 ? [tag, 0x81, n] : [tag, 0x82, n >> 8, n & 255]), body]);
  };
  const list = (...inside) => part(0x30, ...inside), id = hex => part(6, Buffer.from(hex, 'hex'));
  const extra = (hex, value, ...must) => list(id(hex), ...must, part(4, value));
  const time = ms => part(0x17, new Date(ms).toISOString().replace(/[-:T]|\.\d+/g, '').slice(2));
  crypto.generateKeyPair('rsa', { modulusLength: 2048 }, (err, publicKey, privateKey) => {
    if (err) return done(err);
    const who = list(part(0x31, list(id('550403'), part(0x0c, name)))), how = list(id('2a864886f70d01010b'), part(5));        // the name, and RSA with SHA-256
    const from = Date.now() - DAY;                                                                     // the clock of a phone may be a little behind
    const body = list(part(0xa0, part(2, [2])), part(2, [1], crypto.randomBytes(15)), how, who, list(time(from), time(from + days * DAY)), who, publicKey.export({ type: 'spki', format: 'der' }),
      part(0xa3, list(extra('551d11', list(part(0x82, name))),                                         // for this name,
        extra('551d0f', part(3, [5, 0xa0]), part(1, [255])), extra('551d25', list(id('2b06010505070301'))))));      // and only for a web server
    const cert = list(body, how, part(3, [0], crypto.sign('sha256', body, privateKey)));
    return done(null, `${privateKey.export({ type: 'pkcs8', format: 'pem' })}-----BEGIN CERTIFICATE-----\n${cert.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`);
  });
}

/** The key and the certificate from this file. Makes new ones the first time, and in the last month before they end. */
async function certificate(file) {
  try {
    const pem = fs.readFileSync(file, 'utf8');
    if (Date.parse(new crypto.X509Certificate(pem).validTo) > Date.now() + 30 * DAY) return pem;
  } catch { /* none yet, or not a certificate */ }
  const pem = await new Promise((res, rej) => selfSigned('claude-watch', CERT_DAYS, (e, text) => (e ? rej(e) : res(text))));
  fs.writeFileSync(file, pem, { mode: 0o600 });                                           // only you can read it
  return pem;
}

class Remote {
  /**
   * handler answers requests of a phone that is signed in. headers go on every answer of the login page.
   * serve (tests only) replaces https.createServer; port 0 takes any free port.
   */
  constructor({ dataDir, handler, headers = {}, port = PORT, serve = null, log = console.log }) {
    this.file = path.join(dataDir, 'remote.json');
    this.cert = path.join(dataDir, 'remote.pem');
    this.pub = path.join(__dirname, 'public');
    this.handler = handler;
    this.headers = headers;
    this.wantPort = port;
    this.port = port;
    this.serve = serve;
    this.log = log;
    this.server = null;
    this.code = null;                  // { value, until, tries }
    this.fails = [];                   // when wrong codes came in
    this.error = '';
    this.load();
  }

  load() {
    let s = {};
    try { s = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* not turned on yet */ }
    const old = Date.now() - COOKIE_FOR * 1000;
    this.saved = s;
    this.on = !!s.on;
    this.phones = Array.isArray(s.phones) ? s.phones.filter(p => p && typeof p.hash === 'string' && p.seen > old) : [];
  }
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file, JSON.stringify({ ...this.saved, on: this.on, phones: this.phones }, null, 2));
  }

  /** What the dashboard shows in the phone dialog. */
  status() {
    const code = this.code && this.code.until > Date.now() && this.code.tries < CODE_TRIES ? this.code : null;
    return { on: this.on && !!this.server, port: this.port, addresses: addresses(), code: code ? code.value : null, codeUntil: code ? code.until : 0,
      phones: this.phones.length, certificate: fs.existsSync(this.cert), error: this.error };
  }

  /** Starts the server if it was on last time. */
  start() { return this.on ? this.set(true) : Promise.resolve(); }

  /** Turns phone access on or off. Makes the certificate the first time. */
  async set(on) {
    this.error = '';
    this.on = !!on;
    this.save();
    if (!on) {
      if (this.server) { const s = this.server; this.server = null; s.closeAllConnections(); await new Promise(r => s.close(r)); }
      this.code = null;
      this.log('  Phone access by port forward is off.');
      return;
    }
    if (this.server) return;
    try {
      let options;
      if (!this.serve) {
        const pem = await certificate(this.cert);
        options = { key: pem, cert: pem };
      }
      const server = this.serve ? this.serve((req, res) => this.request(req, res)) : https.createServer(options, (req, res) => this.request(req, res));
      await new Promise((res, rej) => { server.once('error', rej); server.listen(this.wantPort, '0.0.0.0', () => { server.off('error', rej); res(); }); });
      server.on('error', e => { this.error = e.message; this.log(`  Phone access stopped: ${e.message}`); });
      this.port = server.address().port;
      this.server = server;
      this.log(`  Phone access by port forward is on: https://<this computer>:${this.port} (needs the code from the phone button)`);
    } catch (e) {
      this.on = false;
      this.error = e.message;
      this.save();
      throw e;
    }
  }

  /** A new 6-digit code, good for ten minutes and one phone. */
  newCode() {
    this.code = { value: String(crypto.randomInt(0, 1_000_000)).padStart(6, '0'), until: Date.now() + CODE_FOR, tries: 0 };
    return this.status();
  }

  /** Signs every phone out. */
  forget() {
    this.phones = [];
    this.save();
    return this.status();
  }

  /** What the dashboard asks for: { on }, { code: true } or { forget: true }. */
  async act(body) {
    if (body && typeof body.on === 'boolean') await this.set(body.on);
    if (body && body.code === true) this.newCode();
    if (body && body.forget === true) this.forget();
    return this.status();
  }

  async close() { if (this.server) { const s = this.server; this.server = null; s.closeAllConnections(); await new Promise(r => s.close(r)); } }

  // -------------------------------------------------------------- the phone's requests

  phoneOf(req) {
    const m = /(?:^|;\s*)cw=([A-Za-z0-9_-]{20,100})(?:;|$)/.exec(req.headers.cookie || '');
    if (!m) return null;
    const h = sha(m[1]);
    return this.phones.find(p => same(p.hash, h)) || null;
  }

  request(req, res) {
    const phone = this.phoneOf(req);
    if (phone) {
      if (Date.now() - phone.seen > 3600_000) { phone.seen = Date.now(); this.save(); }
      return this.handler(req, res);
    }
    const name = req.url.split('?')[0];
    if (req.method === 'POST' && name === '/api/pair') return this.pair(req, res);
    if (name.startsWith('/api/')) return this.text(res, 401, 'Sign in first: open the page and type the code shown on your computer.');
    if (req.method !== 'GET' && req.method !== 'HEAD') return this.text(res, 405, 'Sign in first.');
    const file = LOGIN_FILES[name];
    if (!file) { res.writeHead(302, { ...this.headers, Location: '/' }); return res.end(); }
    fs.readFile(path.join(this.pub, file), (err, body) => {
      if (err) return this.text(res, 404, 'Not found.');
      res.writeHead(200, { ...this.headers, 'Content-Type': TYPES[path.extname(file)], 'Content-Length': body.length });
      res.end(req.method === 'HEAD' ? undefined : body);
    });
  }

  text(res, status, s) {
    const body = Buffer.from(s);
    res.writeHead(status, { ...this.headers, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': body.length });
    res.end(body);
  }

  pair(req, res) {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', d => { body += d; if (body.length > 64) { body = ''; req.destroy(); } });
    req.on('end', () => {
      const now = Date.now();
      this.fails = this.fails.filter(t => t > now - FAIL_WINDOW);
      if (this.fails.length >= FAILS) return this.text(res, 429, 'Too many wrong codes. Wait ten minutes and try again.');
      const typed = body.replace(/\D/g, '');
      const code = this.code;
      if (!code || code.until < now || code.tries >= CODE_TRIES) return this.text(res, 403, 'There is no code right now. On your computer, open Claude Watch, click the phone button and make a new one.');
      if (typed.length !== 6 || !same(typed, code.value)) {
        code.tries++;
        this.fails.push(now);
        return this.text(res, 403, code.tries >= CODE_TRIES ? 'That code is used up. Make a new one on your computer.' : 'Wrong code. Look at the screen of your computer and try again.');
      }
      this.code = null;
      const token = crypto.randomBytes(32).toString('base64url');
      this.phones.push({ hash: sha(token), made: now, seen: now, agent: String(req.headers['user-agent'] || '').slice(0, 120) });
      while (this.phones.length > MAX_PHONES) this.phones.sort((a, b) => a.seen - b.seen).shift();
      this.save();
      this.log(`  A phone was connected (${this.phones.length} in all).`);
      const cookie = `cw=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${COOKIE_FOR}`;
      const out = Buffer.from(JSON.stringify({ ok: true }));
      res.writeHead(200, { ...this.headers, 'Set-Cookie': cookie, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': out.length });
      res.end(out);
    });
  }
}

module.exports = { Remote, selfSigned, addresses, PORT, CODE_TRIES, FAILS };
