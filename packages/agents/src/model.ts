/**
 * The only way agent code talks to a model. Agent code never imports a
 * vendor SDK; each vendor is one ModelProvider (invariant 12).
 */

export type JsonSchema = Record<string, unknown>;

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/**
 * A provider's own record of an answer (e.g. Claude's content blocks with
 * thinking), replayed unchanged by that provider on the next turn. Opaque to
 * agent code; it never holds credentials.
 */
export interface ProviderRaw {
  provider: string;
  content: unknown;
}

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[]; raw?: ProviderRaw }
  | { role: 'tool'; content: string; toolCallId: string; name: string };

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: JsonSchema;
}

/** Per-agent model options from the company config. */
export interface ModelOptions {
  temperature?: number;
  numCtx?: number;
  think?: boolean;
  /**
   * Most tokens one answer may generate, thinking included. A capped call
   * always comes back (and is recorded); an uncapped local model can think
   * until the request times out, and a timed-out call records nothing.
   */
  maxTokens?: number;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  /** JSON schema the answer must follow (structured output). */
  format?: JsonSchema;
  options?: ModelOptions;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** True when the provider gave no counts and these are estimates (about 4 characters per token). */
  estimated?: boolean;
}

/**
 * One model call's prompt against the model's context window. Ollama cuts a
 * prompt that does not fit without an error and then reports far fewer
 * prompt tokens than were sent (about half of num_ctx), so a cut is seen by
 * comparing what was sent with what was counted, not by a count near the limit.
 */
export interface ModelCallInfo {
  agentId: string;
  role: 'plan' | 'work' | 'review';
  goalId?: string;
  taskId?: string;
  model: string;
  /** Prompt tokens the provider counted (Ollama: prompt_eval_count). */
  inputTokens: number;
  outputTokens: number;
  /** The provider gave no counts; these are estimates. */
  estimated: boolean;
  /** Characters sent: messages, tool definitions and the answer schema. */
  promptChars: number;
  /** promptChars / CHARS_PER_TOKEN: what the prompt should have counted. */
  sentTokens: number;
  /** The context window asked for (Ollama num_ctx), if any. */
  numCtx: number | null;
  /** The prompt did not fit, or far fewer tokens were counted than sent. */
  truncated: boolean;
}

/** Measured on qwen3:8b for English prompts: about 3.6 characters per token. */
export const CHARS_PER_TOKEN = 3.5;

export function contextUse(request: ChatRequest, usage: Usage): Pick<ModelCallInfo, 'promptChars' | 'sentTokens' | 'numCtx' | 'truncated'> {
  const promptChars =
    // An assistant turn is replayed with its tool calls, whose arguments (a whole file, say) count too.
    request.messages.reduce((n, m) => n + m.content.length + (m.role === 'assistant' && m.toolCalls?.length ? JSON.stringify(m.toolCalls).length : 0), 0) +
    (request.tools ? JSON.stringify(request.tools).length : 0) +
    (request.format ? JSON.stringify(request.format).length : 0);
  const sentTokens = Math.round(promptChars / CHARS_PER_TOKEN);
  const numCtx = request.options?.numCtx ?? null;
  const counted = usage.estimated ? null : usage.inputTokens;
  const truncated = numCtx !== null && (sentTokens > numCtx || (counted !== null && sentTokens > 1_000 && counted < 0.6 * sentTokens));
  return { promptChars, sentTokens, numCtx, truncated };
}

export interface ChatResult {
  text: string;
  toolCalls: ToolCall[];
  usage: Usage;
  /** Keep on the assistant message so the provider can replay it unchanged. */
  raw?: ProviderRaw;
}

export interface ModelProvider {
  /** Provider id as used in model refs, e.g. "ollama". */
  readonly id: string;
  chat(request: ChatRequest, signal?: AbortSignal): Promise<ChatResult>;
}

/** A model reference from the company config: "<provider>:<model>", e.g. "ollama:qwen3:8b". */
export interface ModelRef {
  provider: string;
  model: string;
}

export function parseModelRef(ref: string): ModelRef | null {
  const m = /^([a-z][a-z0-9-]*):(.+)$/.exec(ref);
  return m ? { provider: m[1], model: m[2] } : null;
}

export const totalTokens = (u: Usage): number => u.inputTokens + u.outputTokens;
/** The same usage as prompt and output counts, recorded so cost can be priced per kind. */
export const tokenSplit = (u: Usage): { input: number; output: number } => ({ input: u.inputTokens, output: u.outputTokens });
