import { env } from '../core/config.js';
import { LlmHttpError } from './types.js';

/**
 * Web search through the language model provider's own search tool (OpenAI's web_search, Anthropic's web_search,
 * Gemini's Google Search grounding). Free search pages like DuckDuckGo's answer automated requests with a bot check,
 * and Bearo never tries to get past one; the providers' search is a supported API on the key the user already set up.
 */

export interface SearchSource {
  title: string;
  url: string;
}

export interface SearchAnswer {
  /** The results as the search model wrote them up: titles, URLs and the facts each page gives. */
  text: string;
  /** Pages the search actually returned or cited (so the agent can open them). */
  sources: SearchSource[];
  provider: string;
  model: string;
}

export interface SearchOptions {
  signal?: AbortSignal;
  /** Most results to report. */
  count?: number;
}

export const searchPrompt = (query: string, count: number) =>
  [
    'You are the web search tool of another AI agent. Search the web for the query below and report what you find.',
    `List up to ${count} of the most useful results, best first, each as:`,
    '<n>. <page title> — <full URL>',
    '   <one to three lines with the specific facts this page gives for the query: prices, offers, phone numbers, addresses, hours, requirements, dates, what the page lets you do (e.g. an instant-quote form)>',
    "Prefer the businesses' and sources' own pages over listicles, ads and SEO filler. Only give URLs you actually found; never make one up.",
    'No introduction and no conclusion.',
    '',
    `Query: ${query}`,
  ].join('\n');

function dedupe(sources: SearchSource[]): SearchSource[] {
  const seen = new Set<string>();
  const out: SearchSource[] = [];
  for (const s of sources) {
    if (!s.url || !/^https?:\/\//i.test(s.url)) continue;
    const key = s.url.replace(/[#?].*$/, '').replace(/\/+$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ title: (s.title || s.url).replace(/\s+/g, ' ').trim(), url: s.url });
  }
  return out;
}

/** OpenAI's Responses API with its hosted web_search tool. */
export async function openaiSearch(query: string, model: string, o: SearchOptions): Promise<SearchAnswer> {
  const base = env.openaiBaseUrl.replace(/\/+$/, '');
  let toolType = 'web_search';
  // Every page the search looked at, not just the ones the write-up cites.
  let withSources = true;
  for (let attempt = 0; ; attempt++) {
    const body: Record<string, unknown> = {
      model,
      input: searchPrompt(query, o.count ?? 8),
      tools: [{ type: toolType }],
      store: false,
      max_output_tokens: 12_000,
      reasoning: { effort: 'low' },
    };
    if (withSources) body.include = ['web_search_call.action.sources'];
    const res = await fetch(`${base}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.openaiKey}` },
      body: JSON.stringify(body),
      signal: o.signal,
    });
    if (!res.ok) {
      const err = await res.text();
      if (res.status === 400 && attempt < 3) {
        // A server that doesn't know the source list: search without it.
        if (withSources && /include|action\.sources/i.test(err)) {
          withSources = false;
          continue;
        }
        // Older API versions call the tool web_search_preview.
        if (toolType === 'web_search' && /web_search/.test(err) && /tool|type/i.test(err)) {
          toolType = 'web_search_preview';
          continue;
        }
      }
      throw new LlmHttpError(res.status, 'OpenAI search', err);
    }
    const j = (await res.json()) as {
      output?: Array<{ type?: string; content?: Array<{ type?: string; text?: string; annotations?: Array<{ type?: string; url?: string; title?: string }> }>; action?: { sources?: Array<{ url?: string; title?: string }> } }>;
    };
    let text = '';
    const sources: SearchSource[] = [];
    for (const item of j.output ?? []) {
      for (const s of item.action?.sources ?? []) sources.push({ title: s.title ?? '', url: s.url ?? '' });
      if (item.type !== 'message') continue;
      for (const c of item.content ?? []) {
        if (c.type !== 'output_text') continue;
        text += c.text ?? '';
        for (const a of c.annotations ?? []) if (a.type === 'url_citation') sources.push({ title: a.title ?? '', url: a.url ?? '' });
      }
    }
    return { text: text.trim(), sources: dedupe(sources), provider: 'OpenAI', model };
  }
}

/** Anthropic's server-side web_search tool. */
export async function anthropicSearch(query: string, model: string, o: SearchOptions): Promise<SearchAnswer> {
  const res = await fetch(`${process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com'}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env.anthropicKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model,
      max_tokens: 3000,
      messages: [{ role: 'user', content: searchPrompt(query, o.count ?? 8) }],
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 4 }],
    }),
    signal: o.signal,
  });
  if (!res.ok) throw new LlmHttpError(res.status, 'Anthropic search', await res.text());
  const j = (await res.json()) as {
    content?: Array<{ type?: string; text?: string; citations?: Array<{ url?: string; title?: string }>; content?: Array<{ type?: string; url?: string; title?: string }> | unknown }>;
  };
  let text = '';
  const sources: SearchSource[] = [];
  for (const b of j.content ?? []) {
    if (b.type === 'text') {
      text += b.text ?? '';
      for (const c of b.citations ?? []) sources.push({ title: c.title ?? '', url: c.url ?? '' });
    } else if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) {
      for (const r of b.content as Array<{ type?: string; url?: string; title?: string }>) if (r.type === 'web_search_result') sources.push({ title: r.title ?? '', url: r.url ?? '' });
    }
  }
  return { text: text.trim(), sources: dedupe(sources), provider: 'Anthropic', model };
}

/** Gemini grounded on Google Search. */
export async function geminiSearch(query: string, model: string, o: SearchOptions): Promise<SearchAnswer> {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': env.geminiKey },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: searchPrompt(query, o.count ?? 8) }] }], tools: [{ google_search: {} }] }),
    signal: o.signal,
  });
  if (!res.ok) throw new LlmHttpError(res.status, 'Gemini search', await res.text());
  const j = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; groundingMetadata?: { groundingChunks?: Array<{ web?: { uri?: string; title?: string } }> } }>;
  };
  const c = j.candidates?.[0];
  const text = (c?.content?.parts ?? []).map((p) => p.text ?? '').join('');
  const sources = (c?.groundingMetadata?.groundingChunks ?? []).map((g) => ({ title: g.web?.title ?? '', url: g.web?.uri ?? '' }));
  return { text: text.trim(), sources: dedupe(sources), provider: 'Gemini', model };
}
