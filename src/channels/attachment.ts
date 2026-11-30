// Shared file handling for the channels: capped downloads and exclusive writes into the media folder.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const MAX_FILE_BYTES = 20 * 1024 * 1024;

/** Download bytes with a hard cap and timeout; a larger response aborts while streaming and fails naming the limit. */
export async function downloadCapped(url: string, maxBytes: number, init?: RequestInit, timeoutMs = 120_000): Promise<Buffer> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const res = await fetch(url, { ...init, signal });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`attachment exceeds ${maxBytes} byte limit`);
  }
  if (!res.body) {
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length > maxBytes) throw new Error(`attachment exceeds ${maxBytes} byte limit`);
    return data;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`attachment exceeds ${maxBytes} byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/** Save bytes in the media folder under a fresh unguessable name (mode 0600, created exclusively). */
export function saveMedia(mediaDir: string, name: string, data: Buffer): string {
  mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
  const clean = (name || "file").replace(/[^\w.-]+/g, "_");
  const path = join(mediaDir, `${Date.now()}-${randomBytes(4).toString("hex")}-${clean}`);
  writeFileSync(path, data, { mode: 0o600, flag: "wx" });
  return path;
}
