# Carl — Agent & Maintainer Rules

## Runtime Engine Dependency: Gauss (`gauss-harness`)

- Carl is powered by **Gauss** (`gauss-harness`, `../gauss`).
- **Keep Gauss current**: Whenever Gauss cuts a new release (`vX.Y.Z`), update Carl's `package.json` and `package-lock.json` to that exact Gauss version, run `npm run verify`, and ship Carl simultaneously so Carl never runs on an outdated Gauss release.
- **No Pi SDK in Carl**: Never reintroduce `@earendil-works/*` (`pi-coding-agent`, `pi-ai`, `pi-agent-core`, `pi-mcp`, `pi-codemode`) or `typebox` into Carl's `package.json`, `src/`, `bin/`, or `vendor/`.
- Keep Carl strictly **private, free, and neutral** (`test/neutrality.test.ts` and `test/update.test.ts` enforce zero built-in model choices, zero personal/client/internal names, and zero telemetry).
- **Two programs, one release**: `clack/` is the native binary, `src/` the Node.js gateway. Every release carries both; gateways update from its `carl.tar.gz` (`scripts/build-gateway.sh`, part of `scripts/build-release.sh`). Never publish without it.
- Run `npm run verify` (`tsc --noEmit && npm test`) before committing or cutting a release.
