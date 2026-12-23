import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (name: string) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), "utf8"));

// A changed URL with the version and checksum of the release before it installs only where npm still has the old archive
// cached. Everywhere else `npm ci`, and with it `carl update`, fails.
test("lockfile: the Gauss entry is one release, the one package.json names", () => {
  const url: string = read("package.json").dependencies["gauss-harness"];
  const version = /\/v(\d+\.\d+\.\d+)\/gauss-v\1\.tar\.gz$/.exec(url)?.[1];
  assert.ok(version, url);
  const lock = read("package-lock.json").packages;
  const entry = lock["node_modules/gauss-harness"];
  assert.equal(lock[""].dependencies["gauss-harness"], url);
  assert.equal(entry.resolved, url);
  assert.equal(entry.version, version);
  assert.match(entry.integrity, /^sha512-/);
});
