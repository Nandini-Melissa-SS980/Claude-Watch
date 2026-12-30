'use strict';
// Claude Code starts this small program when a session ends its turn ("stop") or asks you something ("ask"). See hooks-setup.js.
// It tells Claude Watch on this computer, waits until you reply on the dashboard, and gives your reply to that session.
// It never allows or refuses a command. If Claude Watch is not running, it ends at once and changes nothing.

const http = require('node:http');
const { myPort } = require('./same-user.js');

const kind = process.argv[2];
const port = Number(process.env.CLAUDE_WATCH_PORT) || 4317;
const DOWN = 10 * 60_000;                        // Claude Watch may be restarted meanwhile: keep trying for this long
const bye = () => process.exit(0);

/** Long texts, such as a whole file that Claude wants to write, are cut: only the start is shown anyway. */
const short = v => (typeof v === 'string' ? v.slice(0, 4000)
  : Array.isArray(v) ? v.slice(0, 20).map(short)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).slice(0, 30).map(([k, x]) => [k, short(x)])) : v);

function main(input) {
  const session = input.session_id, at = Date.now();
  const body = JSON.stringify(kind === 'stop' ? { kind, session, text: String(input.last_assistant_message || '').slice(-20_000) }
    : { kind, session, at, tool: input.tool_name, input: short(input.tool_input || {}) });
  let heard = false, down = 0;

  const end = text => {
    let r;
    try { r = JSON.parse(text); } catch { return bye(); }
    if (kind === 'stop' && r && r.say) return process.stderr.write(r.say, () => process.exit(2));        // 2 wakes the session, with this text
    const questions = input.tool_name === 'AskUserQuestion' && (input.tool_input || {}).questions;       // only a question gets an answer, never a command
    if (kind === 'ask' && r && Array.isArray(r.answers) && Array.isArray(questions)) {
      const answers = Object.fromEntries(questions.map((q, i) => [q.question, r.answers[i]]).filter(([, a]) => a));
      const decision = { behavior: 'allow', updatedInput: { ...input.tool_input, answers } };
      return process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }), bye);
    }
    bye();
  };
  const again = () => {
    if (!heard) return bye();                    // it is not running
    down = down || Date.now();
    if (Date.now() - down > DOWN) return bye();
    setTimeout(ask, 3000);
  };
  function ask() {
    if (!myPort(port)) return again();           // nobody waits there, or a program of another user of this computer: tell it nothing
    let over = false;
    const once = f => (...a) => { if (!over) { over = true; f(...a); } };
    const lost = once(again), done = once(end);
    const req = http.request({ host: '127.0.0.1', port, path: '/api/hook', method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'X-Claude-Watch': 'hook' } }, res => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', d => { s += d; });
      res.on('end', () => (res.complete ? done(s) : lost()));
      res.on('error', lost);
      res.on('close', lost);
    });
    req.on('socket', sock => sock.once('connect', () => { heard = true; down = 0; }));
    req.on('error', lost);
    req.end(body);
  }
  ask();
}

// Sessions that a script started have nobody to ask.
if (/^sdk/.test(process.env.CLAUDE_CODE_ENTRYPOINT || '') || (kind !== 'stop' && kind !== 'ask')) bye();
else {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', d => { raw += d; });
  process.stdin.on('end', () => { let input; try { input = JSON.parse(raw); } catch { return bye(); } main(input); });
}
