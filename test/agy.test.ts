import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
