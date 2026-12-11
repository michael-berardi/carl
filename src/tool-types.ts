// Provider-neutral tool, message, model, and extension types for Carl (zero external SDK dependency).
import { openSync, readSync, closeSync } from "node:fs";

export type JsonSchema = Record<string, unknown>;

export interface TextContent {
  type: "text";
  text: string;
}

export interface ImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export type ToolContentBlock = TextContent | ImageContent;

export interface ToolResult {
  content: ToolContentBlock[];
  details?: unknown;
  isError?: boolean;
}

export interface SessionManagerShim {
  getSessionDir(): string;
  getSessionId(): string;
  getSessionFile(): string;
  getBranch(): Array<{ type: string; message?: any }>;
}

export interface ToolContext {
  sessionManager?: SessionManagerShim;
  cwd?: string;
  sessionId?: string;
  sessionDir?: string;
  signal?: AbortSignal;
  // The provider's single-call tool cap (seconds) and this call's absolute deadline (ms epoch), when the provider sets one.
  maxToolTimeoutS?: number;
  deadlineAt?: number;
}

export interface ToolDefinition<TParams = any> {
  name: string;
  label?: string;
  description: string;
  parameters: JsonSchema;
  annotations?: { readOnlyHint?: boolean; [key: string]: unknown };
  execute(
    id: string,
    params: TParams,
    signal?: AbortSignal,
    onUpdate?: (partial: unknown) => void,
    ctx?: ToolContext,
  ): Promise<ToolResult>;
}

export function defineTool<TParams = any>(def: ToolDefinition<TParams>): ToolDefinition<TParams> {
  return def;
}

export interface BashSpawnContext {
  command: string;
  cwd: string;
  env?: Record<string, string | undefined>;
}

export interface ModelSpec {
  provider: string;
  id: string;
  name: string;
  api?: string;
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  reasoning?: boolean;
  input?: ("text" | "image")[];
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
  thinkingLevels?: string[];
  route?: (request: any) => any;
}

export interface AssistantMessage {
  role: "assistant";
  provider?: string;
  model?: string;
  api?: string;
  content: any[];
  stopReason: string;
  errorMessage?: string;
  usage?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning?: number;
    totalTokens?: number;
    cost?: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  };
  timestamp?: number;
}

export interface ExtensionAPI {
  on(event: string, handler: (...args: any[]) => any): void;
  registerTool?(tool: ToolDefinition): void;
}

export type InlineExtension =
  | { name?: string; factory: (api: ExtensionAPI) => void }
  | ((api: ExtensionAPI) => void);

/** Detect supported image MIME type by magic bytes (PNG, JPEG, GIF, WEBP). */
export async function detectSupportedImageMimeTypeFromFile(path: string): Promise<string | null> {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(16);
    const n = readSync(fd, buf, 0, 16, 0);
    if (n < 12) return null;
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
    if (buf.subarray(0, 6).toString("ascii").startsWith("GIF8")) return "image/gif";
    if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}
