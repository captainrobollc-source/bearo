import type { ProviderId } from '@dot/shared';
import { uid } from '../core/util.js';
import { LlmHttpError, sseEvents, type ChatParams, type ChatResult, type LlmMessage, type Part, type Provider, type ReasoningEffort, type ToolCall } from './types.js';

interface OpenAICompatOptions {
  id: ProviderId;
  /** A function when the name depends on the server (a local server that turns out to be Ollama). */
  label: string | (() => string);
  baseUrl: () => string;
  apiKey: () => string;
  configured: () => boolean;
  defaultModel: () => string;
  fastModel: () => string;
  embedModel?: () => string;
  transcribeModel?: () => string;
  /** OpenAI's newer models reject `max_tokens` and custom temperature. */
  style: 'openai' | 'compat';
  /** A function when it depends on the model in use. */
  vision: boolean | (() => boolean);
  /** Tried before chat completions; returns null to use them after all (a local server that isn't Ollama). */
  nativeChat?: (p: ChatParams & { model: string }, label: string) => Promise<ChatResult | null>;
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

// ─── Responses API (OpenAI itself) ──────────────────────────────────────────

type RItem = Record<string, unknown>;
/** The finished response, from response.completed / incomplete / failed. */
interface RFinal {
  output?: RItem[];
  usage?: { input_tokens?: number; output_tokens?: number };
  status?: string;
  incomplete_details?: { reason?: string } | null;
  error?: { code?: string; message?: string } | null;
}

function toRContent(c: string | Part[]): string | RItem[] {
  if (typeof c === 'string') return c;
  return c.map((p) => (p.type === 'text' ? { type: 'input_text', text: p.text } : { type: 'input_image', image_url: `data:${p.mime};base64,${p.data}` }));
}

/**
 * Bearo's conversation as Responses API input items. The model's earlier reasoning goes back in front of the turn it
 * led to (only for the same model, and only when that turn has a reply or tool call after it).
 */
export function toResponsesInput(messages: LlmMessage[], model: string, withReasoning: boolean): RItem[] {
  const out: RItem[] = [];
  let pendingImages: Part[] = [];
  const flushImages = () => {
    if (pendingImages.length) {
      out.push({ role: 'user', content: toRContent([{ type: 'text', text: '(Images returned by the tool calls above.)' }, ...pendingImages]) });
      pendingImages = [];
    }
  };
  for (const m of messages) {
    if (m.role !== 'tool') flushImages();
    if (m.role === 'user') out.push({ role: 'user', content: toRContent(m.content) });
    else if (m.role === 'assistant') {
      const st = m.providerState?.openai;
      const follows = !!m.content || !!m.toolCalls?.length;
      if (withReasoning && follows && st?.model === model && Array.isArray(st.reasoning)) out.push(...(st.reasoning as RItem[]));
      if (m.content) out.push({ role: 'assistant', content: m.content });
      for (const t of m.toolCalls ?? []) out.push({ type: 'function_call', call_id: t.id, name: t.name, arguments: JSON.stringify(t.args ?? {}) });
    } else {
      // Tool results carry text; their images follow in a user turn, as on chat completions.
      const text = textOf(m.content) || (m.isError ? 'Error' : 'OK');
      out.push({ type: 'function_call_output', call_id: m.toolCallId, output: m.isError ? `ERROR: ${text}` : text });
      if (typeof m.content !== 'string') pendingImages.push(...m.content.filter((p) => p.type === 'image'));
    }
  }
  flushImages();
  return out;
}

/** Room for thinking on top of the reply itself: reasoning tokens count against max_output_tokens. */
const THINKING_ROOM: Record<ReasoningEffort, number> = { none: 0, low: 4000, medium: 12000, high: 24000 };

/** "model|effort" pairs the API refused (not a reasoning model, or not that level): sent without a level from then on. */
const noReasoningParam = new Set<string>();
/** Base URLs without /responses (a proxy or compatible server): they keep using chat completions. */
const noResponsesApi = new Set<string>();

export function openAICompatProvider(o: OpenAICompatOptions): Provider {
  const label = () => (typeof o.label === 'function' ? o.label() : o.label);
  const headers = () => ({ 'content-type': 'application/json', authorization: `Bearer ${o.apiKey()}` });
  const url = (p: string) => `${o.baseUrl().replace(/\/+$/, '')}/${p}`;

  /** A failed response or stream error, as an error the router knows whether to retry. */
  const failure = (err: { code?: string | null; message?: string } | null | undefined) => {
    const code = String(err?.code ?? '');
    const status = /rate_limit/.test(code) ? 429 : /server_error|overloaded|timeout/.test(code) || !code ? 500 : 400;
    return new LlmHttpError(status, label(), `${code || 'error'}: ${err?.message ?? 'the response failed'}`);
  };

  /**
   * OpenAI's Responses API: tools work with reasoning on, and the model's reasoning comes back encrypted so it
   * can be handed back next turn while OpenAI stores nothing (store: false). Returns null when this base URL has
   * no /responses (a proxy or compatible server), so the caller uses chat completions instead.
   */
  async function responses(p: ChatParams & { model: string }): Promise<ChatResult | null> {
    const instructions = p.systemDynamic ? `${p.system}\n\n${p.systemDynamic}` : p.system;
    let replay = true;
    const build = () => {
      const effort = noReasoningParam.has(`${p.model}|${p.reasoning}`) ? undefined : p.reasoning;
      const thinks = !!effort && effort !== 'none';
      const body: Record<string, unknown> = {
        model: p.model,
        instructions,
        input: toResponsesInput(p.messages, p.model, replay && thinks),
        stream: true,
        store: false,
        // Sent without a level, a reasoning model still thinks at its default (medium), and that comes out of this too.
        max_output_tokens: (p.maxTokens ?? 8192) + THINKING_ROOM[effort ?? 'medium'],
      };
      if (effort) body.reasoning = { effort };
      if (thinks) body.include = ['reasoning.encrypted_content'];
      if (p.tools?.length) {
        body.tools = p.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: false }));
      }
      return body;
    };

    let res: Response;
    for (let attempt = 0; ; attempt++) {
      const body = build();
      res = await fetch(url('responses'), { method: 'POST', headers: headers(), body: JSON.stringify(body), signal: p.signal });
      if (res.ok) break;
      const err = await res.text();
      // No /responses here at all (not "no such model", which is a 404 too): use chat completions.
      if ((res.status === 404 || res.status === 405) && !/model/i.test(err)) {
        noResponsesApi.add(o.baseUrl());
        return null;
      }
      if (res.status === 400 && attempt < 2 && /reasoning|encrypted/i.test(err)) {
        // Earlier reasoning it won't take back (it expired, or the model changed): continue without it.
        if ((body.input as RItem[]).some((i) => i.type === 'reasoning')) {
          replay = false;
          continue;
        }
        // Not a reasoning model, or not that effort: use the model's own default from now on.
        if (body.reasoning || body.include) {
          noReasoningParam.add(`${p.model}|${p.reasoning}`);
          continue;
        }
      }
      throw new LlmHttpError(res.status, label(), err);
    }

    let text = '';
    const finished = new Map<number, RItem>();
    let final = null as RFinal | null;
    let sawDone = false;
    for await (const ev of sseEvents(res, p.signal)) {
      if (ev.data === '[DONE]') {
        sawDone = true;
        break;
      }
      let e: { type?: string; delta?: string; output_index?: number; item?: RItem; response?: RFinal; code?: string; message?: string };
      try {
        e = JSON.parse(ev.data);
      } catch {
        continue;
      }
      if (e.type === 'response.output_text.delta' || e.type === 'response.refusal.delta') {
        if (e.delta) {
          text += e.delta;
          p.onText?.(e.delta);
        }
      } else if (e.type === 'response.output_item.done' && e.item) finished.set(e.output_index ?? finished.size, e.item);
      else if (e.type === 'response.completed' || e.type === 'response.incomplete') final = e.response ?? null;
      else if (e.type === 'response.failed') throw failure(e.response?.error);
      else if (e.type === 'error') throw failure(e);
    }
    // The connection dropped mid-reply: half a text or half a tool call's arguments is not a finished turn.
    if (!final && !sawDone && !p.signal?.aborted) throw new LlmHttpError(502, label(), 'the reply stream ended before the model finished');

    const items: RItem[] = final?.output?.length ? final.output : [...finished.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
    if (!text) {
      // Nothing streamed (some proxies): take the reply from the finished message items.
      for (const it of items) {
        if (it.type !== 'message' || !Array.isArray(it.content)) continue;
        for (const c of it.content as Array<{ type?: string; text?: string; refusal?: string }>) text += c.text ?? c.refusal ?? '';
      }
    }
    const toolCalls: ToolCall[] = items
      .filter((it) => it.type === 'function_call' && it.name)
      .map((it) => {
        const raw = String(it.arguments ?? '');
        let args: Record<string, unknown> = {};
        try {
          args = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        } catch {
          args = { _raw: raw };
        }
        return { id: String(it.call_id || it.id || uid('call')), name: String(it.name), args };
      });
    const reasoning = items
      .filter((it) => it.type === 'reasoning' && it.encrypted_content)
      .map((it) => ({ type: 'reasoning', id: it.id, summary: it.summary ?? [], encrypted_content: it.encrypted_content }));
    const incomplete = final?.status === 'incomplete' ? (final.incomplete_details?.reason ?? 'incomplete') : null;
    if (incomplete && !text && !toolCalls.length) {
      throw new LlmHttpError(400, label(), `stopped before answering (${incomplete === 'max_output_tokens' ? 'it ran out of room while thinking' : incomplete})`);
    }
    return {
      text,
      toolCalls,
      stopReason: toolCalls.length ? 'tool_calls' : incomplete === 'max_output_tokens' ? 'length' : (incomplete ?? 'stop'),
      usage: { input: final?.usage?.input_tokens ?? 0, output: final?.usage?.output_tokens ?? 0 },
      provider: o.id,
      model: p.model,
      providerState: reasoning.length ? { openai: { model: p.model, reasoning } } : undefined,
    };
  }

  return {
    id: o.id,
    get label() {
      return label();
    },
    get vision() {
      return typeof o.vision === 'function' ? o.vision() : o.vision;
    },
    configured: o.configured,
    defaultModel: o.defaultModel,
    fastModel: o.fastModel,
    canEmbed: () => !!o.embedModel?.() && o.configured(),
    canTranscribe: () => !!o.transcribeModel?.() && o.configured(),

    async chat(p: ChatParams & { model: string }): Promise<ChatResult> {
      if (o.nativeChat) {
        const r = await o.nativeChat(p, label());
        if (r) return r;
      }
      // OpenAI itself goes through the Responses API; OPENAI_API=chat keeps the older chat completions.
      if (o.style === 'openai' && process.env.OPENAI_API !== 'chat' && !noResponsesApi.has(o.baseUrl())) {
        const r = await responses(p);
        if (r) return r;
      }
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
          if (!res.ok) throw new LlmHttpError(res.status, label(), await res.text());
        } else {
          throw new LlmHttpError(res.status, label(), err);
        }
      }

      let text = '';
      let stopReason = 'stop';
      const usage = { input: 0, output: 0 };
      const calls = new Map<number, { id: string; name: string; args: string }>();
      let ended = false;
      for await (const ev of sseEvents(res, p.signal)) {
        if (ev.data === '[DONE]') {
          ended = true;
          break;
        }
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
        if (choice.finish_reason) {
          stopReason = choice.finish_reason;
          ended = true;
        }
      }
      // The connection dropped mid-reply: half a text or half a tool call's arguments is not a finished turn.
      if (!ended && !p.signal?.aborted) throw new LlmHttpError(502, label(), 'the reply stream ended before the model finished');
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
      if (!model) throw new Error(`${label()} has no embedding model configured`);
      const res = await fetch(url('embeddings'), { method: 'POST', headers: headers(), body: JSON.stringify({ model, input: texts }) });
      if (!res.ok) throw new LlmHttpError(res.status, label(), await res.text());
      const j = (await res.json()) as { data: Array<{ embedding: number[]; index: number }> };
      return j.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
    },

    async transcribe(audio: Buffer, mime: string): Promise<string> {
      const model = o.transcribeModel?.();
      if (!model) throw new Error(`${label()} has no transcription model configured`);
      const form = new FormData();
      const ext = mime.includes('ogg') ? 'ogg' : mime.includes('mp4') || mime.includes('m4a') ? 'm4a' : mime.includes('wav') ? 'wav' : mime.includes('mpeg') ? 'mp3' : 'webm';
      form.append('file', new Blob([new Uint8Array(audio)], { type: mime }), `audio.${ext}`);
      form.append('model', model);
      const res = await fetch(url('audio/transcriptions'), { method: 'POST', headers: { authorization: `Bearer ${o.apiKey()}` }, body: form });
      if (!res.ok) throw new LlmHttpError(res.status, label(), await res.text());
      const j = (await res.json()) as { text: string };
      return j.text;
    },
  };
}
