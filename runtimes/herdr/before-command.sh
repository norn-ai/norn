#!/bin/sh
# The hook that an agent runs before each shell command and after it compacted its conversation (see command-hook.ts, which installs this
# file on the machine and puts it in the arguments of the agent). It runs as `sh before-command.sh <kind>`, with the event as JSON on stdin:
# it sends the event to the client of this machine, and prints what the client answers, which refuses the command with a reason. The client
# answers nothing for nearly every command (see command-watch.ts).
#
# A hook may never keep an agent from working. So it says nothing about any failure, always exits with 0, and gives up after 5
# seconds. It is a shell script around curl because it runs before every command: Node.js takes longer to start than all of this takes.

kind=$1
said=
socket=${BRIDGE_CLIENT_SOCKET:-$HOME/.local/state/herdr-bridge/client.sock}
if [ -n "$HERDR_PANE_ID" ] && [ -S "$socket" ] && command -v curl >/dev/null 2>&1; then
  # -q leaves out the curl configuration of the user, and the proxies of the environment do not count for a local socket.
  said=$(curl -q -s -f --noproxy '*' --max-time 5 --unix-socket "$socket" -H 'Expect:' -H 'Content-Type: application/json' \
    -H "x-norn-field: HERDR_PANE_ID=$HERDR_PANE_ID" ${HERDR_SESSION:+-H "x-norn-field: HERDR_SESSION=$HERDR_SESSION"} \
    --data-binary @- "http://localhost/hooks/$kind" 2>/dev/null)
else
  # An agent that still writes the event must not meet a closed pipe.
  cat >/dev/null 2>&1
fi
# Antigravity takes an answer of nothing for a broken hook and logs it; an empty object leaves the command to its own settings.
if [ -z "$said" ] && [ "$kind" = agy ]; then said='{}'; fi
[ -z "$said" ] || printf '%s\n' "$said"
exit 0
