import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { defaultConfig } from '../src/config.ts';
import type { NekoConfig } from '../src/types.ts';

export function makeTempDir(prefix = 'neko-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: any;
}

export interface MockResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}

export type MockHandler = (req: RecordedRequest) => MockResponse | Promise<MockResponse>;

export interface MockServer {
  url: string;
  port: number;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

export async function startMockServer(handler: MockHandler): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const rec: RecordedRequest = { method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers, body, json: undefined };
    try {
      rec.json = body ? JSON.parse(body) : undefined;
    } catch {
      rec.json = undefined;
    }
    requests.push(rec);
    try {
      const out = await handler(rec);
      res.writeHead(out.status ?? 200, { 'content-type': 'application/json', ...(out.headers ?? {}) });
      res.end(out.body ?? '');
    } catch (e) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(String(e));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export function sseBody(events: Array<{ event?: string; data: string | object }>): string {
  return events
    .map((e) => `${e.event ? `event: ${e.event}\n` : ''}data: ${typeof e.data === 'string' ? e.data : JSON.stringify(e.data)}\n\n`)
    .join('');
}

export interface AnthropicStreamSpec {
  text?: string;
  thinking?: string;
  toolCalls?: Array<{ id: string; name: string; input: Record<string, unknown> }>;
  stopReason?: 'end_turn' | 'tool_use' | 'max_tokens';
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
}

/** Build an Anthropic Messages API SSE response. */
export function anthropicSSE(spec: AnthropicStreamSpec): string {
  const u = spec.usage ?? {};
  const events: Array<{ event?: string; data: string | object }> = [];
  events.push({
    event: 'message_start',
    data: {
      type: 'message_start',
      message: {
        id: 'msg_mock',
        type: 'message',
        role: 'assistant',
        model: 'mock',
        content: [],
        usage: {
          input_tokens: u.input ?? 100,
          output_tokens: 0,
          cache_read_input_tokens: u.cacheRead ?? 0,
          cache_creation_input_tokens: u.cacheWrite ?? 0,
        },
      },
    },
  });
  let index = 0;
  if (spec.thinking) {
    events.push({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } } });
    events.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: spec.thinking } } });
    events.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'sig_mock' } } });
    events.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index } });
    index++;
  }
  if (spec.text !== undefined) {
    events.push({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'text', text: '' } } });
    // split into chunks to exercise delta assembly
    const mid = Math.ceil(spec.text.length / 2);
    for (const piece of [spec.text.slice(0, mid), spec.text.slice(mid)]) {
      if (piece) events.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'text_delta', text: piece } } });
    }
    events.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index } });
    index++;
  }
  for (const tc of spec.toolCalls ?? []) {
    events.push({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'tool_use', id: tc.id, name: tc.name, input: {} } } });
    const json = JSON.stringify(tc.input);
    const mid = Math.ceil(json.length / 2);
    for (const piece of [json.slice(0, mid), json.slice(mid)]) {
      if (piece) events.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: piece } } });
    }
    events.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index } });
    index++;
  }
  const stopReason = spec.stopReason ?? (spec.toolCalls && spec.toolCalls.length ? 'tool_use' : 'end_turn');
  events.push({ event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: u.output ?? 20 } } });
  events.push({ event: 'message_stop', data: { type: 'message_stop' } });
  return sseBody(events);
}

export function anthropicResponse(spec: AnthropicStreamSpec): MockResponse {
  return { status: 200, headers: { 'content-type': 'text/event-stream' }, body: anthropicSSE(spec) };
}

/** Build an OpenAI chat.completions SSE response. */
export function openaiSSE(spec: { text?: string; reasoning?: string; toolCalls?: Array<{ id: string; name: string; arguments: string }>; finish?: string; usage?: { prompt: number; completion: number; cached?: number } }): string {
  const events: Array<{ data: string | object }> = [];
  const base = { id: 'chatcmpl-mock', object: 'chat.completion.chunk', model: 'mock' };
  const mk = (delta: Record<string, unknown>, finish: string | null = null) => ({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] });
  if (spec.reasoning) events.push({ data: mk({ role: 'assistant', reasoning_content: spec.reasoning }) });
  events.push({ data: mk({ role: 'assistant', content: '' }) });
  if (spec.text) {
    const mid = Math.ceil(spec.text.length / 2);
    for (const piece of [spec.text.slice(0, mid), spec.text.slice(mid)]) if (piece) events.push({ data: mk({ content: piece }) });
  }
  (spec.toolCalls ?? []).forEach((tc, i) => {
    const mid = Math.ceil(tc.arguments.length / 2);
    events.push({ data: mk({ tool_calls: [{ index: i, id: tc.id, type: 'function', function: { name: tc.name, arguments: '' } }] }) });
    for (const piece of [tc.arguments.slice(0, mid), tc.arguments.slice(mid)]) if (piece) events.push({ data: mk({ tool_calls: [{ index: i, function: { arguments: piece } }] }) });
  });
  events.push({ data: mk({}, spec.finish ?? (spec.toolCalls?.length ? 'tool_calls' : 'stop')) });
  if (spec.usage) {
    events.push({ data: { ...base, choices: [], usage: { prompt_tokens: spec.usage.prompt, completion_tokens: spec.usage.completion, prompt_tokens_details: { cached_tokens: spec.usage.cached ?? 0 } } } });
  }
  events.push({ data: '[DONE]' });
  return sseBody(events);
}

export function openaiResponse(spec: Parameters<typeof openaiSSE>[0]): MockResponse {
  return { status: 200, headers: { 'content-type': 'text/event-stream' }, body: openaiSSE(spec) };
}

/** Build a Gemini streamGenerateContent SSE response. */
export function geminiSSE(spec: { text?: string; functionCalls?: Array<{ name: string; args: Record<string, unknown> }>; finish?: string; usage?: { prompt: number; candidates: number; cached?: number } }): string {
  const events: Array<{ data: object }> = [];
  const parts: Record<string, unknown>[] = [];
  if (spec.text !== undefined) parts.push({ text: spec.text });
  for (const fc of spec.functionCalls ?? []) parts.push({ functionCall: { name: fc.name, args: fc.args } });
  const usageMetadata = spec.usage
    ? { promptTokenCount: spec.usage.prompt, candidatesTokenCount: spec.usage.candidates, cachedContentTokenCount: spec.usage.cached ?? 0 }
    : undefined;
  if (parts.length === 0) parts.push({ text: '' });
  events.push({ data: { candidates: [{ content: { role: 'model', parts }, finishReason: spec.finish ?? (spec.functionCalls?.length ? 'STOP' : 'STOP') }], ...(usageMetadata ? { usageMetadata } : {}) } });
  return sseBody(events);
}

export function geminiResponse(spec: Parameters<typeof geminiSSE>[0]): MockResponse {
  return { status: 200, headers: { 'content-type': 'text/event-stream' }, body: geminiSSE(spec) };
}

/** Create a config with a mock anthropic-compatible provider pointing at `baseUrl`. */
export function mockConfig(configDir: string, baseUrl: string, overrides: Partial<NekoConfig> = {}): NekoConfig {
  const base = defaultConfig(configDir);
  const { models, providers, context: ctxOver, permissions, ...rest } = overrides;
  const cfg: NekoConfig = {
    ...base,
    ...rest,
    defaultModel: rest.defaultModel ?? 'mock',
    models: {
      mock: {
        provider: 'mock',
        model: 'mock-model',
        maxTokens: 2048,
        contextWindow: 100_000,
        pricing: { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75 },
      },
      ...(models ?? {}),
    },
    providers: {
      ...base.providers,
      mock: { type: 'anthropic', baseUrl, apiKey: 'test-key' },
      ...(providers ?? {}),
    },
    context: { ...base.context, ...(ctxOver ?? {}) },
    permissions: { ...base.permissions, ...(permissions ?? {}) },
  };
  cfg.configDir = configDir;
  return cfg;
}
