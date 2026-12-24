import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agyProviderConfig,
  clearAgyModelCache,
  closeAgySessions,
  listAgyModelsSync,
  parseAgyModelsOutput,
  resolveAgy,
} from "../src/providers/agy.ts";

test("parseAgyModelsOutput parses JSON arrays, objects, and plain lines", () => {
  const fromJson = parseAgyModelsOutput(JSON.stringify([
    { id: "synthetic-agy-high", displayName: "Synthetic High", contextWindow: 500000, maxTokens: 32000 },
  ]));
  assert.equal(fromJson.length, 1);
  assert.equal(fromJson[0].id, "synthetic-agy-high");
  assert.equal(fromJson[0].contextWindow, 500000);

  const fromText = parseAgyModelsOutput("# Available models\nsynthetic-a\nsynthetic-b  desc\n");
  assert.deepEqual(fromText.map((m) => m.id), ["synthetic-a", "synthetic-b"]);
});

test("listAgyModelsSync discovers models from fake agy binary and caches results", async () => {
  const dir = mkdtempSync(join(tmpdir(), "carl-agy-"));
  try {
    clearAgyModelCache();
    const bin = join(dir, "fake-agy");
    writeFileSync(bin, `#!/usr/bin/env node\nconsole.log(JSON.stringify([{ id: "synthetic-agy-1", contextWindow: 256000, maxTokens: 16000 }]));\n`, { mode: 0o755 });
    assert.equal(resolveAgy(bin), bin);

    const models = listAgyModelsSync({ command: bin, stateDir: dir });
    assert.equal(models.length, 1);
    assert.equal(models[0].id, "synthetic-agy-1");

    const cfg = agyProviderConfig({ command: bin, stateDir: dir, configuredModelIds: ["agy/synthetic-extra"] });
    assert.ok(cfg.models.some((m) => m.id === "synthetic-agy-1"));
    assert.ok(cfg.models.some((m) => m.id === "synthetic-extra"));
    const provider = cfg.createGaussProvider();
    assert.equal(provider.name, "agy");
    await closeAgySessions();
  } finally {
    clearAgyModelCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agyProviderConfig returns immediately with configured models or stale disk cache without blocking on slow agy models", async () => {
  const dir = mkdtempSync(join(tmpdir(), "carl-agy-async-"));
  try {
    clearAgyModelCache();
    const bin = join(dir, "slow-agy");
    writeFileSync(
      bin,
      `#!/usr/bin/env node\nsetTimeout(() => { console.log(JSON.stringify([{ id: "synthetic-slow-1", contextWindow: 128000, maxTokens: 8000 }])); }, 600);\n`,
      { mode: 0o755 },
    );
    // Seed an expired disk cache to exercise stale-while-revalidate too.
    writeFileSync(
      join(dir, "agy-models-cache.json"),
      JSON.stringify({
        models: [{ id: "synthetic-stale-1", name: "Synthetic Stale", contextWindow: 64000, maxTokens: 4000 }],
        expiresAt: Date.now() - 60_000,
      }),
    );

    const t0 = performance.now();
    const cfg = agyProviderConfig({
      command: bin,
      stateDir: dir,
      configuredModelIds: ["agy/synthetic-configured"],
    });
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 300, `expected non-blocking startup, took ${elapsedMs.toFixed(1)}ms`);
    assert.ok(cfg.models.some((m) => m.id === "synthetic-stale-1"));
    assert.ok(cfg.models.some((m) => m.id === "synthetic-configured"));

    // Wait for background refresh to populate the cache.
    const deadline = Date.now() + 30_000;
    let refreshed = false;
    while (Date.now() < deadline) {
      try {
        const disk = JSON.parse(readFileSync(join(dir, "agy-models-cache.json"), "utf8"));
        if (Array.isArray(disk.models) && disk.models.some((m: any) => m.id === "synthetic-slow-1")) {
          refreshed = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(refreshed, "background agy refresh should update the cache");
  } finally {
    clearAgyModelCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
