#!/bin/sh
# Stand-in Gauss runner for tests: echoes what it was asked, never calls a network.
provider=""; model=""; prompt=""
while [ $# -gt 0 ]; do
  case "$1" in
    --provider) provider="$2"; shift 2 ;;
    --model) model="$2"; shift 2 ;;
    -p) prompt="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ "$prompt" = "fail-please" ]; then echo "mock runner failure" >&2; exit 7; fi
printf 'MOCK_REPLY provider=[%s] model=[%s] prompt=[%s]\n' "$provider" "$model" "$prompt"
