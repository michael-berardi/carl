declare module "gauss-harness" {
  export class GaussAgent {
    provider: any;
    model: string;
    effort: string;
    cwd: string;
    sessionId: string;
    persistSession: boolean;
    sessionDir: string;
    systemPrompt: string;
    tools: any[];
    maxTurns: number;
    maxOutputTokens: number;
    contextWindow: number;
    transcript: {
      file: string;
      messages: any[];
      save(opts?: { good?: boolean }): number;
      loadExisting(): boolean;
      repairToolPairs(): number;
    };
    usage: {
      turns: number;
      tools: number;
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      reasoning: number;
      costUsd: number;
    };
    lastContextTokens: number;
    constructor(opts: Record<string, any>);
    loadSession(): boolean;
    saveMeta(): void;
    steer(text: string, images?: any[]): void;
    abort(reason?: Error): boolean;
    compactNow(opts?: { targetTokens?: number }): {
      messages: any[];
      prunedCount: number;
      savedChars: number;
      tokensBefore: number;
      tokensAfter: number;
    };
    runTurn(userText: string, opts?: { signal?: AbortSignal; images?: any[] }): Promise<{
      text: string;
      usage: any;
      turns: number;
      sessionId: string;
      messages: any[];
      aborted?: boolean;
      stopReason?: string;
      model?: string;
      provider?: string;
      maxTurnsReached?: boolean;
    }>;
    close(): Promise<void>;
  }
  export function newSessionId(): string;
  export function estimateTokens(messages: any[], systemPrompt?: string): number;
  export function compactDeterministic(messages: any[]): any;
  export function compactOverflow(messages: any[], opts?: any): any;
  export function createProvider(name: string, opts?: any): any;
  export function createAnthropicProvider(opts?: any): any;
  export function createOpenAiChatProvider(opts?: any): any;
  export function createOpenAiResponsesProvider(opts?: any): any;
  export function createGeminiProvider(opts?: any): any;
  export function createClaudeCodeProvider(opts?: any): any;
  export function createAgyProvider(opts?: any): any;
  export function toChatMessages(systemPrompt: string, messages: any[], opts?: any): any[];
  export function toAnthropicMessages(messages: any[], opts?: any): any[];
  export function toAnthropicTools(tools: any[], opts?: any): any[];
  export function listAgyModels(opts?: any): string[];
  export function checkClaudeAuth(opts?: any): { ok: boolean; detail: string };
  export function checkClaudeOverrides(env?: NodeJS.ProcessEnv): void;
  export function mapToolName(name: string): string;
  export function unmapToolName(name: string): string;
  export const DEFAULT_CONTEXT_WINDOW: number;
  export function contextWindowsCachePath(env?: NodeJS.ProcessEnv): string;
  export function lookupModelContextWindow(opts?: {
    provider?: string;
    model?: string;
    effort?: string;
    baseUrl?: string;
    config?: Record<string, any> | null;
    env?: NodeJS.ProcessEnv;
  }): number;
  export function resolveModelContextWindow(opts?: {
    provider?: string;
    model?: string;
    effort?: string;
    baseUrl?: string;
    explicit?: number | null;
    config?: Record<string, any> | null;
    fallback?: number;
    env?: NodeJS.ProcessEnv;
  }): { contextWindow: number; explicit: boolean };
  export function recordLearnedContextWindow(opts?: {
    provider?: string;
    model?: string;
    contextWindow?: number;
    env?: NodeJS.ProcessEnv;
  }): boolean;
}
