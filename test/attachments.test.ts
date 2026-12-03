import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractPdfText, formatReceivedFileNote, isPdfAttachment } from "../src/attachments.ts";

/** Build a minimal valid single-page PDF containing the given ASCII text. */
export function makeMinimalPdf(text: string): Buffer {
  const escaped = text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const stream = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, "ascii")} >>\nstream\n${stream}endstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "ascii"));
    body += obj;
  }
  const xrefPos = Buffer.byteLength(body, "ascii");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(body, "ascii");
}

function hasPdftotext(): boolean {
  const res = spawnSync("pdftotext", ["-v"], { stdio: "ignore" });
  return !res.error;
}

test("isPdfAttachment detects PDFs by MIME type or .pdf extension", () => {
  assert.equal(isPdfAttachment("/tmp/report.pdf"), true);
  assert.equal(isPdfAttachment("/tmp/REPORT.PDF"), true);
  assert.equal(isPdfAttachment("/tmp/upload", "application/pdf"), true);
  assert.equal(isPdfAttachment("/tmp/upload", "application/pdf; charset=binary"), true);
  assert.equal(isPdfAttachment("/tmp/notes.md", "text/markdown"), false);
  assert.equal(isPdfAttachment("/tmp/photo.png", "image/png"), false);
});

test("formatReceivedFileNote leaves non-PDF files as plain file received notes", async () => {
  assert.equal(await formatReceivedFileNote("/tmp/notes.md", "text/markdown"), "[file received: /tmp/notes.md]");
});

test("extractPdfText extracts text from a PDF fixture and formats the received note", async (t) => {
  if (!hasPdftotext()) {
    t.skip("pdftotext is not installed on PATH");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "carl-pdf-ok-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pdfPath = join(dir, "contract.pdf");
  writeFileSync(pdfPath, makeMinimalPdf("Hello from Carl PDF extraction"));

  const note = await formatReceivedFileNote(pdfPath, "application/pdf");
  const txtPath = `${pdfPath}.txt`;
  assert.equal(note, `[file received: ${pdfPath}; text extracted to ${txtPath}]`);
  assert.equal(existsSync(txtPath), true);
  assert.match(readFileSync(txtPath, "utf8"), /Hello from Carl PDF extraction/);
  assert.equal(statSync(txtPath).mode & 0o777, 0o600, "extracted text file is private (0600)");
});

test("extractPdfText enforces maxBytes size cap with a truncation marker", async (t) => {
  if (!hasPdftotext()) {
    t.skip("pdftotext is not installed on PATH");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "carl-pdf-cap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pdfPath = join(dir, "long.pdf");
  writeFileSync(pdfPath, makeMinimalPdf("A".repeat(200)));

  const res = await extractPdfText(pdfPath, { maxBytes: 32 });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.truncated, true);
    const content = readFileSync(res.textPath, "utf8");
    assert.match(content, /\[truncated at 32 bytes\]/);
  }
});

test("extractPdfText names its cause when pdftotext is missing", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "carl-pdf-enoent-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pdfPath = join(dir, "doc.pdf");
  writeFileSync(pdfPath, makeMinimalPdf("hello"));

  const note = await formatReceivedFileNote(pdfPath, "application/pdf", { binary: "pdftotext-does-not-exist-xyz" });
  assert.match(note, new RegExp(`^\\[file received: ${pdfPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]`));
  assert.match(note, /\[PDF text could not be extracted: pdftotext not found\]/);
  assert.equal(existsSync(`${pdfPath}.txt`), false);
});

test("extractPdfText names its cause when pdftotext fails on a corrupt PDF", async (t) => {
  if (!hasPdftotext()) {
    t.skip("pdftotext is not installed on PATH");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "carl-pdf-bad-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pdfPath = join(dir, "corrupt.pdf");
  writeFileSync(pdfPath, "not actually a pdf");

  const res = await extractPdfText(pdfPath);
  assert.equal(res.ok, false);
  if (!res.ok) assert.ok(res.reason.length > 0, "failure reason is non-empty");
  assert.equal(existsSync(`${pdfPath}.txt`), false, "no broken .txt left behind");
});

test("extractPdfText names its cause when pdftotext times out", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "carl-pdf-timeout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pdfPath = join(dir, "slow.pdf");
  writeFileSync(pdfPath, makeMinimalPdf("slow"));
  const slowBin = join(dir, "slow-pdftotext.sh");
  writeFileSync(slowBin, "#!/bin/sh\nsleep 5\n");
  chmodSync(slowBin, 0o755);

  const res = await extractPdfText(pdfPath, { binary: slowBin, timeoutMs: 100 });
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.reason, /timed out/);
  assert.equal(existsSync(`${pdfPath}.txt`), false);
});
