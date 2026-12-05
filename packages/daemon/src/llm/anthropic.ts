import { env } from '../core/config.js';
import { LlmHttpError, sseEvents, type ChatParams, type ChatResult, type LlmMessage, type Part, type Provider, type ToolCall } from './types.js';

type Block =
  | { type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: Array<Block>; is_error?: boolean };

interface AMessage {
  role: 'user' | 'assistant';
  content: Block[];
}

function parts(c: string | Part[]): Block[] {
  if (typeof c === 'string') return c ? [{ type: 'text', text: c }] : [];
  return c.map((p) =>
    p.type === 'text' ? { type: 'text' as const, text: p.text } : { type: 'image' as const, source: { type: 'base64' as const, media_type: p.mime, data: p.data } },
  );
}

export function toAnthropicMessages(messages: LlmMessage[]): AMessage[] {
  const out: AMessage[] = [];
  const push = (role: AMessage['role'], content: Block[]) => {
    if (!content.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...content);
    else out.push({ role, content: [...content] });
  };
  for (const m of messages) {
    if (m.role === 'user') push('user', parts(m.content));
    else if (m.role === 'assistant') {
      const blocks: Block[] = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const t of m.toolCalls ?? []) blocks.push({ type: 'tool_use', id: t.id, name: t.name, input: t.args ?? {} });
      push('assistant', blocks.length ? blocks : [{ type: 'text', text: '…' }]);
    } else {
      const content = parts(m.content);
      push('user', [{ type: 'tool_result', tool_use_id: m.toolCallId, content: content.length ? content : [{ type: 'text', text: 'OK' }], is_error: m.isError || undefined }]);
    }
  }
  if (out[0]?.role !== 'user') out.unshift({ role: 'user', content: [{ type: 'text', text: '(continue)' }] });
  // Cache the conversation prefix: mark the last block of the final user turn.
  const lastUser = [...out].reverse().find((m) => m.role === 'user');
  const lastBlock = lastUser?.content[lastUser.content.length - 1];
  if (lastBlock && lastBlock.type === 'text') lastBlock.cache_control = { type: 'ephemeral' };
  return out;
}

export function anthropicProvider(): Provider {
  return {
    id: 'anthropic',
    label: 'Anthropic',
    vision: true,
    configured: () => !!env.anthropicKey,
    defaultModel: () => process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
    fastModel: () => process.env.ANTHROPIC_FAST_MODEL || 'claude-haiku-5-5',
    canEmbed: () => false,
    canTranscribe: () => false,

    async chat(p: ChatParams & { model: string }): Promise<ChatResult> {
      const system: Array<{ type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }> = [
        { type: 'text', text: p.system, cache_control: { type: 'ephemeral' } },
      ];
      if (p.systemDynamic) system.push({ type: 'text', text: p.systemDynamic });
      const body: Record<string, unknown> = {
        model: p.model,
        max_tokens: p.maxTokens ?? 8192,
        system,
        messages: toAnthropicMessages(p.messages),
        stream: true,
      };
      if (p.temperature != null) body.temperature = p.temperature;
      if (p.tools?.length) {
        body.tools = p.tools.map((t, i, arr) => ({
          name: t.name,
          description: t.description,
          input_schema: t.parameters,
          ...(i === arr.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
        }));
      }
      const res = await fetch(`${process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com'}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': env.anthropicKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
        signal: p.signal,
      });
      if (!res.ok) throw new LlmHttpError(res.status, 'Anthropic', await res.text());

      let text = '';
      let stopReason = 'end_turn';
      let ended = false;
      const usage = { input: 0, output: 0 };
      const blocks = new Map<number, { kind: 'text' | 'tool'; id?: string; name?: string; json: string }>();
      for await (const ev of sseEvents(res, p.signal)) {
        let d: {
          type: string;
          index?: number;
          message?: { usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } };
          content_block?: { type: string; id?: string; name?: string };
          delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string };
          usage?: { output_tokens?: number };
          error?: { message?: string };
        };
        try {
          d = JSON.parse(ev.data);
        } catch {
          continue;
        }
        switch (d.type) {
          case 'message_start': {
            const u = d.message?.usage;
            usage.input = (u?.input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0);
            break;
          }
          case 'content_block_start':
            if (d.content_block?.type === 'tool_use') blocks.set(d.index!, { kind: 'tool', id: d.content_block.id, name: d.content_block.name, json: '' });
            else blocks.set(d.index!, { kind: 'text', json: '' });
            break;
          case 'content_block_delta':
            if (d.delta?.type === 'text_delta' && d.delta.text) {
              text += d.delta.text;
              p.onText?.(d.delta.text);
            } else if (d.delta?.type === 'input_json_delta') {
              const b = blocks.get(d.index!);
              if (b) b.json += d.delta.partial_json ?? '';
            }
            break;
          case 'message_stop':
            ended = true;
            break;
          case 'message_delta':
            if (d.delta?.stop_reason) {
              stopReason = d.delta.stop_reason;
              ended = true;
            }
            if (d.usage?.output_tokens) usage.output = d.usage.output_tokens;
            break;
          case 'error':
            throw new LlmHttpError(529, 'Anthropic', d.error?.message ?? 'stream error');
        }
      }
      // The connection dropped mid-reply: half a text or half a tool call's arguments is not a finished turn.
      if (!ended && !p.signal?.aborted) throw new LlmHttpError(502, 'Anthropic', 'the reply stream ended before the model finished');
      const toolCalls: ToolCall[] = [...blocks.values()]
        .filter((b) => b.kind === 'tool')
        .map((b) => {
          let args: Record<string, unknown> = {};
          try {
            args = b.json ? (JSON.parse(b.json) as Record<string, unknown>) : {};
          } catch {
            args = { _raw: b.json };
          }
          return { id: b.id!, name: b.name!, args };
        });
      return { text, toolCalls, stopReason, usage, provider: 'anthropic', model: p.model };
    },
  };
}
