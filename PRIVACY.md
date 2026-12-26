# Privacy

Carl sends no telemetry, analytics, crash reports or usage data. There is no account with us and no install ID.

## What goes over the network

- Messages and prompts go to the model provider you configure (through Gauss, which keeps its own settings) and to the chat platforms you connect. Commands the agent runs can make their own requests.
- Carl asks GitHub for a newer release only when you run `carl update` or press **Check now**: one anonymous request with `User-Agent: carl-update-check`, and for an update two downloads. GitHub sees the request's IP address. `CARL_NO_UPDATE_CHECK=1` turns it off.

## Local files

- `CARL_HOME` (`~/.carl` by default) holds `carl.json`, `.env` secrets, the psyche, conversation transcripts, drafts, logs, schedules and approval state.
- Gauss keeps its own record of each session.
- The web app keeps its API key in the browser's local storage.

## Removing everything

Stop Carl, delete `CARL_HOME`, `~/.carl/app` and `~/.local/bin/carl`, and clear the web app's site data in your browser. Accounts and credentials you made elsewhere are not removed.
