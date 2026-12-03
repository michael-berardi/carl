// Attachment helpers: PDF text extraction via pdftotext (Poppler), bounded by timeout and output size.
import { spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from "node:fs";

export const DEFAULT_PDF_TIMEOUT_MS = 30_000;
export const DEFAULT_PDF_MAX_BYTES = 1024 * 1024;

export interface PdfExtractOptions {
  timeoutMs?: number;
  maxBytes?: number;
  binary?: string;
  env?: NodeJS.ProcessEnv;
}

export type PdfExtractResult =
  | { ok: true; textPath: string; truncated?: boolean }
  | { ok: false; reason: string };

/** True when the received document is a PDF by MIME type or filename extension. */
export function isPdfAttachment(filePath: string, mimeType?: string): boolean {
  const mime = mimeType?.toLowerCase().split(";")[0].trim();
  if (mime === "application/pdf") return true;
  return filePath.toLowerCase().endsWith(".pdf");
}

function safeUnlink(filePath: string): void {
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch { /* best-effort cleanup of partial output */ }
}

/**
 * Extract plain text from a PDF next to the original file (`<file>.txt`) using `pdftotext -layout`.
 * Never throws: failures return `{ ok: false, reason }` naming the cause.
 */
export function extractPdfText(filePath: string, opts: PdfExtractOptions = {}): Promise<PdfExtractResult> {
  const textPath = `${filePath}.txt`;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PDF_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_PDF_MAX_BYTES;
  const binary = opts.binary ?? "pdftotext";

  return new Promise<PdfExtractResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    const finish = (result: PdfExtractResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    let child;
    try {
      child = spawn(binary, ["-layout", filePath, textPath], {
        stdio: ["ignore", "ignore", "pipe"],
        env: opts.env ?? process.env,
      });
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      safeUnlink(textPath);
      return resolve({ ok: false, reason: err.code === "ENOENT" ? `${binary} not found` : err.message });
    }

    let stderr = "";
    const MAX_STDERR = 4096;
    child.stderr.on("data", (chunk: Buffer | string) => {
      if (stderr.length < MAX_STDERR) stderr += String(chunk).slice(0, MAX_STDERR - stderr.length);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch { /* already exited */ }
      safeUnlink(textPath);
      finish({ ok: false, reason: `pdftotext timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref();

    child.on("error", (err: NodeJS.ErrnoException) => {
      safeUnlink(textPath);
      finish({ ok: false, reason: err.code === "ENOENT" ? "pdftotext not found" : err.message });
    });

    child.on("close", (code, signal) => {
      if (timedOut || settled) return;
      if (code !== 0) {
        safeUnlink(textPath);
        const detail = stderr.replace(/\s+/g, " ").trim().slice(0, 200);
        const fallback = signal ? `pdftotext killed by ${signal}` : `pdftotext exited with code ${code}`;
        return finish({ ok: false, reason: detail || fallback });
      }
      try {
        if (!existsSync(textPath)) {
          return finish({ ok: false, reason: "pdftotext produced no output file" });
        }
        const size = statSync(textPath).size;
        let truncated = false;
        if (size > maxBytes) {
          const buf = Buffer.alloc(maxBytes);
          const fd = openSync(textPath, "r");
          let bytesRead = 0;
          try {
            bytesRead = readSync(fd, buf, 0, maxBytes, 0);
          } finally {
            closeSync(fd);
          }
          const clipped = buf.subarray(0, bytesRead).toString("utf8");
          writeFileSync(textPath, `${clipped}\n\n[truncated at ${maxBytes} bytes]\n`, { mode: 0o600 });
          truncated = true;
        }
        const content = readFileSync(textPath, "utf8");
        if (!content.trim()) {
          safeUnlink(textPath);
          return finish({ ok: false, reason: "PDF contains no extractable text" });
        }
        chmodSync(textPath, 0o600);
        finish({ ok: true, textPath, ...(truncated ? { truncated: true } : {}) });
      } catch (e) {
        safeUnlink(textPath);
        finish({ ok: false, reason: (e as Error).message });
      }
    });
  });
}

/**
 * Format the model-visible note for a received document. For PDFs, attempts text extraction and
 * either points to the extracted `.txt` file or names the exact extraction failure.
 */
export async function formatReceivedFileNote(
  filePath: string,
  mimeType?: string,
  opts?: PdfExtractOptions,
): Promise<string> {
  if (!isPdfAttachment(filePath, mimeType)) {
    return `[file received: ${filePath}]`;
  }
  const result = await extractPdfText(filePath, opts);
  if (result.ok) {
    return `[file received: ${filePath}; text extracted to ${result.textPath}]`;
  }
  return `[file received: ${filePath}]\n[PDF text could not be extracted: ${result.reason}]`;
}
