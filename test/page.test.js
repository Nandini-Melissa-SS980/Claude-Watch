'use strict';
// Opens the real page in a hidden browser and follows pretend sessions as they change. Skipped without Edge, Chrome or Chromium.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createApp, createHandler, HOST } = require('../server.js');
const { Replies } = require('../replies.js');
const { tempDir, write, place, you, claude, result, title, lines } = require('./helpers.js');

const MIN = 60_000;
const WIN = process.platform === 'win32';
const BROWSER = [process.env.TEST_BROWSER, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ...['microsoft-edge', 'google-chrome', 'chromium', 'chromium-browser'].map(n => `/usr/bin/${n}`), '/snap/bin/chromium'].find(f => f && fs.existsSync(f));
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(check, what, ms = 15_000) {
  let last;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) {
    try { last = await check(); if (last) return last; } catch (e) { last = e.message; }
  }
  throw new Error(`Waited too long for: ${what} (last: ${last})`);
}

async function openPage(t, url) {
  const profile = tempDir();
  const edge = spawn(BROWSER, [...(WIN ? [] : ['--no-sandbox']), '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-extensions', '--disable-background-networking', '--disable-sync', 'about:blank'], { stdio: 'ignore' });
  t.after(async () => { const gone = new Promise(r => edge.once('exit', r)); edge.kill(); await gone; await sleep(300); });
  const port = await until(() => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 'the browser to start');
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(x => x.type === 'page'), 'a tab');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise(r => { ws.onopen = r; });
  t.after(() => ws.close());
  const waiting = new Map(), errors = [];
  let n = 0;
  ws.onmessage = m => {
    const d = JSON.parse(m.data);
    if (d.id) { waiting.get(d.id)(d); waiting.delete(d.id); }
    if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text);
  };
  const send = (method, params = {}) => new Promise(r => { waiting.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  await send('Runtime.enable');
  await send('Page.enable');
  // A pretend Notification, so the test can read the alerts.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.alertsShown = [];
    window.Notification = class { constructor(title, o) { alertsShown.push(title + ' / ' + o.body); } close() {} static permission = 'granted'; static async requestPermission() { return 'granted'; } };` });
  await send('Page.navigate', { url });
  const js = async expression => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || 'page error');
    return r.result.result.value;
  };
  return { js, errors, send };
}

test('the page follows sessions between Working, Needs you, Stuck, Finished and closed', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 90_000 }, async t => {
  const home = tempDir(), folder = path.join(home, '.claude'), now = Date.now();
  const status = (pid, id, state, more = {}) => write(path.join(folder, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: id, cwd: place('nowhere/shop'), entrypoint: 'cli', status: state, statusUpdatedAt: Date.now(), ...more }));
  const file = id => path.join(folder, 'projects', 'p', `${id}.jsonl`);
  const log = (id, list) => write(file(id), lines(list));
  const add = (id, list) => fs.appendFileSync(file(id), lines(list));
  const evil = '<img src=x onerror="window.hacked=1">';

  // Real process numbers, because the dashboard checks that a session still runs.
  const kids = [0, 1, 2, 3].map(() => spawn(process.execPath, ['-e', 'setInterval(()=>{},1e6)'], { stdio: 'ignore' }));
  t.after(() => kids.forEach(k => k.kill()));
  const [a, b, c, d] = kids.map(k => k.pid);
  status(a, 'aaa', 'busy');
  log('aaa', [title(`Alpha ${evil}`), you(now - MIN, 'go'), claude(now - MIN, 'm1', { tools: [['t1', 'Bash', { command: 'npm test' }]] })]);
  status(b, 'bbb', 'waiting', { waitingFor: 'permission prompt', entrypoint: 'claude-vscode' });
  log('bbb', [title('Beta'), you(now - MIN, 'go'), claude(now - MIN, 'm2', { tools: [['t2', 'Bash', { command: `echo ${evil}` }]] })]);
  status(c, 'ccc', 'idle');
  log('ccc', [title('Gamma'), you(now - 1000, 'go'), claude(now - 500, 'm3', { text: 'Done.' })]);
  status(d, 'ddd', 'busy', { statusUpdatedAt: now - 30 * MIN });
  log('ddd', [title('Delta'), you(now - 30 * MIN, 'go'), claude(now - 15 * MIN, 'm4', { tools: [['t4', 'Read', { file_path: 'a.js' }]] })]);

  write(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'u1', emailAddress: `me@example.com${evil}` }, cachedUsageUtilization: { accountUuid: 'u1', fetchedAtMs: now, utilization: { limits: [
    { kind: 'session', percent: 12, resets_at: new Date(now - MIN).toISOString() }, { kind: 'weekly_all', percent: 77, resets_at: new Date(now + 60 * MIN).toISOString() },
    { kind: 'weekly_scoped', percent: 95, resets_at: new Date(now + 60 * MIN).toISOString(), scope: { model: { display_name: 'Fable' } } }] } } }));
  const app = createApp({ dataDir: path.join(home, 'data'), folders: [folder] });
  const server = http.createServer(createHandler(app));
  await new Promise(r => server.listen(0, HOST, r));
  let up = true;
  const stop = async () => { if (!up) return; up = false; server.closeAllConnections(); server.close(); await app.close(); };
  t.after(stop);

  const { js, errors, send } = await openPage(t, `http://127.0.0.1:${server.address().port}/`);
  const counts = () => js("[...document.querySelectorAll('.count .num')].map(e => e.textContent).join(' ')");
  const reach = want => until(async () => { const got = await counts(); if (got !== want) throw new Error(got); return true; }, `counts ${want}`);

  await reach('1 1 1 1');
  assert.equal(await js("document.querySelector('.list.needs code.what').textContent"), `echo ${evil}`);
  assert.match(await js("document.querySelector('.list.needs .item').innerText"), /Wants to run[\s\S]*VS Code/);
  assert.equal(await js("document.querySelectorAll('main img').length + (window.hacked || 0)"), 0, 'log text must not run');

  // Usage of the account
  assert.equal(await js("document.querySelector('.account h2').textContent"), `me@example.com${evil}`);
  assert.deepEqual(await js("[...document.querySelectorAll('.limit-head')].map(e => [...e.children].map(x => x.textContent).join(' '))"), ['Session (5hr) –', 'Weekly (7 day) 77%', 'Fable limit 95%']);
  assert.match(await js("document.querySelector('.account header span').textContent"), /^Updated (just now|\d min ago)$/);
  assert.equal(await js("document.querySelectorAll('.limit.high').length * 10 + document.querySelectorAll('.limit.full').length"), 11);

  await js("document.getElementById('alerts').click()");
  await until(() => js('alertsShown.length === 1'), 'the first alert');

  // Working -> Needs you, with an alert
  add('aaa', [result(Date.now(), 't1'), claude(Date.now(), 'm5', { tools: [['t5', 'AskUserQuestion', { questions: [{ question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Blue' }] }] }]] })]);
  status(a, 'aaa', 'waiting', { waitingFor: 'input needed' });
  await reach('2 0 1 1');
  assert.deepEqual(await js('alertsShown.slice(1)'), [`Needs you: Alpha ${evil} / Asks you: Which colour?`]);
  assert.match(await js('document.title'), /^\(2\)/);
  assert.match(await js("(document.querySelector('.toast b') || {}).textContent || ''"), /Alpha/, 'a small card at the top says so too');
  assert.equal(await js("document.querySelector('.count.needs .num').textContent"), '2', 'the rolling digits still read as the number');

  // Needs you -> Working -> Finished -> closed
  add('aaa', [result(Date.now(), 't5')]);
  status(a, 'aaa', 'busy');
  await reach('1 1 1 1');
  add('aaa', [claude(Date.now(), 'm6', { text: 'Painted it red.' })]);
  status(a, 'aaa', 'idle');
  await reach('1 0 1 2');
  fs.rmSync(path.join(folder, 'sessions', `${a}.json`));
  await until(() => js("document.querySelector('.count.finished .sub').textContent === 'Today: 1 still open · 1 closed'"), 'one closed session');

  // Filter and details
  await js("document.querySelector('.count.stuck').click()");
  assert.equal(await js("[...document.querySelectorAll('.board .list')].filter(e => e.offsetParent).length"), 1);
  await js("document.querySelector('.count.stuck').click()");
  await js("[...document.querySelectorAll('.item')].find(e => e.innerText.includes('Alpha')).click()");
  await until(() => js("document.getElementById('s-body').innerText.includes('Painted it red.')"), 'the details');
  await js("document.getElementById('s-close').click()");

  // Dark colours, and back
  await js("document.getElementById('theme').click()");
  assert.equal(await js('document.documentElement.dataset.theme'), 'dark');
  assert.notEqual(await js('getComputedStyle(document.body).backgroundColor'), 'rgb(228, 236, 244)');
  await js("document.getElementById('theme').click()");
  assert.equal(await js('document.documentElement.dataset.theme'), undefined);
  assert.equal(await js('getComputedStyle(document.body).backgroundColor'), 'rgb(228, 236, 244)');

  // Phone: numbers two by two, nothing wider than the screen
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  assert.equal(await js("new Set([...document.querySelectorAll('.count')].map(e => Math.round(e.getBoundingClientRect().left))).size"), 2);
  assert.equal(await js('document.documentElement.scrollWidth'), 390);
  await js("document.getElementById('tab-report').click()");
  await until(() => js("document.querySelectorAll('#table tbody tr').length > 0"), 'the report');
  assert.equal(await js('document.documentElement.scrollWidth'), 390);
  assert.equal(await js("document.querySelectorAll('#plot .bar').length"), 24, 'one bar an hour');
  await js("[...document.querySelectorAll('#table thead th button')].find(b => b.textContent === 'Sessions').click()");
  assert.deepEqual(await js("(th => [th.getAttribute('aria-sort'), th.textContent.trim()])(document.querySelector('#table thead th[aria-sort]'))"), ['descending', 'Sessions']);

  // The server stops: the page says so
  await stop();
  await until(() => js(`!document.getElementById('banner').hidden && document.getElementById('banner').textContent.includes('${WIN ? 'start.bat' : 'start.sh'}')`), 'the warning', 20_000);
  assert.deepEqual(errors, []);
});

test('you answer a question right on its yellow card, or on the phone when you allowed that', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 90_000 }, async t => {
  const home = tempDir(), folder = path.join(home, '.claude'), dataDir = path.join(home, 'data'), now = Date.now();
  const evil = '<img src=x onerror="window.hacked=1">', question = `Should I also ${evil} update the docs?`;
  const TWO = { questions: [{ question: `Which colour? ${evil}`, multiSelect: false, options: [{ label: 'Red', description: evil }, { label: 'Blue' }, { label: 'Another one, and then the very long page with all the numbers gets it too' }] },
    { question: 'Which pages?', multiSelect: true, options: [{ label: 'Home' }, { label: 'Prices' }, { label: 'Help' }] }] };
  const kids = [0, 1].map(() => spawn(process.execPath, ['-e', 'setInterval(()=>{},1e6)'], { stdio: 'ignore' }));
  t.after(() => kids.forEach(k => k.kill()));
  const status = (i, state, more) => write(path.join(folder, 'sessions', `${kids[i].pid}.json`), JSON.stringify({ pid: kids[i].pid, sessionId: ['aaa', 'bbb'][i], cwd: place('nowhere/shop'), entrypoint: 'cli', status: state, statusUpdatedAt: Date.now(), ...more }));
  const log = id => path.join(folder, 'projects', 'p', `${id}.jsonl`), settings = path.join(folder, 'settings.json');
  write(log('aaa'), lines([title('Alpha'), you(now - MIN, 'go'), claude(now - 1000, 'm1', { text: `All tests pass. ${question}` })]));
  write(log('bbb'), lines([title('Beta'), you(now - MIN, 'go'), claude(now - 1000, 'm2', { tools: [['t2', 'AskUserQuestion', TWO]] })]));
  status(0, 'idle');
  status(1, 'waiting', { waitingFor: 'input needed' });
  const SETTINGS = '{\n  "model": "opus",\n  "hooks": {\n    "Stop": [\n      {\n        "hooks": [\n          {\n            "type": "command",\n            "command": "mine.cmd"\n          }\n        ]\n      }\n    ]\n  }\n}\n';
  write(settings, SETTINGS);
  fs.mkdirSync(dataDir);

  const app = createApp({ dataDir, folders: [folder] });
  app.replies = new Replies({ dataDir, sessions: app.open, folders: app.folders, settle: 100 });
  const beat = setInterval(() => app.replies.tick(), 200);
  const servers = [createHandler(app), createHandler(app, { kind: () => 'remote' })].map(h => http.createServer(h));
  await Promise.all(servers.map(s => new Promise(r => s.listen(0, HOST, r))));
  t.after(async () => { clearInterval(beat); for (const s of servers) { s.closeAllConnections(); s.close(); } await app.close(); });
  const [here, phone] = servers.map(s => `http://127.0.0.1:${s.address().port}/`);
  const stop = () => app.replies.hook({ kind: 'stop', session: 'aaa', text: `All tests pass. ${question}` });

  const { js, errors, send } = await openPage(t, here);
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const A = '.list.needs li[data-id=aaa]', B = '.list.needs li[data-id=bbb]';
  const words = sel => js(`(document.querySelector(${JSON.stringify(sel)}) || {}).innerText || ''`);
  const shows = (sel, re) => until(async () => { await js('refresh()'); const w = await words(sel); if (!re.test(w)) throw new Error(w.slice(0, 200)); return true; }, `${sel} with ${re}`, 8000);
  const has = (sel, n) => until(async () => { await js('refresh()'); return await js(`document.querySelectorAll(${JSON.stringify(sel)}).length`) === n; }, `${n} x ${sel}`, 8000);
  const click = (sel, text) => js(`(b => b.click())([...document.querySelectorAll(${JSON.stringify(sel)})].find(b => b.textContent.trim().startsWith(${JSON.stringify(text)})))`);
  const type = async (sel, text) => { await js(`document.querySelector(${JSON.stringify(sel)}).focus()`); await send('Input.insertText', { text }); };
  const enter = async (more = {}) => { for (const kind of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type: kind, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(kind === 'keyDown' ? { text: '\r' } : {}), ...more }); };

  // Without the hooks the card says how to set it up. They go into the settings only after a click, next to what was there.
  await shows(A, /Asks you[\s\S]*update the docs\?[\s\S]*You can answer here too\. Set it up/);
  assert.equal(await js("document.querySelectorAll('form').length"), 0);
  assert.equal(fs.readFileSync(settings, 'utf8'), SETTINGS);
  await click(`${A} button`, 'Set it up');
  await shows('#replyset .r-folder', /Not set up yet/);
  await click('#replyset button', 'Add');
  await shows('#replyset .r-folder', /Ready/);
  const after = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.deepEqual([after.model, after.hooks.Stop[0].hooks[0].command, /claude-watch-hook/.test(JSON.stringify(after.hooks.Stop[1]))], ['opus', 'mine.cmd', true]);
  await js("document.getElementById('r-close').click()");
  await shows(A, /Answer this one in the terminal\./);

  // Your own words: they stay while the page changes around them, and Enter sends them.
  const first = stop();
  await has(`${A} form`, 1);
  assert.equal(await js(`document.querySelector('${A} .send').disabled`), true);
  assert.deepEqual(await js(`[...document.querySelectorAll('${A} .pick')].map(e => e.innerText.trim())`), ['Yes', 'No']);
  await type(`${A} textarea`, 'Yes, and');
  await enter({ modifiers: 8 });                                                   // with Shift it is only a new line
  await type(`${A} textarea`, 'keep it short');
  fs.appendFileSync(log('aaa'), lines([title('Alpha with a new name')]));
  await shows(A, /new name/);
  assert.deepEqual(await js("(e => [e.tagName, e.value, e.selectionStart, e.isConnected])(document.activeElement)"), ['TEXTAREA', 'Yes, and\nkeep it short', 22, true]);
  await enter();
  assert.match((await first).say, /own Claude Watch dashboard[\s\S]*\n\nYes, and\nkeep it short$/);
  await shows(A, /You replied: Yes, and keep it short/);
  assert.equal(await js(`document.querySelectorAll('${A} form').length`), 0);
  status(0, 'busy');
  await shows('.list.working .item', /Alpha[\s\S]*You replied: Yes, and keep it short/);

  // Two questions at once: begin on the card, go on in the window. Send waits for both.
  const second = app.replies.hook({ kind: 'ask', session: 'bbb', tool: 'AskUserQuestion', input: TWO });
  await has(`${B} form`, 1);
  assert.deepEqual(await js(`[...document.querySelectorAll('${B} form input')].map(e => e.type)`), ['radio', 'radio', 'radio', 'checkbox', 'checkbox', 'checkbox']);
  await click(`${B} .pick`, 'Red');
  await click(`${B} .pick`, 'Blue');
  assert.equal(await js(`document.querySelectorAll('${B} input:checked').length`), 1, 'only one of the round ones');
  await type(`${B} textarea`, 'dark');
  await enter();
  assert.match(await words(`${B} form .bad`), /Every question needs an answer/);
  await js(`document.querySelector('${B} .title').click()`);
  await shows('#session form', /Which pages\?/);
  assert.deepEqual(await js("[document.querySelectorAll('#session input:checked').length, document.querySelector('#session textarea').value]"), [1, 'dark']);
  await click('#session .pick', 'Home');
  await click('#session .pick', 'Prices');
  await click('#session .pick', 'Help');
  await click('#session .pick', 'Prices');                                         // and taken back
  await click('#session .send', 'Send');
  assert.deepEqual(await second, { answers: ['Blue. dark', 'Home, Help'] });
  await until(() => js("!document.getElementById('session').open"), 'the window closes');
  await shows(B, /You replied: Blue\. dark · Home, Help/);
  assert.equal(await js("document.querySelectorAll('main img, dialog img').length + (window.hacked || 0)"), 0, 'log text must not run');

  // The phone page can only look, until you allow more on the computer. Beta still shows its long choices there.
  fs.appendFileSync(log('aaa'), lines([claude(Date.now(), 'm3', { text: `Done. ${question}` })]));
  status(0, 'idle');
  const third = stop();
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await has(`${A} form`, 1);
  assert.equal(await js('document.documentElement.scrollWidth'), 390);
  await send('Page.navigate', { url: phone });
  await until(() => js(`!!document.querySelector('${A}')`), 'the phone page');
  assert.deepEqual(await js("[document.querySelectorAll('form').length, document.querySelector('#foot .link').hidden, document.querySelectorAll('.hint').length]"), [0, true, 0]);
  assert.match(await words(B), /very long page/);
  assert.equal(await js('document.documentElement.scrollWidth'), 390, 'a long choice does not make the page wider');
  await send('Page.navigate', { url: here });
  await until(() => js("!!document.querySelector('#foot .link') && !document.querySelector('#foot .link').hidden"), 'the link to the settings');
  await js("document.querySelector('#foot .link').click()");
  await shows('#replyset', /Only on this computer[\s\S]*Also on my phone/);
  await click('#replyset .pick', 'Also on my phone');
  await until(() => app.replies.phone, 'the phone may reply');
  await click('#replyset button', 'Remove');                                       // and the settings file is what it was
  await until(() => fs.readFileSync(settings, 'utf8') === SETTINGS, 'the settings file as before');
  await send('Page.navigate', { url: phone });
  await until(() => js(`document.querySelectorAll('${A} form').length === 1`), 'the form on the phone');
  assert.equal(await js('document.documentElement.scrollWidth'), 390);
  await click(`${A} .pick`, 'Yes');
  await type(`${A} textarea`, 'From my phone');
  await click(`${A} .send`, 'Send');
  assert.match((await third).say, /\n\nYes\. From my phone$/);

  // A reply that comes too late says so. (The page is held still here, or it would take the form away by itself.)
  stop();
  await has(`${A} form`, 1);
  await js("(real => { window.fetch = (u, o) => (/api.state/.test(u) ? new Promise(() => {}) : real(u, o)); })(window.fetch)");
  app.replies.waiting.get('aaa').finish({});
  await type(`${A} textarea`, 'Too late');
  await click(`${A} .send`, 'Send');
  await until(() => js(`/not waiting for this any more/.test(document.querySelector('${A} form .bad').innerText)`), 'the message');
  assert.deepEqual(await js(`[document.querySelector('${A} textarea').value, document.querySelector('${A} .send').disabled]`), ['Too late', false], 'your words are still there');
  assert.deepEqual(errors, []);
});
