import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

test("build-dist emits standalone JS + portal assets and bin/carl runs releases without --experimental-strip-types", { skip: process.platform === "win32" }, (t) => {
  const stage = mkdtempSync(join(tmpdir(), "carl-dist-test-"));
  t.after(() => rmSync(stage, { recursive: true, force: true }));

  const outDir = join(stage, "dist");
  const build = spawnSync(process.execPath, [join(ROOT, "scripts", "build-dist.mjs"), "--out", outDir], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 300_000,
  });
  assert.equal(build.status, 0, build.stdout + build.stderr);
  assert.ok(existsSync(join(outDir, "main.js")), "dist/main.js should be emitted");
  assert.ok(existsSync(join(outDir, "portal", "static", "index.html")), "portal static assets should be copied into dist");

  // Stage a release-shaped directory (COMMIT + bin/carl + package.json + node_modules + dist, no .git).
  cpSync(join(ROOT, "bin"), join(stage, "bin"), { recursive: true });
  cpSync(join(ROOT, "package.json"), join(stage, "package.json"));
  symlinkSync(join(ROOT, "node_modules"), join(stage, "node_modules"));
  writeFileSync(join(stage, "COMMIT"), "abcdef1234567890abcdef1234567890abcdef12\n");

  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const ver = spawnSync(join(stage, "bin", "carl"), ["--version"], {
    env: { PATH: process.env.PATH, HOME: stage, CARL_HOME: join(stage, "home") },
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(ver.status, 0, ver.stdout + ver.stderr);
  assert.equal(ver.stdout.trim(), `${pkg.version} (abcdef1234567890abcdef1234567890abcdef12)`);

  // Verify bin/carl does NOT pass --experimental-strip-types when launching a built release.
  const probeStage = join(stage, "probe");
  mkdirSync(join(probeStage, "dist"), { recursive: true });
  cpSync(join(ROOT, "bin"), join(probeStage, "bin"), { recursive: true });
  writeFileSync(join(probeStage, "COMMIT"), "0000000000000000000000000000000000000000\n");
  writeFileSync(join(probeStage, "dist", "main.js"), "console.log(JSON.stringify(process.execArgv));\n");
  const probe = spawnSync(join(probeStage, "bin", "carl"), [], {
    env: { PATH: process.env.PATH, HOME: stage },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(probe.status, 0, probe.stdout + probe.stderr);
  const execArgv = JSON.parse(probe.stdout.trim()) as string[];
  assert.ok(
    !execArgv.some((a) => a.includes("strip-types")),
    `release launcher should not enable strip-types, got ${JSON.stringify(execArgv)}`,
  );
});
