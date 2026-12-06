import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("every CLI-side Scheduler is passive, so a CLI command never marks the gateway's running jobs interrupted or reruns them", () => {
  const src = readFileSync(new URL("../src/cli-main.ts", import.meta.url), "utf8");
  const made = src.match(/new Scheduler\([^;]*\);/g) ?? [];
  assert.ok(made.length >= 3, "found the CLI schedulers");
  for (const m of made) assert.match(m, /\{ passive: true \}\);$/, m);
});
