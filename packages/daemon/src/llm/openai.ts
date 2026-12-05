import type { ProviderId } from '@dot/shared';
import { uid } from '../core/util.js';
import { LlmHttpError, sseEvents, type ChatParams, type ChatResult, type LlmMessage, type Part, type Provider, type ToolCall } from './types.js';

interface OpenAICompatOptions {
  id: ProviderId;
  label: string;
  baseUrl: () => string;
  apiKey: () => string;
  configured: () => boolean;
  defaultModel: () => string;
  fastModel: () => string;
  embedModel?: () => string;
  transcribeModel?: () => string;
  /** OpenAI's newer models reject `max_tokens` and custom temperature. */
  style: 'openai' | 'compat';
  vision: boolean;
}

type OAContent = string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
type OAMessage =
  | { role: 'system' | 'user'; content: OAContent }
  | { role: 'assistant'; content: string | null; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> }
  | { role: 'tool'; tool_call_id: string; content: string };

function toOAContent(c: string | Part[]): OAContent {
  if (typeof c === 'string') return c;
  return c.map((p) =>
    p.type === 'text' ? { type: 'text' as const, text: p.text } : { type: 'image_url' as const, image_url: { url: `data:${p.mime};base64,${p.data}` } },
  );
}

function textOf(c: string | Part[]): string {
  return typeof c === 'string' ? c : c.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n');
}

export function toOpenAIMessages(system: string, messages: LlmMessage[]): OAMessage[] {
  const out: OAMessage[] = [{ role: 'system', content: system }];
  let pendingImages: Part[] = [];
  const flushImages = () => {
    if (pendingImages.length) {
      out.push({ role: 'user', content: toOAContent([{ type: 'text', text: '(Images returned by the tool calls above.)' }, ...pendingImages]) });
      pendingImages = [];
    }
  };
  for (const m of messages) {
    if (m.role !== 'tool') flushImages();
    if (m.role === 'user') out.push({ role: 'user', content: toOAContent(m.content) });
    else if (m.role === 'assistant') {
      out.push({
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls?.length
          ? m.toolCalls.map((t) => ({ id: t.id, type: 'function' as const, function: { name: t.name, arguments: JSON.stringify(t.args ?? {}) } }))
          : undefined,
      });
    } else {
      // Tool messages carry text only; images are re-attached in a user turn after the tool run.
      const text = textOf(m.content) || (m.isError ? 'Error' : 'OK');
      out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.isError ? `ERROR: ${text}` : text });
      if (typeof m.content !== 'string') pendingImages.push(...m.content.filter((p) => p.type === 'image'));
    }
  }
  flushImages();
  return out;
}

/** Models that rejected tools with their default reasoning, so requests send reasoning_effort "none". */
const noReasoningWithTools = new Set<string>();

export function openAICompatProvider(o: OpenAICompatOptions): Provider {
  const headers = () => ({ 'content-type': 'application/json', authorization: `Bearer ${o.apiKey()}` });
  const url = (p: string) => `${o.baseUrl().replace(/\/+$/, '')}/${p}`;

  return {
    id: o.id,
    label: o.label,
    vision: o.vision,
    configured: o.configured,
    defaultModel: o.defaultModel,
    fastModel: o.fastModel,
    canEmbed: () => !!o.embedModel?.() && o.configured(),
    canTranscribe: () => !!o.transcribeModel?.() && o.configured(),

    async chat(p: ChatParams & { model: string }): Promise<ChatResult> {
      const system = p.systemDynamic ? `${p.system}\n\n${p.systemDynamic}` : p.system;
      const body: Record<string, unknown> = {
        model: p.model,
        messages: toOpenAIMessages(system, p.messages),
        stream: true,
      };
      if (o.style === 'openai') {
        body.max_completion_tokens = p.maxTokens ?? 8192;
        body.stream_options = { include_usage: true };
      } else {
        body.max_tokens = p.maxTokens ?? 8192;
        if (p.temperature != null) body.temperature = p.temperature;
      }
      if (p.tools?.length) {
        body.tools = p.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
      }
      if (p.tools?.length && noReasoningWithTools.has(p.model)) body.reasoning_effort = 'none';
      let res = await fetch(url('chat/completions'), { method: 'POST', headers: headers(), body: JSON.stringify(body), signal: p.signal });
      if (!res.ok) {
        const err = await res.text();
        // Some newer OpenAI models only take function tools on chat completions with reasoning turned
        // off ("set reasoning_effort to 'none'"). Retry that way once and remember the model.
        if (res.status === 400 && p.tools?.length && body.reasoning_effort === undefined && /reasoning_effort/.test(err) && /'none'|"none"/.test(err)) {
          noReasoningWithTools.add(p.model);
          body.reasoning_effort = 'none';
          res = await fetch(url('chat/completions'), { method: 'POST', headers: headers(), body: JSON.stringify(body), signal: p.signal });
          if (!res.ok) throw new LlmHttpError(res.status, o.label, await res.text());
        } else {
          throw new LlmHttpError(res.status, o.label, err);
        }
      }

      let text = '';
      let stopReason = 'stop';
      const usage = { input: 0, output: 0 };
      const calls = new Map<number, { id: string; name: string; args: string }>();
      for await (const ev of sseEvents(res, p.signal)) {
        if (ev.data === '[DONE]') break;
        let chunk: {
          choices?: Array<{
            delta?: { content?: string | null; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> };
            finish_reason?: string | null;
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        try {
          chunk = JSON.parse(ev.data);
        } catch {
          continue;
        }
        if (chunk.usage) {
          usage.input = chunk.usage.prompt_tokens ?? usage.input;
          usage.output = chunk.usage.completion_tokens ?? usage.output;
        }
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        const d = choice.delta;
        if (d?.content) {
          text += d.content;
          p.onText?.(d.content);
        }
        for (const tc of d?.tool_calls ?? []) {
          const idx = tc.index ?? calls.size;
          const cur = calls.get(idx) ?? { id: '', name: '', args: '' };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name += tc.function.name;
          if (tc.function?.arguments) cur.args += tc.function.arguments;
          calls.set(idx, cur);
        }
        if (choice.finish_reason) stopReason = choice.finish_reason;
      }
      const toolCalls: ToolCall[] = [...calls.values()]
        .filter((c) => c.name)
        .map((c) => {
          let args: Record<string, unknown> = {};
          try {
            args = c.args ? (JSON.parse(c.args) as Record<string, unknown>) : {};
          } catch {
            args = { _raw: c.args };
          }
          return { id: c.id || uid('call'), name: c.name, args };
        });
      return { text, toolCalls, stopReason, usage, provider: o.id, model: p.model };
    },

    async embed(texts: string[]): Promise<number[][]> {
      const model = o.embedModel?.();
      if (!model) throw new Error(`${o.label} has no embedding model configured`);
      const res = await fetch(url('embeddings'), { method: 'POST', headers: headers(), body: JSON.stringify({ model, input: texts }) });
      if (!res.ok) throw new LlmHttpError(res.status, o.label, await res.text());
      const j = (await res.json()) as { data: Array<{ embedding: number[]; index: number }> };
      return j.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
    },

    async transcribe(audio: Buffer, mime: string): Promise<string> {
      const model = o.transcribeModel?.();
      if (!model) throw new Error(`${o.label} has no transcription model configured`);
      const form = new FormData();
      const ext = mime.includes('ogg') ? 'ogg' : mime.includes('mp4') || mime.includes('m4a') ? 'm4a' : mime.includes('wav') ? 'wav' : mime.includes('mpeg') ? 'mp3' : 'webm';
      form.append('file', new Blob([new Uint8Array(audio)], { type: mime }), `audio.${ext}`);
      form.append('model', model);
      const res = await fetch(url('audio/transcriptions'), { method: 'POST', headers: { authorization: `Bearer ${o.apiKey()}` }, body: form });
      if (!res.ok) throw new LlmHttpError(res.status, o.label, await res.text());
      const j = (await res.json()) as { text: string };
      return j.text;
    },
  };
}
