import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDE_MODELS,
  ClaudeCodeError,
  claudeCodeProviderConfig,
  isAccountRefusal,
  resolveClaude,
  sweepCallFolders,
} from "../src/providers/claude-code.ts";

test("isAccountRefusal classifies 401/402/429 and 403 OAuth/quota refusals without false positives", () => {
  assert.equal(isAccountRefusal(new ClaudeCodeError("unauthorized", 401)), true);
  assert.equal(isAccountRefusal(new ClaudeCodeError("payment required", 402)), true);
  assert.equal(isAccountRefusal(new ClaudeCodeError("rate limit", 429)), true);
  assert.equal(isAccountRefusal(new ClaudeCodeError("OAuth authentication is currently not allowed for this organization.", 403)), true);
  assert.equal(isAccountRefusal(new ClaudeCodeError("You've hit your session limit", 403)), true);
  assert.equal(isAccountRefusal(new ClaudeCodeError("bad request", 400)), false);
  assert.equal(isAccountRefusal(new ClaudeCodeError("internal server error", 500)), false);
});

test("claudeCodeProviderConfig registers Claude models and constructs a Gauss provider", () => {
  const cfg = claudeCodeProviderConfig({ command: "/usr/bin/true" });
  assert.equal(cfg.api, "claude-code-cli");
  assert.ok(cfg.models.length >= CLAUDE_MODELS.length);
  const provider = cfg.createGaussProvider();
  assert.equal(provider.name, "claude-code");
  assert.equal(typeof provider.complete, "function");
  assert.equal(typeof provider.close, "function");
});

test("sweepCallFolders removes stale gauss-cc-* and carl-cc-* folders older than 1h only", () => {
  const dir = mkdtempSync(join(tmpdir(), "carl-cc-sweep-"));
  try {
    const past = (Date.now() - 2 * 3_600_000) / 1000;
    for (const sub of ["gauss-cc-abc", "carl-cc-def", "keep-me"]) {
      const p = join(dir, sub);
      mkdirSync(p);
      utimesSync(p, past, past);
    }
    mkdirSync(join(dir, "gauss-cc-fresh"));
    const n = sweepCallFolders(dir);
    assert.equal(n, 2);
    assert.equal(existsSync(join(dir, "gauss-cc-abc")), false);
    assert.equal(existsSync(join(dir, "carl-cc-def")), false);
    assert.equal(existsSync(join(dir, "gauss-cc-fresh")), true);
    assert.equal(existsSync(join(dir, "keep-me")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveClaude finds an explicit executable path and rejects missing ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "carl-cc-bin-"));
  try {
    const fake = join(dir, "claude-fake");
    writeFileSync(fake, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    assert.equal(resolveClaude(fake), fake);
    assert.equal(resolveClaude(join(dir, "nonexistent")), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
