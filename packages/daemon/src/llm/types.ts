import type { ProviderId } from '@dot/shared';

export type Part = { type: 'text'; text: string } | { type: 'image'; mime: string; data: string };

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export type LlmMessage =
  | { role: 'user'; content: string | Part[] }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string | Part[]; isError?: boolean };

export interface JsonSchema {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export interface ChatParams {
  /** Stable instructions (cached by providers that support prompt caching). */
  system: string;
  /** Per-call context appended after the stable system prompt (time, memory, etc.). */
  systemDynamic?: string;
  messages: LlmMessage[];
  tools?: ToolSpec[];
  model?: string;
  role?: 'agent' | 'fast';
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  onText?: (delta: string) => void;
}

export interface ChatResult {
  text: string;
  toolCalls: ToolCall[];
  stopReason: string;
  usage: { input: number; output: number };
  provider: ProviderId;
  model: string;
}

export interface Provider {
  id: ProviderId;
  label: string;
  configured(): boolean;
  defaultModel(): string;
  fastModel(): string;
  vision: boolean;
  chat(p: ChatParams & { model: string }): Promise<ChatResult>;
  embed?: (texts: string[]) => Promise<number[][]>;
  transcribe?: (audio: Buffer, mime: string) => Promise<string>;
  canEmbed(): boolean;
  canTranscribe(): boolean;
}

export class LlmHttpError extends Error {
  constructor(
    public status: number,
    public provider: string,
    body: string,
  ) {
    super(`${provider} HTTP ${status}: ${body.slice(0, 500)}`);
    this.name = 'LlmHttpError';
  }
  get retryable() {
    return this.status === 429 || this.status === 408 || this.status === 409 || this.status >= 500;
  }
}

/** Parse an SSE response body into data payloads. */
export async function* sseEvents(res: Response, signal?: AbortSignal): AsyncGenerator<{ event: string | null; data: string }> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    while (true) {
      if (signal?.aborted) throw new Error('Aborted');
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx).replace(/^\r?\n\r?\n/, '');
        let event: string | null = null;
        const data: string[] = [];
        for (const line of raw.split(/\r?\n/)) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        }
        if (data.length) yield { event, data: data.join('\n') };
      }
    }
  } finally {
    reader.releaseLock();
  }
}
