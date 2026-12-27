#!/bin/sh
# Stand-in Gauss runner for tests: echoes what it was asked, never calls a network.
# A prompt "agent-runs: <command>" makes it act like an agent that wants to run that command: it asks the gate first and runs
# the command only on exit 0, as Gauss does.
provider=""; model=""; prompt=""; gate=""
while [ $# -gt 0 ]; do
  case "$1" in
    --help) echo "  --tool-gate <program>       Ask this program before every Bash command"; exit 0 ;;
    --provider) provider="$2"; shift 2 ;;
    --model) model="$2"; shift 2 ;;
    --tool-gate) gate="$2"; shift 2 ;;
    -p) prompt="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ "$prompt" = "fail-please" ]; then echo "mock runner failure" >&2; exit 7; fi
if [ "$prompt" = "agent-secrets" ]; then printf 'api=[%s] bot=[%s] secret=[%s]\n' "$CARL_API_TOKEN" "$CARL_TELEGRAM_BOT_TOKEN" "$CARL_APPROVAL_SECRET"; exit 0; fi
if [ "$prompt" = "agent-env" ]; then env | sed -nE 's/^(MY_KEY|MY_BOT|CARL_GATE[A-Z_]*)=.*/\1/p' | tr '\n' ' '; env | grep -c agent-runs; exit 0; fi
if [ "$prompt" = "agent-works" ]; then sh -c 'sleep 47.25 & wait'; echo "FINISHED"; exit 0; fi
case "$prompt" in
  *"agent-runs: "*)
    command="${prompt#*agent-runs: }"
    if [ -z "$gate" ]; then echo "NO GATE"; /bin/sh -c "$command"; exit 0; fi
    if why="$("$gate" tool-gate bash "$command" "$PWD" 2>&1)"; then
      printf 'RAN [%s]\n' "$(/bin/sh -c "$command" 2>&1 </dev/null)"
    else
      printf 'REFUSED [%s]\n' "$why"
    fi
    exit 0 ;;
esac
printf 'MOCK_REPLY provider=[%s] model=[%s] prompt=[%s]\n' "$provider" "$model" "$prompt"
