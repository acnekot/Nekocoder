/**
 * OpenAI Chat Completions streaming adapter (also works with any
 * OpenAI-compatible relay). Normalizes usage so `inputTokens` excludes
 * cached tokens.
 */
import type { ContentBlock, LLMRequest, Message, ResolvedModel, StopReason, StreamEvent, Usage } from '../types.ts';
import { APIError, abortError, apiErrorFromResponse, isAbortError, parseSSE } from './errors.ts';
import type { LLMProvider } from './provider.ts';

export function normalizeOpenAIUsage(raw: Record<string, unknown> | undefined | null): Usage {
  const r = raw ?? {};
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const prompt = num(r.prompt_tokens);
  const details = (r.prompt_tokens_details ?? {}) as Record<string, unknown>;
  const cached = num(details.cached_tokens);
  const completion = num(r.completion_tokens);
  return {
    inputTokens: Math.max(0, prompt - cached),
    outputTokens: completion,
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
  };
}

export function toOpenAIMessages(systemText: string, messages: Message[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  if (systemText.trim()) out.push({ role: 'system', content: systemText });

  for (const m of messages) {
    if (m.role === 'assistant') {
      const texts: string[] = [];
      const toolCalls: Record<string, unknown>[] = [];
      for (const b of m.content) {
        if (b.type === 'text' && b.text) texts.push(b.text);
        else if (b.type === 'tool_use') {
          toolCalls.push({
            id: b.id,
            type: 'function',
            function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
          });
        }
      }
      const msg: Record<string, unknown> = { role: 'assistant', content: texts.join('') || null };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      if (texts.join('') || toolCalls.length) out.push(msg);
      continue;
    }

    // user message
    const toolMessages: Record<string, unknown>[] = [];
    const parts: Record<string, unknown>[] = [];
    const extraToolImages: Record<string, unknown>[] = [];

    for (const b of m.content) {
      if (b.type === 'tool_result') {
        let text = '';
        if (typeof b.content === 'string') text = b.content;
        else {
          const pieces: string[] = [];
          for (const ib of b.content) {
            if (ib.type === 'text') pieces.push(ib.text);
            else if (ib.type === 'image' && ib.dataBase64) {
              extraToolImages.push({ type: 'image_url', image_url: { url: `data:${ib.mediaType};base64,${ib.dataBase64}` } });
            }
          }
          text = pieces.join('\n');
        }
        toolMessages.push({ role: 'tool', tool_call_id: b.toolUseId, content: text.length ? text : '(empty)' });
      } else if (b.type === 'text' && b.text && b.text.trim()) {
        parts.push({ type: 'text', text: b.text });
      } else if (b.type === 'image' && b.dataBase64) {
        parts.push({ type: 'image_url', image_url: { url: `data:${b.mediaType};base64,${b.dataBase64}` } });
      }
    }

    out.push(...toolMessages);
    const allParts = [...parts, ...extraToolImages];
    if (allParts.length) {
      const textOnly = allParts.every((p) => p.type === 'text');
      out.push({
        role: 'user',
        content: textOnly ? allParts.map((p) => String(p.text)).join('\n') : allParts,
      });
    }
  }
  return out;
}

export function buildOpenAIRequest(resolved: ResolvedModel, req: LLMRequest): Record<string, unknown> {
  const systemText = req.system
    .map((s) => s.text)
    .filter((t) => t && t.trim())
    .join('\n\n');
  const body: Record<string, unknown> = {
    model: resolved.model,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: req.maxTokens ?? resolved.maxTokens,
    messages: toOpenAIMessages(systemText, req.messages),
  };
  if (req.tools.length) {
    body.tools = req.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }));
    body.tool_choice = 'auto';
  }
  if (typeof req.temperature === 'number') body.temperature = req.temperature;
  if (resolved.extra?.extraBody) {
    Object.assign(body, resolved.extra.extraBody);
    // Reasoning models reject `max_tokens` when `max_completion_tokens` is supplied.
    if ('max_completion_tokens' in body) delete body.max_tokens;
  }
  return body;
}

function mapFinishReason(raw: string | null | undefined, hasToolCalls: boolean): StopReason {
  switch (raw) {
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'stop':
      return hasToolCalls ? 'tool_use' : 'end_turn';
    case 'length':
      return 'max_tokens';
    case 'content_filter':
      return 'refusal';
    case null:
    case undefined:
      return hasToolCalls ? 'tool_use' : 'end_turn';
    default:
      return raw;
  }
}

interface ToolState {
  id: string;
  name: string;
  args: string;
  started: boolean;
}

export class OpenAIProvider implements LLMProvider {
  readonly type = 'openai';
  private fetchImpl: typeof fetch;

  constructor(fetchImpl: typeof fetch = fetch) {
    this.fetchImpl = fetchImpl;
  }

  async *stream(req: LLMRequest, resolved: ResolvedModel, opts?: { signal?: AbortSignal }): AsyncGenerator<StreamEvent> {
    const signal = opts?.signal ?? req.signal;
    const base = (resolved.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const url = `${base}/chat/completions`;
    const body = buildOpenAIRequest(resolved, req);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(resolved.apiKey ? { authorization: `Bearer ${resolved.apiKey}` } : {}),
      ...(resolved.provider.headers ?? {}),
    };

    let response: Response;
    try {
      response = await this.fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal });
    } catch (e) {
      if (isAbortError(e) || signal?.aborted) throw abortError();
      throw new APIError(`OpenAI request failed: ${(e as Error)?.message ?? String(e)}`, { type: 'transport', retryable: true });
    }
    if (!response.ok) throw await apiErrorFromResponse(response, 'OpenAI');

    let text = '';
    let reasoning = '';
    let usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let finishReason: string | null = null;
    const tools = new Map<number, ToolState>();
    const contentType = (response.headers.get('content-type') || '').toLowerCase();

    const handleChunk = (chunk: Record<string, unknown>): StreamEvent[] => {
      const events: StreamEvent[] = [];
      const u = chunk.usage as Record<string, unknown> | undefined;
      if (u) {
        usage = normalizeOpenAIUsage(u);
        events.push({ type: 'usage', usage: { ...usage } });
      }
      const choices = chunk.choices as Record<string, unknown>[] | undefined;
      const choice = choices?.[0];
      if (!choice) return events;
      const delta = (choice.delta ?? choice.message ?? {}) as Record<string, unknown>;
      const content = delta.content;
      if (typeof content === 'string' && content) {
        text += content;
        events.push({ type: 'text_delta', text: content });
      }
      const rc = delta.reasoning_content ?? delta.reasoning;
      if (typeof rc === 'string' && rc) {
        reasoning += rc;
        events.push({ type: 'thinking_delta', text: rc });
      }
      const tcs = delta.tool_calls as Record<string, unknown>[] | undefined;
      if (Array.isArray(tcs)) {
        for (const tc of tcs) {
          const index = typeof tc.index === 'number' ? tc.index : 0;
          let st = tools.get(index);
          if (!st) {
            st = { id: '', name: '', args: '', started: false };
            tools.set(index, st);
          }
          if (typeof tc.id === 'string' && tc.id) st.id = tc.id;
          const fn = (tc.function ?? {}) as Record<string, unknown>;
          if (typeof fn.name === 'string' && fn.name) st.name += fn.name;
          if (!st.started && st.name) {
            if (!st.id) st.id = `call_${index}`;
            st.started = true;
            events.push({ type: 'tool_call_start', index, id: st.id, name: st.name });
          }
          if (typeof fn.arguments === 'string' && fn.arguments) {
            st.args += fn.arguments;
            events.push({ type: 'tool_call_delta', index, argumentsDelta: fn.arguments });
          }
        }
      }
      if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
      return events;
    };

    if (contentType.includes('application/json')) {
      // Server ignored streaming and returned a single JSON completion.
      const json = (await response.json()) as Record<string, unknown>;
      for (const ev of handleChunk(json)) yield ev;
    } else {
      for await (const ev of parseSSE(response, signal)) {
        const data = ev.data.trim();
        if (!data) continue;
        if (data === '[DONE]') break;
        let chunk: Record<string, unknown>;
        try {
          chunk = JSON.parse(data) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (chunk.error) {
          const err = chunk.error as Record<string, unknown>;
          throw new APIError(String(err.message ?? 'OpenAI stream error'), { type: typeof err.type === 'string' ? err.type : 'api_error', retryable: true });
        }
        for (const out of handleChunk(chunk)) yield out;
      }
    }

    // Finalize tool calls.
    const sorted = [...tools.entries()].sort((a, b) => a[0] - b[0]);
    const toolBlocks: ContentBlock[] = [];
    for (const [index, st] of sorted) {
      let input: Record<string, unknown> = {};
      const rawArgs = st.args.trim();
      if (rawArgs) {
        try {
          const parsed = JSON.parse(rawArgs);
          input = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
        } catch {
          input = {};
        }
      }
      if (!st.started) {
        if (!st.id) st.id = `call_${index}`;
        yield { type: 'tool_call_start', index, id: st.id, name: st.name || 'unknown' };
      }
      yield { type: 'tool_call_end', index, id: st.id, name: st.name || 'unknown', input };
      toolBlocks.push({ type: 'tool_use', id: st.id, name: st.name || 'unknown', input });
    }

    const content: ContentBlock[] = [];
    if (reasoning) content.push({ type: 'thinking', thinking: reasoning });
    if (text || toolBlocks.length === 0) content.push({ type: 'text', text });
    content.push(...toolBlocks);

    const stopReason = mapFinishReason(finishReason, toolBlocks.length > 0);
    const message: Message = { role: 'assistant', content };
    yield { type: 'done', stopReason, message, usage };
  }
}
