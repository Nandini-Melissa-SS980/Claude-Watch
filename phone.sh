#!/bin/sh
# Lets your phone open Claude Watch through Tailscale, or stops that. Open a terminal in this folder and type: sh phone.sh

if ! command -v tailscale >/dev/null 2>&1; then
  printf '\n  Tailscale is not installed on this computer. Get it from https://tailscale.com/download\n\n'
  exit 1
fi

printf '\n  Claude Watch on your phone\n\n  1 = turn it on\n  2 = turn it off\n  3 = change nothing\n\n  Type 1, 2 or 3 and press Enter: '
read -r choice
case $choice in
  1)
    if tailscale serve --bg 4317; then
      printf '\n  It is on. On your phone:\n'
      printf '    1. Install the Tailscale app and sign in with the same account as on this computer.\n'
      printf '    2. Open the https address shown above.\n'
      printf '  Only you can open it. Claude Watch must be running on this computer.\n\n'
      exit 0
    fi ;;
  2)
    if tailscale serve --https=443 off; then
      printf '\n  It is off. Your phone cannot open Claude Watch any more.\n\n'
      exit 0
    fi ;;
  *) exit 0 ;;
esac
printf '\n  Tailscale could not do that. Its message is above.\n\n'
exit 1
