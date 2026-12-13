#!/usr/bin/env node
// Compiles src/**/*.ts into plain Node ESM JavaScript (dist/**/*.js) so installed
// releases run without --experimental-strip-types (avoiding the ~35 MB SWC/amaro
// WASM footprint and cutting startup time in half).
import { cpSync, existsSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
let outDir = join(root, "dist");
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) {
    outDir = resolve(args[++i]);
  }
}

const tsc = join(root, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");
if (!existsSync(tsc)) {
  console.error(`build-dist: TypeScript compiler not found at ${tsc}; run npm ci first`);
  process.exit(1);
}

rmSync(outDir, { recursive: true, force: true });
const r = spawnSync(tsc, ["-p", join(root, "tsconfig.build.json"), "--outDir", outDir], {
  cwd: root,
  stdio: "inherit",
});
if (r.status !== 0) process.exit(r.status ?? 1);

const staticSrc = join(root, "src", "portal", "static");
if (existsSync(staticSrc)) {
  cpSync(staticSrc, join(outDir, "portal", "static"), { recursive: true });
}
if (!existsSync(join(outDir, "main.js"))) {
  console.error(`build-dist: expected ${join(outDir, "main.js")} to be emitted`);
  process.exit(1);
}
