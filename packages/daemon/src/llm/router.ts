import type { LlmProviderInfo, ProviderId } from '@dot/shared';
import { env } from '../core/config.js';
import { logger } from '../core/log.js';
import { getSettings } from '../core/settings.js';
import { extractJson, isAbort, sleep } from '../core/util.js';
import { anthropicProvider } from './anthropic.js';
import { knownOllama, ollamaCan, ollamaChat, ollamaDefault } from './ollama.js';
import { openAICompatProvider } from './openai.js';
import { anthropicSearch, geminiSearch, openaiSearch, type SearchAnswer, type SearchOptions } from './search.js';
import { LlmHttpError, type ChatParams, type ChatResult, type Part, type Provider, type ReasoningEffort } from './types.js';

const log = logger('llm');

const providers: Record<ProviderId, Provider> = {
  anthropic: anthropicProvider(),
  openai: openAICompatProvider({
    id: 'openai',
    label: 'OpenAI',
    style: 'openai',
    vision: true,
    baseUrl: () => env.openaiBaseUrl,
    apiKey: () => env.openaiKey,
    configured: () => !!env.openaiKey,
    defaultModel: () => process.env.OPENAI_MODEL || 'gpt-5',
    fastModel: () => process.env.OPENAI_FAST_MODEL || 'gpt-5-mini',
    embedModel: () => process.env.OPENAI_EMBED_MODEL || 'text-embedding-3-small',
    transcribeModel: () => process.env.OPENAI_TRANSCRIBE_MODEL || 'whisper-1',
  }),
  gemini: openAICompatProvider({
    id: 'gemini',
    label: 'Google Gemini',
    style: 'compat',
    vision: true,
    baseUrl: () => 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKey: () => env.geminiKey,
    configured: () => !!env.geminiKey,
    defaultModel: () => process.env.GEMINI_MODEL || 'gemini-2.5-pro',
    fastModel: () => process.env.GEMINI_FAST_MODEL || 'gemini-2.5-flash',
    embedModel: () => process.env.GEMINI_EMBED_MODEL || 'gemini-embedding-001',
  }),
  local: openAICompatProvider({
    id: 'local',
    label: () => (knownOllama(env.localBaseUrl) ? 'Ollama' : 'Local (OpenAI-compatible)'),
    style: 'compat',
    // Ollama says which of its models can see images; other servers only through LOCAL_LLM_VISION.
    vision: () => process.env.LOCAL_LLM_VISION === 'true' || ollamaCan(env.localBaseUrl, localModelInUse(), 'vision'),
    nativeChat: (p, label) => ollamaChat(env.localBaseUrl, env.localKey, label, p),
    baseUrl: () => env.localBaseUrl,
    apiKey: () => env.localKey,
    configured: () => !!env.localBaseUrl,
    defaultModel: () => localDefault(),
    fastModel: () => process.env.LOCAL_LLM_FAST_MODEL || localDefault(),
    embedModel: () => env.localEmbedModel,
    transcribeModel: () => process.env.LOCAL_TRANSCRIBE_MODEL || '',
  }),
};

const ORDER: ProviderId[] = ['anthropic', 'openai', 'gemini', 'local'];

/** The local server's default model: LOCAL_LLM_MODEL, else (Ollama) the one it suggests, else llama3.1. */
function localDefault(): string {
  return process.env.LOCAL_LLM_MODEL || ollamaDefault(env.localBaseUrl) || env.localModel;
}

/** The local model chats go to: the one picked in Settings when it was picked for the local server, else its default. */
export function localModelInUse(): string {
  const s = getSettings();
  return s.modelProvider === 'local' && s.llmModel ? s.llmModel : localDefault();
}

function chain(): Provider[] {
  const s = getSettings();
  const configured = ORDER.map((id) => providers[id]).filter((p) => p.configured());
  if (s.llmProvider !== 'auto') {
    const preferred = providers[s.llmProvider];
    if (preferred.configured()) return [preferred, ...configured.filter((p) => p.id !== preferred.id)];
  }
  return configured;
}

function modelFor(p: Provider, role: 'agent' | 'fast', primary: boolean): string {
  const s = getSettings();
  // A model id only means something to the provider it was picked for.
  const mine = s.modelProvider ? s.modelProvider === p.id : primary;
  if (mine && role === 'agent' && s.llmModel) return s.llmModel;
  if (mine && role === 'fast' && s.fastModel) return s.fastModel;
  return role === 'fast' ? p.fastModel() : p.defaultModel();
}

/** The reasoning effort from Settings; quick jobs (the fast role) think at most "low". */
function effortFor(role: 'agent' | 'fast'): ReasoningEffort {
  const e = getSettings().reasoningEffort ?? 'medium';
  return role === 'fast' && e !== 'none' ? 'low' : e;
}

export class NoProviderError extends Error {
  constructor() {
    super('No language model is set up yet. Add an Anthropic, OpenAI or Gemini API key (or a local model server) in Settings → API keys.');
    this.name = 'NoProviderError';
  }
}

export const llm = {
  providers,

  configured(): boolean {
    return chain().length > 0;
  },

  /** The provider tried first right now. */
  primaryId(): ProviderId | null {
    return chain()[0]?.id ?? null;
  },

  current(): { provider: string | null; model: string | null; configured: boolean } {
    const p = chain()[0];
    return p ? { provider: p.label, model: modelFor(p, 'agent', true), configured: true } : { provider: null, model: null, configured: false };
  },

  info(): LlmProviderInfo[] {
    return ORDER.map((id) => {
      const p = providers[id];
      return {
        id,
        label: p.label,
        configured: p.configured(),
        defaultModel: p.defaultModel(),
        fastModel: p.fastModel(),
        vision: p.vision,
        embeddings: p.canEmbed(),
        transcription: p.canTranscribe(),
      };
    });
  },

  /** Chat with retries (429/5xx) and cross-provider fallback. */
  async chat(params: ChatParams): Promise<ChatResult> {
    const candidates = chain();
    if (!candidates.length) throw new NoProviderError();
    const role = params.role ?? 'agent';
    let needsVision = params.messages.some((m) => typeof m.content !== 'string' && m.content.some((p) => p.type === 'image'));
    if (needsVision && !candidates.some((p) => p.vision)) {
      // No model here can see images: send the conversation without them rather than fail with no provider at all.
      const note = { type: 'text' as const, text: "[An image was here, but the model in use can't see images.]" };
      params = {
        ...params,
        messages: params.messages.map((m) => (typeof m.content === 'string' ? m : ({ ...m, content: m.content.map((x) => (x.type === 'image' ? note : x)) } as typeof m))),
      };
      needsVision = false;
    }
    let lastErr: unknown;
    for (const [i, p] of candidates.entries()) {
      if (needsVision && !p.vision) continue;
      const model = params.model && i === 0 ? params.model : modelFor(p, role, i === 0);
      for (let attempt = 0; attempt < 3; attempt++) {
        let streamed = false;
        try {
          return await p.chat({
            ...params,
            model,
            reasoning: params.reasoning ?? effortFor(role),
            onText: params.onText
              ? (d) => {
                  streamed = true;
                  params.onText!(d);
                }
              : undefined,
          });
        } catch (e) {
          if (isAbort(e) || params.signal?.aborted) throw e;
          lastErr = e;
          // Once text has streamed to the user we can't transparently retry.
          if (streamed) throw e;
          const retryable = e instanceof LlmHttpError ? e.retryable : true;
          log.warn(`${p.label}/${model} failed (attempt ${attempt + 1})`, e instanceof Error ? e.message : e);
          if (!retryable) break;
          await sleep(1000 * 2 ** attempt, params.signal);
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  },

  /** One-shot text completion on the fast model. */
  async text(system: string, user: string | Part[], opts: { signal?: AbortSignal; maxTokens?: number; role?: 'agent' | 'fast' } = {}): Promise<string> {
    const r = await llm.chat({
      system,
      messages: [{ role: 'user', content: user }],
      role: opts.role ?? 'fast',
      maxTokens: opts.maxTokens ?? 2048,
      signal: opts.signal,
    });
    return r.text.trim();
  },

  /** Ask for JSON and parse it (tolerant of fences/prose). */
  async json<T>(system: string, user: string | Part[], opts: { signal?: AbortSignal; maxTokens?: number; role?: 'agent' | 'fast' } = {}): Promise<T | null> {
    const text = await llm.text(`${system}\n\nRespond with JSON only — no prose, no code fences.`, user, opts);
    return extractJson<T>(text);
  },

  embedder(): Provider | null {
    const pref = env.embedProvider;
    if (pref === 'none') return null;
    if (pref !== 'auto') {
      const p = providers[pref as ProviderId];
      return p?.canEmbed() ? p : null;
    }
    return ORDER.map((id) => providers[id]).find((p) => p.canEmbed()) ?? null;
  },

  async embed(texts: string[]): Promise<number[][] | null> {
    const p = llm.embedder();
    if (!p?.embed || !texts.length) return null;
    try {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += 64) out.push(...(await p.embed(texts.slice(i, i + 64).map((t) => t.slice(0, 8000)))));
      return out;
    } catch (e) {
      log.warn('embedding failed', e instanceof Error ? e.message : e);
      return null;
    }
  },

  canTranscribe(): boolean {
    return ORDER.some((id) => providers[id].canTranscribe());
  },

  async transcribe(audio: Buffer, mime: string): Promise<string> {
    const p = ORDER.map((id) => providers[id]).find((x) => x.canTranscribe());
    if (!p?.transcribe) throw new Error('No transcription provider configured (set OPENAI_API_KEY or LOCAL_TRANSCRIBE_MODEL).');
    return p.transcribe(audio, mime);
  },

  hasVision(): boolean {
    return chain().some((p) => p.vision);
  },

  /** Can any configured provider search the web with its own search tool? */
  canSearch(): boolean {
    return chain().some((p) => p.id in SEARCHERS);
  },

  /**
   * Search the web with the provider's own search tool: the fast model first, the main model if the fast one can't
   * use it. Null when no configured provider offers search.
   */
  async search(query: string, opts: SearchOptions = {}): Promise<SearchAnswer | null> {
    const candidates = chain().filter((p) => p.id in SEARCHERS);
    if (!candidates.length) return null;
    let lastErr: unknown;
    for (const [i, p] of candidates.entries()) {
      const fn = SEARCHERS[p.id as keyof typeof SEARCHERS];
      const models = [...new Set([modelFor(p, 'fast', i === 0), modelFor(p, 'agent', i === 0)])];
      for (const model of models) {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const r = await fn(query, model, opts);
            if (r.text || r.sources.length) return r;
            lastErr = new Error(`${p.label} search returned nothing`);
            break;
          } catch (e) {
            if (isAbort(e) || opts.signal?.aborted) throw e;
            lastErr = e;
            log.warn(`${p.label}/${model} search failed (attempt ${attempt + 1})`, e instanceof Error ? e.message : e);
            if (!(e instanceof LlmHttpError) || !e.retryable) break;
            await sleep(1500, opts.signal);
          }
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  },
};

const SEARCHERS = { openai: openaiSearch, anthropic: anthropicSearch, gemini: geminiSearch } as const;
