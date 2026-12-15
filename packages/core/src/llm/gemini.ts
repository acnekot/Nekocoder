/**
 * Google Gemini generateContent streaming adapter (SSE via alt=sse).
 */
import type { ContentBlock, LLMRequest, Message, ResolvedModel, StopReason, StreamEvent, Usage } from '../types.ts';
import { APIError, abortError, apiErrorFromResponse, isAbortError, parseSSE } from './errors.ts';
import type { LLMProvider } from './provider.ts';

export function normalizeGeminiUsage(raw: Record<string, unknown> | undefined | null): Usage {
  const r = raw ?? {};
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const prompt = num(r.promptTokenCount);
  const cached = num(r.cachedContentTokenCount);
  const candidates = num(r.candidatesTokenCount);
  const thoughts = num(r.thoughtsTokenCount);
  return {
    inputTokens: Math.max(0, prompt - cached),
    outputTokens: candidates + thoughts,
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
  };
}

/** Strip JSON-schema keywords Gemini's OpenAPI-subset schema rejects. */
export function cleanGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(cleanGeminiSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const src = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const drop = new Set(['additionalProperties', '$schema', 'default', 'examples', 'exclusiveMinimum', 'exclusiveMaximum', 'const', 'patternProperties', 'unevaluatedProperties']);
  for (const [k, v] of Object.entries(src)) {
    if (drop.has(k)) continue;
    if (k === 'type' && Array.isArray(v)) {
      const first = v.find((t) => t !== 'null');
      out.type = first ?? 'string';
      if (v.includes('null')) out.nullable = true;
      continue;
    }
    if (k === 'properties' && v && typeof v === 'object') {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) props[pk] = cleanGeminiSchema(pv);
      out.properties = props;
      continue;
    }
    if (k === 'items') {
      out.items = cleanGeminiSchema(v);
      continue;
    }
    if (k === 'anyOf' || k === 'oneOf') {
      out[k] = (v as unknown[]).map(cleanGeminiSchema);
      continue;
    }
    out[k] = v;
  }
  return out;
}

export function toGeminiContents(messages: Message[]): { role: 'user' | 'model'; parts: Record<string, unknown>[] }[] {
  const out: { role: 'user' | 'model'; parts: Record<string, unknown>[] }[] = [];
  const toolNames = new Map<string, string>();

  for (const m of messages) {
    const role: 'user' | 'model' = m.role === 'assistant' ? 'model' : 'user';
    const parts: Record<string, unknown>[] = [];

    if (m.role === 'assistant') {
      for (const b of m.content) {
        if (b.type === 'text' && b.text && b.text.trim()) parts.push({ text: b.text });
        else if (b.type === 'tool_use') {
          toolNames.set(b.id, b.name);
          parts.push({ functionCall: { name: b.name, args: b.input ?? {} } });
        }
      }
    } else {
      for (const b of m.content) {
        if (b.type === 'text' && b.text && b.text.trim()) parts.push({ text: b.text });
        else if (b.type === 'image' && b.dataBase64) {
          parts.push({ inlineData: { mimeType: b.mediaType, data: b.dataBase64 } });
        } else if (b.type === 'tool_result') {
          const name = toolNames.get(b.toolUseId) ?? 'unknown';
          let resultText = '';
          if (typeof b.content === 'string') resultText = b.content;
          else {
            const pieces: string[] = [];
            for (const ib of b.content) {
              if (ib.type === 'text') pieces.push(ib.text);
              else if (ib.type === 'image' && ib.dataBase64) {
                // Keep function responses text-only; attach images as follow-up inline parts.
                pieces.push('[screenshot attached below]');
              }
            }
            resultText = pieces.join('\n');
          }
          parts.push({
            functionResponse: {
              name,
              response: b.isError ? { error: resultText || 'error' } : { result: resultText || '(empty)' },
            },
          });
          if (Array.isArray(b.content)) {
            for (const ib of b.content) {
              if (ib.type === 'image' && ib.dataBase64) parts.push({ inlineData: { mimeType: ib.mediaType, data: ib.dataBase64 } });
            }
          }
        }
      }
    }

    if (!parts.length) continue;
    const last = out[out.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else out.push({ role, parts });
  }

  if (out.length && out[0].role === 'model') {
    out.unshift({ role: 'user', parts: [{ text: '(continue)' }] });
  }
  return out;
}

export function buildGeminiRequest(resolved: ResolvedModel, req: LLMRequest): Record<string, unknown> {
  const systemText = req.system
    .map((s) => s.text)
    .filter((t) => t && t.trim())
    .join('\n\n');
  const body: Record<string, unknown> = {
    contents: toGeminiContents(req.messages),
    generationConfig: {
      maxOutputTokens: req.maxTokens ?? resolved.maxTokens,
      ...(typeof req.temperature === 'number' ? { temperature: req.temperature } : {}),
    },
  };
  if (systemText) body.systemInstruction = { parts: [{ text: systemText }] };
  if (req.tools.length) {
    body.tools = [
      {
        functionDeclarations: req.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: cleanGeminiSchema(t.inputSchema),
        })),
      },
    ];
  }
  if (resolved.extra?.extraBody) Object.assign(body, resolved.extra.extraBody);
  return body;
}

function mapGeminiFinish(raw: string | undefined, hasTools: boolean): StopReason {
  switch (raw) {
    case 'STOP':
      return hasTools ? 'tool_use' : 'end_turn';
    case 'MAX_TOKENS':
      return 'max_tokens';
    case 'SAFETY':
    case 'RECITATION':
    case 'PROHIBITED_CONTENT':
    case 'BLOCKLIST':
      return 'refusal';
    case undefined:
      return hasTools ? 'tool_use' : 'end_turn';
    default:
      return raw;
  }
}

export class GeminiProvider implements LLMProvider {
  readonly type = 'gemini';
  private fetchImpl: typeof fetch;
  private callCounter = 0;

  constructor(fetchImpl: typeof fetch = fetch) {
    this.fetchImpl = fetchImpl;
  }

  async *stream(req: LLMRequest, resolved: ResolvedModel, opts?: { signal?: AbortSignal }): AsyncGenerator<StreamEvent> {
    const signal = opts?.signal ?? req.signal;
    const base = (resolved.baseUrl || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
    const url = `${base}/v1beta/models/${encodeURIComponent(resolved.model)}:streamGenerateContent?alt=sse`;
    const body = buildGeminiRequest(resolved, req);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(resolved.apiKey ? { 'x-goog-api-key': resolved.apiKey } : {}),
      ...(resolved.provider.headers ?? {}),
    };

    let response: Response;
    try {
      response = await this.fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal });
    } catch (e) {
      if (isAbortError(e) || signal?.aborted) throw abortError();
      throw new APIError(`Gemini request failed: ${(e as Error)?.message ?? String(e)}`, { type: 'transport', retryable: true });
    }
    if (!response.ok) throw await apiErrorFromResponse(response, 'Gemini');

    let text = '';
    const toolBlocks: ContentBlock[] = [];
    let usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let finishReason: string | undefined;
    let toolIndex = 0;

    for await (const ev of parseSSE(response, signal)) {
      const raw = ev.data.trim();
      if (!raw || raw === '[DONE]') continue;
      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (chunk.error) {
        const err = chunk.error as Record<string, unknown>;
        throw new APIError(String(err.message ?? 'Gemini stream error'), {
          status: typeof err.code === 'number' ? err.code : undefined,
          type: typeof err.status === 'string' ? err.status : 'api_error',
          retryable: typeof err.code === 'number' && (err.code === 429 || err.code >= 500),
        });
      }
      const um = chunk.usageMetadata as Record<string, unknown> | undefined;
      if (um) {
        usage = normalizeGeminiUsage(um);
        yield { type: 'usage', usage: { ...usage } };
      }
      const candidates = chunk.candidates as Record<string, unknown>[] | undefined;
      const cand = candidates?.[0];
      if (!cand) continue;
      if (typeof cand.finishReason === 'string' && cand.finishReason !== 'FINISH_REASON_UNSPECIFIED') {
        finishReason = cand.finishReason;
      }
      const content = cand.content as Record<string, unknown> | undefined;
      const parts = content?.parts as Record<string, unknown>[] | undefined;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (typeof part.text === 'string' && !part.thought) {
          if (part.text) {
            text += part.text;
            yield { type: 'text_delta', text: part.text };
          }
        } else if (part.functionCall) {
          const fc = part.functionCall as Record<string, unknown>;
          const name = String(fc.name ?? 'unknown');
          const input = fc.args && typeof fc.args === 'object' ? (fc.args as Record<string, unknown>) : {};
          const index = toolIndex++;
          const id = `gemini_call_${Date.now().toString(36)}_${index}_${++this.callCounter}`;
          yield { type: 'tool_call_start', index, id, name };
          yield { type: 'tool_call_delta', index, argumentsDelta: JSON.stringify(input) };
          yield { type: 'tool_call_end', index, id, name, input };
          toolBlocks.push({ type: 'tool_use', id, name, input });
        }
      }
    }

    const stopReason = mapGeminiFinish(finishReason, toolBlocks.length > 0);
    const content: ContentBlock[] = [];
    if (text || toolBlocks.length === 0) content.push({ type: 'text', text });
    content.push(...toolBlocks);
    const message: Message = { role: 'assistant', content };
    yield { type: 'done', stopReason, message, usage };
  }
}
