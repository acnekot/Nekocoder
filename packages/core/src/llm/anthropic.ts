/**
 * Anthropic Messages API streaming adapter with prompt-cache breakpoints.
 *  - L1/L3 system sections → system blocks (cache_control on L3, breakpoint B2)
 *  - tool schemas → tools (cache_control on the last tool, breakpoint B1)
 *  - sliding breakpoint B3 on the last non-reminder history message
 */
import type { ContentBlock, LLMRequest, Message, ResolvedModel, StopReason, StreamEvent, Usage } from '../types.ts';
import { APIError, abortError, apiErrorFromResponse, isAbortError, parseSSE } from './errors.ts';
import type { LLMProvider } from './provider.ts';

export const ANTHROPIC_VERSION = '2023-06-01';

export function normalizeAnthropicUsage(raw: Record<string, unknown> | undefined | null): Usage {
  const r = raw ?? {};
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    inputTokens: num(r.input_tokens),
    outputTokens: num(r.output_tokens),
    cacheReadTokens: num(r.cache_read_input_tokens),
    cacheWriteTokens: num(r.cache_creation_input_tokens),
  };
}

function mapStopReason(raw: string | undefined | null): StopReason {
  switch (raw) {
    case 'end_turn':
      return 'end_turn';
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
      return 'max_tokens';
    case 'stop_sequence':
      return 'stop_sequence';
    case 'refusal':
      return 'refusal';
    case 'pause_turn':
      return 'pause_turn';
    default:
      return raw || 'end_turn';
  }
}

export function toAnthropicMessages(messages: Message[]): { role: 'user' | 'assistant'; content: Record<string, unknown>[] }[] {
  const out: { role: 'user' | 'assistant'; content: Record<string, unknown>[] }[] = [];
  // B3 sliding breakpoint: last history message that is not an ephemeral reminder.
  let breakpointMsgIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].meta?.kind !== 'reminder') {
      breakpointMsgIndex = i;
      break;
    }
  }

  for (let mi = 0; mi < messages.length; mi++) {
    const m = messages[mi];
    const blocks: Record<string, unknown>[] = [];
    for (const b of m.content) {
      switch (b.type) {
        case 'text':
          if (b.text && b.text.trim()) blocks.push({ type: 'text', text: b.text });
          break;
        case 'thinking':
          // Only signed thinking blocks can be replayed to Anthropic.
          if (b.signature) blocks.push({ type: 'thinking', thinking: b.thinking, signature: b.signature });
          break;
        case 'image':
          if (b.dataBase64) {
            blocks.push({ type: 'image', source: { type: 'base64', media_type: b.mediaType, data: b.dataBase64 } });
          }
          break;
        case 'tool_use':
          blocks.push({ type: 'tool_use', id: b.id, name: b.name, input: b.input ?? {} });
          break;
        case 'tool_result': {
          let content: unknown;
          if (typeof b.content === 'string') {
            content = b.content.length ? b.content : '(empty)';
          } else {
            const inner: Record<string, unknown>[] = [];
            for (const ib of b.content) {
              if (ib.type === 'text' && ib.text && ib.text.trim()) inner.push({ type: 'text', text: ib.text });
              else if (ib.type === 'image' && ib.dataBase64) {
                inner.push({ type: 'image', source: { type: 'base64', media_type: ib.mediaType, data: ib.dataBase64 } });
              }
            }
            content = inner.length ? inner : '(empty)';
          }
          const tr: Record<string, unknown> = { type: 'tool_result', tool_use_id: b.toolUseId, content };
          if (b.isError) tr.is_error = true;
          blocks.push(tr);
          break;
        }
      }
    }
    if (!blocks.length) continue;
    if (mi === breakpointMsgIndex) {
      const last = blocks[blocks.length - 1];
      if (['text', 'image', 'tool_use', 'tool_result'].includes(String(last.type))) {
        last.cache_control = { type: 'ephemeral' };
      }
    }
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role) prev.content.push(...blocks);
    else out.push({ role: m.role, content: blocks });
  }
  if (out.length && out[0].role === 'assistant') {
    out.unshift({ role: 'user', content: [{ type: 'text', text: '(continue)' }] });
  }
  return out;
}

export function buildAnthropicRequest(resolved: ResolvedModel, req: LLMRequest): Record<string, unknown> {
  const system = req.system
    .filter((s) => s.text && s.text.trim())
    .map((s) => ({
      type: 'text',
      text: s.text,
      ...(s.cacheBreakpoint ? { cache_control: { type: 'ephemeral' } } : {}),
    }));
  const body: Record<string, unknown> = {
    model: resolved.model,
    max_tokens: req.maxTokens ?? resolved.maxTokens,
    stream: true,
    messages: toAnthropicMessages(req.messages),
  };
  if (system.length) body.system = system;
  if (req.tools.length) {
    body.tools = req.tools.map((t, i) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
      ...(i === req.tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
    }));
  }
  if (typeof req.temperature === 'number') body.temperature = req.temperature;
  if (resolved.extra?.extraBody) Object.assign(body, resolved.extra.extraBody);
  return body;
}

interface BlockState {
  type: string;
  text?: string;
  thinking?: string;
  signature?: string;
  id?: string;
  name?: string;
  inputJson?: string;
}

/**
 * Resolve the Messages endpoint from a provider base URL. Accepts bare hosts
 * ("https://api.anthropic.com"), versioned gateways ("http://127.0.0.1:3425/v1")
 * and full endpoints (".../v1/messages").
 */
export function anthropicMessagesUrl(baseUrl?: string): string {
  const base = (baseUrl || 'https://api.anthropic.com').trim().replace(/\/+$/, '');
  if (/\/messages$/.test(base)) return base;
  if (/\/v1$/.test(base)) return `${base}/messages`;
  return `${base}/v1/messages`;
}

export class AnthropicProvider implements LLMProvider {
  readonly type = 'anthropic';
  private fetchImpl: typeof fetch;

  constructor(fetchImpl: typeof fetch = fetch) {
    this.fetchImpl = fetchImpl;
  }

  async *stream(req: LLMRequest, resolved: ResolvedModel, opts?: { signal?: AbortSignal }): AsyncGenerator<StreamEvent> {
    const signal = opts?.signal ?? req.signal;
    const url = anthropicMessagesUrl(resolved.baseUrl);
    const body = buildAnthropicRequest(resolved, req);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'anthropic-version': ANTHROPIC_VERSION,
      ...(resolved.apiKey ? { 'x-api-key': resolved.apiKey } : {}),
      ...(resolved.provider.headers ?? {}),
    };

    let response: Response;
    try {
      response = await this.fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal });
    } catch (e) {
      if (isAbortError(e) || signal?.aborted) throw abortError();
      throw new APIError(`Anthropic request failed: ${(e as Error)?.message ?? String(e)}`, { type: 'transport', retryable: true });
    }
    if (!response.ok) throw await apiErrorFromResponse(response, 'Anthropic');

    const blocks: (BlockState | undefined)[] = [];
    const emitted: (ContentBlock | undefined)[] = [];
    let usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let stopReason: StopReason = 'end_turn';

    for await (const ev of parseSSE(response, signal)) {
      if (!ev.data || ev.data === '[DONE]') continue;
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      const type = String(data.type ?? ev.event ?? '');
      switch (type) {
        case 'message_start': {
          const msg = data.message as Record<string, unknown> | undefined;
          const u = msg?.usage as Record<string, unknown> | undefined;
          if (u) {
            usage = { ...usage, ...normalizeAnthropicUsage(u) };
            yield { type: 'usage', usage: { ...usage } };
          }
          break;
        }
        case 'content_block_start': {
          const index = Number(data.index ?? 0);
          const cb = (data.content_block ?? {}) as Record<string, unknown>;
          const cbType = String(cb.type ?? '');
          if (cbType === 'text') {
            blocks[index] = { type: 'text', text: String(cb.text ?? '') };
          } else if (cbType === 'thinking' || cbType === 'redacted_thinking') {
            blocks[index] = { type: 'thinking', thinking: String(cb.thinking ?? ''), signature: cb.signature ? String(cb.signature) : undefined };
          } else if (cbType === 'tool_use') {
            const id = String(cb.id ?? `toolu_${index}`);
            const name = String(cb.name ?? '');
            blocks[index] = { type: 'tool_use', id, name, inputJson: '' };
            yield { type: 'tool_call_start', index, id, name };
          }
          break;
        }
        case 'content_block_delta': {
          const index = Number(data.index ?? 0);
          const st = blocks[index];
          const delta = (data.delta ?? {}) as Record<string, unknown>;
          const dType = String(delta.type ?? '');
          if (!st) break;
          if (dType === 'text_delta') {
            const text = String(delta.text ?? '');
            st.text = (st.text ?? '') + text;
            if (text) yield { type: 'text_delta', text };
          } else if (dType === 'thinking_delta') {
            const text = String(delta.thinking ?? '');
            st.thinking = (st.thinking ?? '') + text;
            if (text) yield { type: 'thinking_delta', text };
          } else if (dType === 'signature_delta') {
            st.signature = (st.signature ?? '') + String(delta.signature ?? '');
          } else if (dType === 'input_json_delta') {
            const part = String(delta.partial_json ?? '');
            st.inputJson = (st.inputJson ?? '') + part;
            if (part) yield { type: 'tool_call_delta', index, argumentsDelta: part };
          }
          break;
        }
        case 'content_block_stop': {
          const index = Number(data.index ?? 0);
          const st = blocks[index];
          if (!st) break;
          if (st.type === 'text') {
            emitted[index] = { type: 'text', text: st.text ?? '' };
          } else if (st.type === 'thinking') {
            emitted[index] = st.signature
              ? { type: 'thinking', thinking: st.thinking ?? '', signature: st.signature }
              : { type: 'thinking', thinking: st.thinking ?? '' };
          } else if (st.type === 'tool_use') {
            let input: Record<string, unknown> = {};
            const raw = (st.inputJson ?? '').trim();
            if (raw) {
              try {
                const parsed = JSON.parse(raw);
                input = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
              } catch {
                input = {};
              }
            }
            emitted[index] = { type: 'tool_use', id: st.id!, name: st.name!, input };
            yield { type: 'tool_call_end', index, id: st.id!, name: st.name!, input };
          }
          break;
        }
        case 'message_delta': {
          const delta = (data.delta ?? {}) as Record<string, unknown>;
          if (typeof delta.stop_reason === 'string') stopReason = mapStopReason(delta.stop_reason);
          const u = data.usage as Record<string, unknown> | undefined;
          if (u) {
            if (typeof u.output_tokens === 'number') usage.outputTokens = u.output_tokens;
            if (typeof u.input_tokens === 'number') usage.inputTokens = u.input_tokens;
            if (typeof u.cache_read_input_tokens === 'number') usage.cacheReadTokens = u.cache_read_input_tokens;
            if (typeof u.cache_creation_input_tokens === 'number') usage.cacheWriteTokens = u.cache_creation_input_tokens;
            yield { type: 'usage', usage: { ...usage } };
          }
          break;
        }
        case 'message_stop':
          break;
        case 'error': {
          const err = (data.error ?? {}) as Record<string, unknown>;
          const errType = String(err.type ?? 'api_error');
          throw new APIError(String(err.message ?? 'Anthropic stream error'), {
            type: errType,
            retryable: errType === 'overloaded_error' || errType === 'api_error' || errType === 'rate_limit_error',
          });
        }
        default:
          break;
      }
    }

    const content = emitted.filter((b): b is ContentBlock => Boolean(b));
    if (content.some((b) => b.type === 'tool_use') && stopReason !== 'tool_use' && stopReason !== 'max_tokens') {
      stopReason = 'tool_use';
    }
    const message: Message = {
      role: 'assistant',
      content: content.length ? content : [{ type: 'text', text: '' }],
    };
    yield { type: 'done', stopReason, message, usage };
  }
}
