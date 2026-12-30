#!/bin/sh
# Starts Claude Watch on Linux. Open a terminal in this folder and type: sh start.sh
# To stop it, close that window or press Ctrl+C.

end() {                                          # says why, and waits, so that a window of its own does not close at once
  printf '\n  %s\n  %s\n\n  Press Enter to close. ' "$1" "$2"
  read -r _
  exit 1
}

cd "$(dirname "$(readlink -f "$0")")" || exit 1
[ -f server.js ] || end 'Please unpack the whole zip first.' 'Then start this file from the new folder.'
command -v node >/dev/null 2>&1 || end 'Claude Watch needs Node.js 22.13 or later.' 'Get it from https://nodejs.org and start this file again.'
node -e "require('node:sqlite')" >/dev/null 2>&1 || end "Your Node.js is too old ($(node -v)). Claude Watch needs version 22.13 or later." 'Get it from https://nodejs.org and start this file again.'
if [ -t 1 ]; then printf '\033]0;Claude Watch - close this window to stop\007'; fi
node --disable-warning=ExperimentalWarning server.js --open || end 'Claude Watch has stopped.' 'The reason is above.'
