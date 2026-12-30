'use strict';
/*
 * same-user.js: several people can work on one Linux computer, and 127.0.0.1 is the same place for all of them.
 *
 * Linux tells in /proc/net/tcp which user owns each connection. So only your own programs may open the dashboard, and those
 * of root, because Tailscale runs as root. Your reply hook looks here too, before it tells a question to whatever waits at the port.
 * Windows does not tell this so easily, and in WSL a connection can come from Windows: there is no check on those.
 */
const fs = require('node:fs');
const os = require('node:os');

const CHECK = process.platform === 'linux' && !/microsoft/i.test(os.release());

/** An address the way Linux writes it in that table: 127.0.0.1 and 4317 become 0100007F:10DD. */
function written(ip, port) {
  const hex = (n, width) => Number(n).toString(16).toUpperCase().padStart(width, '0'), parts = String(ip).split('.').map(n => hex(n, 2));
  return `${(os.endianness() === 'LE' ? parts.reverse() : parts).join('')}:${hex(port, 4)}`;
}

/** The number of the user that owns this line of the table, or '' if there is no such line. State 01 is open, 0A waits for connections. */
function userOf(table, from, to, state) {
  const line = table.split('\n').map(l => l.trim().split(/\s+/)).find(c => c[1] === from && c[2] === to && c[3] === state);
  return line ? line[7] : '';
}

function yours(from, to, state) {
  let table = '';
  try { table = fs.readFileSync('/proc/net/tcp', 'latin1'); } catch { return true; }         // this Linux does not tell
  return ['0', String(process.getuid())].includes(userOf(table, from, to, state));
}

/** Did you, or root, open this connection to us? */
function sameUser(socket) {
  if (!CHECK) return true;
  if (socket.sameUser === undefined) socket.sameUser = yours(written(socket.remoteAddress, socket.remotePort), written(socket.localAddress, socket.localPort), '01');
  return socket.sameUser;
}

/** Does the program that waits at this port of 127.0.0.1 belong to you, or to root? */
const myPort = port => !CHECK || yours(written('127.0.0.1', port), '00000000:0000', '0A');

module.exports = { sameUser, myPort, userOf, written };
