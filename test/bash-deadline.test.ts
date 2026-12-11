import { test } from "node:test";
import assert from "node:assert/strict";
import { createBashToolDefinition } from "../src/builtin-tools.ts";

const bash = createBashToolDefinition("/tmp");

test("bash honours the provider single-call deadline passed in ctx and says to run long work detached", async () => {
  const t0 = Date.now();
  const r: any = await bash.execute("1", { command: "echo start; sleep 30; echo never", timeout: 120 }, undefined, undefined, { maxToolTimeoutS: 0.5 });
  const took = Date.now() - t0;
  assert.ok(took < 5000, `ran ${took} ms, past the 0.5 s deadline`);
  assert.equal(r.isError, true);
  assert.equal(r.details.timedOut, true);
  const text = r.content[0].text;
  assert.match(text, /tool deadline 0\.5s \(requested 120s\)/);
  assert.match(text, /nohup CMD > LOG 2>&1 &/);
});

test("bash refuses to start when the call deadline has already passed", async () => {
  const r: any = await bash.execute("2", { command: "touch /tmp/carl-deadline-should-not-exist-j5379" }, undefined, undefined, { deadlineAt: Date.now() - 1000 });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /already reached before this command started/);
});

test("without a provider deadline the requested timeout is unchanged", async () => {
  const r: any = await bash.execute("3", { command: "echo one; sleep 3; echo two", timeout: 1 });
  assert.equal(r.details.timedOut, true);
  assert.match(r.content[0].text, /\[timed out after 1s\]/);
  assert.doesNotMatch(r.content[0].text, /tool deadline/);
});
