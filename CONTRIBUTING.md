# Contributing

Keep Carl private, free and neutral (see Principles in the README): no telemetry, no paid tier, no side taken. Keep it small: a change should earn its lines. No built-in model, provider or fallback choice, and no names of the people, clients or projects it serves (the end-to-end test enforces this); those belong in each operator's own `carl.json`.

Carl is written in [Clack](https://github.com/michael-berardi/clack) 0.10.10. The web app in `portal/` is plain static files, embedded into the binary by `scripts/sync-portal-assets.py`.

```sh
python3 scripts/sync-portal-assets.py
cd clack
clack verify --strict .
clack build --release --strict -o build/carl .
clack test .
bash tests/test_carl_clack.sh
```

Errors must name their cause, and behaviour changes update the README or the matching guide in `docs/` in the same commit.
