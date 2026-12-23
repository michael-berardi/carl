// The download installer: scripts/install.sh against a fake release (no network): checksum, layout, relink, previous release kept.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const INSTALL = new URL("../scripts/install.sh", import.meta.url).pathname;
const PLATFORM = `${process.platform === "darwin" ? "macos" : "linux"}-${process.arch === "arm64" ? "arm64" : "x86_64"}`;

function fakeRelease(dir: string, version: string, tamper = false): string {
  const src = join(dir, `src-${version}`);
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "carl"), `#!/bin/sh\necho carl ${version}\n`);
  chmodSync(join(src, "carl"), 0o755);
  const base = join(dir, `base-${version}`);
  const ASSET = `carl-${version}-${PLATFORM}.tar.gz`;
  mkdirSync(base);
  assert.equal(spawnSync("tar", ["-czf", join(base, ASSET), "-C", src, "carl"]).status, 0);
  const sum = createHash("sha256").update(readFileSync(join(base, ASSET))).digest("hex");
  writeFileSync(join(base, "SHA256SUMS"), `${tamper ? "0".repeat(64) : sum}  ${ASSET}\n`);
  return base;
}

function run(base: string, home: string, bin: string) {
  const url = `file://${base}`;
  // curl reads file:// URLs; the installer only ever builds https URLs when no base is given.
  return spawnSync(process.env.CARL_TEST_SH ?? "sh", [INSTALL], { encoding: "utf8", env: { PATH: process.env.PATH!, HOME: home, TMPDIR: tmpdir(), CARL_HOME: join(home, ".carl"), CARL_BIN_DIR: bin, CARL_RELEASE_BASE: url } });
}

test("installs a release, and a second release keeps the first one", () => {
  const dir = mkdtempSync(join(tmpdir(), "carl-inst-"));
  try {
    const home = join(dir, "home"); const bin = join(dir, "bin"); mkdirSync(home);
    const a = run(fakeRelease(dir, "1.0.0"), home, bin);
    assert.equal(a.status, 0, a.stderr + a.stdout);
    const app = join(home, ".carl", "app");
    assert.equal(readlinkSync(join(app, "current")), join(app, "release-1.0.0"));
    assert.equal(readlinkSync(join(bin, "carl")), join(app, "current", "carl"));
    assert.equal(spawnSync(join(bin, "carl"), ["--version"], { encoding: "utf8" }).stdout.trim(), "carl 1.0.0");

    const b = run(fakeRelease(dir, "1.1.0"), home, bin);
    assert.equal(b.status, 0, b.stderr + b.stdout);
    assert.equal(readlinkSync(join(app, "current")), join(app, "release-1.1.0"));
    assert.equal(spawnSync(join(bin, "carl"), ["--version"], { encoding: "utf8" }).stdout.trim(), "carl 1.1.0");
    assert.equal(spawnSync(join(app, "release-1.0.0", "carl"), ["--version"], { encoding: "utf8" }).stdout.trim(), "carl 1.0.0");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("reinstalling the same version works and leaves no stage folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "carl-inst-"));
  try {
    const home = join(dir, "home"); const bin = join(dir, "bin"); mkdirSync(home);
    const base = fakeRelease(dir, "1.1.0");
    for (let i = 0; i < 2; i++) { const r = run(base, home, bin); assert.equal(r.status, 0, r.stderr + r.stdout); }
    assert.deepEqual(readdirSync(join(home, ".carl", "app")).sort(), ["current", "release-1.1.0"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a checksum mismatch installs nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "carl-inst-"));
  try {
    const home = join(dir, "home"); mkdirSync(home);
    const r = run(fakeRelease(dir, "1.0.0", true), home, join(dir, "bin"));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /checksum mismatch/);
    assert.ok(!existsSync(join(home, ".carl", "app", "current")));
    assert.ok(!existsSync(join(dir, "bin", "carl")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a Node.js gateway keeps its link: only the command moves to the native release", () => {
  const dir = mkdtempSync(join(tmpdir(), "carl-inst-"));
  try {
    const home = join(dir, "home"); const bin = join(dir, "bin"); const app = join(home, ".carl", "app");
    const gateway = join(app, "release-0.30.18-d0a716d1a393");
    mkdirSync(join(gateway, "dist"), { recursive: true }); mkdirSync(join(gateway, "bin")); mkdirSync(bin);
    writeFileSync(join(gateway, "dist", "main.js"), "");
    writeFileSync(join(gateway, "bin", "carl"), "#!/bin/sh\necho gateway\n"); chmodSync(join(gateway, "bin", "carl"), 0o755);
    symlinkSync("release-0.30.18-d0a716d1a393", join(app, "current"));
    writeFileSync(join(bin, "carl"), `#!/bin/sh\nexec "${app}/current/bin/carl" "$@"\n`); chmodSync(join(bin, "carl"), 0o755);
    for (const v of ["1.0.0", "1.1.0"]) {
      const r = run(fakeRelease(dir, v), home, bin);
      assert.equal(r.status, 0, r.stderr + r.stdout);
      assert.match(r.stdout, /The gateway in .*\/current stays as it is/);
      assert.equal(readlinkSync(join(app, "current")), "release-0.30.18-d0a716d1a393");
      assert.equal(spawnSync(join(app, "current", "bin", "carl"), { encoding: "utf8" }).stdout, "gateway\n");
      assert.equal(readlinkSync(join(bin, "carl")), join(app, `release-${v}`, "carl"));
      assert.equal(spawnSync(join(bin, "carl"), ["--version"], { encoding: "utf8" }).stdout.trim(), `carl ${v}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
