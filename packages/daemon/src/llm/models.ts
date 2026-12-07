import { createHash } from 'node:crypto';
import type { ModelList, ModelOption, ProviderId } from '@dot/shared';
import { env } from '../core/config.js';
import { logger } from '../core/log.js';
import { isOllama, ollamaListVersion, ollamaModels, serverRoot } from './ollama.js';
import { llm } from './router.js';

const log = logger('llm');

/**
 * The models each provider offers, for the model pickers in Settings. Read from the provider's
 * own model list (the same free endpoints the API-key check uses), filtered to models Bearo can
 * chat with, and cached for ten minutes per key.
 */

const TTL = 10 * 60_000;
const cache = new Map<ProviderId, { fingerprint: string; at: number; models: ModelOption[] }>();

async function getJson(url: string, headers: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const detail = /"message"\s*:\s*"([^"]{1,160})"/.exec(body)?.[1];
    throw new Error(`${res.status}${detail ? `: ${detail}` : res.statusText ? ` ${res.statusText}` : ''}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

const DATED = /-(\d{4}-\d{2}-\d{2}|\d{8}|\d{4})$/;

/** Drop dated snapshots (gpt-4o-2024-08-06) when the plain alias (gpt-4o) is also listed. */
function withoutSnapshots(models: ModelOption[]): ModelOption[] {
  const ids = new Set(models.map((m) => m.id));
  return models.filter((m) => {
    const base = m.id.replace(DATED, '');
    return base === m.id || !ids.has(base);
  });
}

async function anthropicModels(): Promise<ModelOption[]> {
  const base = process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';
  const out: ModelOption[] = [];
  let after = '';
  for (let page = 0; page < 5; page++) {
    const j = await getJson(`${base}/v1/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ''}`, {
      'x-api-key': env.anthropicKey,
      'anthropic-version': '2023-06-01',
    });
    for (const m of (j.data as Array<{ id?: string; display_name?: string }> | undefined) ?? []) {
      if (m.id) out.push({ id: m.id, label: m.display_name || m.id });
    }
    if (!j.has_more || typeof j.last_id !== 'string') break;
    after = j.last_id;
  }
  return out; // the API lists newest first
}

/** OpenAI lists every model it serves; keep the ones Bearo can use through chat completions with tools. */
const OPENAI_CHAT = /^(gpt-|chatgpt-|o\d)/i;
const OPENAI_SKIP = /(embed|tts|whisper|dall-e|image|audio|realtime|live|transcribe|search|moderation|instruct|codex|davinci|babbage|deep-research|diarize|-pro\b)/i;

async function openaiModels(): Promise<ModelOption[]> {
  const j = await getJson(`${env.openaiBaseUrl.replace(/\/+$/, '')}/models`, { authorization: `Bearer ${env.openaiKey}` });
  const list = ((j.data as Array<{ id?: string; created?: number }> | undefined) ?? [])
    .filter((m): m is { id: string; created?: number } => !!m.id && OPENAI_CHAT.test(m.id) && !OPENAI_SKIP.test(m.id))
    .sort((a, b) => (b.created ?? 0) - (a.created ?? 0) || a.id.localeCompare(b.id))
    .map((m) => ({ id: m.id, label: m.id }));
  return withoutSnapshots(list);
}

const GEMINI_SKIP = /(embedding|image|tts|live|native-audio|aqa|robotics|computer-use|learnlm)/i;

async function geminiModels(): Promise<ModelOption[]> {
  const out: ModelOption[] = [];
  let token = '';
  for (let page = 0; page < 5; page++) {
    const j = await getJson(
      `https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`,
      { 'x-goog-api-key': env.geminiKey },
    );
    type GModel = { name?: string; displayName?: string; supportedGenerationMethods?: string[] };
    for (const m of (j.models as GModel[] | undefined) ?? []) {
      const id = (m.name ?? '').replace(/^models\//, '');
      if (!id.startsWith('gemini') || GEMINI_SKIP.test(id) || !m.supportedGenerationMethods?.includes('generateContent')) continue;
      out.push({ id, label: m.displayName || id });
    }
    if (typeof j.nextPageToken !== 'string' || !j.nextPageToken) break;
    token = j.nextPageToken;
  }
  // Newest versions first: gemini-3… before gemini-2.5…
  return out.sort((a, b) => b.id.localeCompare(a.id, 'en', { numeric: true }));
}

async function localModels(): Promise<ModelOption[]> {
  if (await isOllama(env.localBaseUrl)) {
    // Ollama says what each model can do: ones that can use tools first (Bearo's agent needs them), no embedding-only ones.
    const chat = (await ollamaModels(serverRoot(env.localBaseUrl))).filter((m) => !m.embeddingOnly);
    return [...chat.filter((m) => m.tools), ...chat.filter((m) => !m.tools)].map((m) => ({
      id: m.name,
      label: m.name,
      note: [m.params, m.vision && 'vision', m.cloud && 'runs on ollama.com', !m.tools && 'can’t use tools', m.fits === false && 'too big for your graphics card'].filter(Boolean).join(' · ') || undefined,
    }));
  }
  const j = await getJson(`${env.localBaseUrl.replace(/\/+$/, '')}/models`, { authorization: `Bearer ${env.localKey}` });
  const arr = ((j.data ?? j.models) as Array<{ id?: string; name?: string }> | undefined) ?? [];
  return arr
    .map((m) => m.id ?? m.name ?? '')
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b))
    .map((id) => ({ id, label: id }));
}

const fetchers: Record<ProviderId, () => Promise<ModelOption[]>> = {
  anthropic: anthropicModels,
  openai: openaiModels,
  gemini: geminiModels,
  local: localModels,
};

/** Changes whenever the key or server address changes, so a new key never sees the old key's list. */
function fingerprint(id: ProviderId): string {
  const v = { anthropic: env.anthropicKey, openai: `${env.openaiBaseUrl}|${env.openaiKey}`, gemini: env.geminiKey, local: `${env.localBaseUrl}|${env.localKey}|${ollamaListVersion}` }[id];
  // A hash of the whole thing: two servers or keys that share a prefix and suffix still get different lists.
  return createHash('sha256').update(v).digest('hex');
}

export async function listModels(id: ProviderId, refresh = false): Promise<ModelList> {
  const p = llm.providers[id];
  if (!p) return { provider: id, models: [], error: 'Unknown provider' };
  if (!p.configured()) return { provider: id, models: [], error: `${p.label} isn’t set up yet` };
  const fp = fingerprint(id);
  const hit = cache.get(id);
  if (!refresh && hit && hit.fingerprint === fp && Date.now() - hit.at < TTL) return { provider: id, models: hit.models, error: null };
  try {
    const models = await fetchers[id]();
    cache.set(id, { fingerprint: fp, at: Date.now(), models });
    return { provider: id, models, error: null };
  } catch (e) {
    const msg = e instanceof Error ? (e.name === 'TimeoutError' ? 'timed out' : e.message) : String(e);
    log.warn(`could not list ${p.label} models: ${msg}`);
    // A stale list is still better than none while the provider is unreachable.
    return { provider: id, models: hit && hit.fingerprint === fp ? hit.models : [], error: `Couldn’t load ${p.label} models (${msg})` };
  }
}
