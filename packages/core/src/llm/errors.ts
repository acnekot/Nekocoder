/**
 * LLM transport helpers: APIError, SSE parser, abort detection.
 */
import type { APIErrorInfo } from '../types.ts';

export class APIError extends Error {
  status?: number;
  type?: string;
  retryable: boolean;

  constructor(message: string, opts?: { status?: number; type?: string; retryable?: boolean }) {
    super(message);
    this.name = 'APIError';
    this.status = opts?.status;
    this.type = opts?.type;
    this.retryable = opts?.retryable ?? false;
  }

  toInfo(): APIErrorInfo {
    return { message: this.message, status: this.status, type: this.type, retryable: this.retryable };
  }
}

export function abortError(): Error {
  const err = new Error('Request aborted');
  err.name = 'AbortError';
  return err;
}

export function isAbortError(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const name = (e as { name?: string }).name;
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  const message = (e as { message?: string }).message ?? '';
  return /aborted|abort/i.test(message) && name === 'Error' && /signal/i.test(message);
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

export interface SSEEvent {
  event?: string;
  data: string;
}

/**
 * Parse a `text/event-stream` fetch Response into individual events.
 * Handles multi-line `data:` fields, comments, CRLF and chunk boundaries.
 */
export async function* parseSSE(response: Response, signal?: AbortSignal): AsyncGenerator<SSEEvent> {
  const body = response.body;
  if (!body) throw new APIError('Response has no body stream', { type: 'transport', retryable: true });
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const parseBlock = (block: string): SSEEvent | null => {
    if (!block.trim()) return null;
    let event: string | undefined;
    const dataLines: string[] = [];
    for (const rawLine of block.split(/\r?\n/)) {
      if (!rawLine || rawLine.startsWith(':')) continue;
      const colon = rawLine.indexOf(':');
      const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
      let value = colon === -1 ? '' : rawLine.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') event = value;
      else if (field === 'data') dataLines.push(value);
    }
    if (dataLines.length === 0 && !event) return null;
    return { event, data: dataLines.join('\n') };
  };

  try {
    while (true) {
      if (signal?.aborted) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        throw abortError();
      }
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // Find event boundaries: \n\n or \r\n\r\n.
      while (true) {
        const sep = findBoundary(buffer);
        if (!sep) break;
        const block = buffer.slice(0, sep.start);
        buffer = buffer.slice(sep.end);
        const ev = parseBlock(block);
        if (ev) yield ev;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const ev = parseBlock(buffer);
      if (ev) yield ev;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

function findBoundary(buf: string): { start: number; end: number } | null {
  const m = /\r?\n\r?\n/.exec(buf);
  if (!m) return null;
  return { start: m.index, end: m.index + m[0].length };
}

/** Extract a readable message from a non-2xx provider response. */
export async function apiErrorFromResponse(response: Response, provider: string): Promise<APIError> {
  let text = '';
  try {
    text = await response.text();
  } catch {
    // ignore
  }
  let message = text.slice(0, 500) || response.statusText || 'Unknown error';
  let type: string | undefined;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const err = (parsed.error ?? parsed) as Record<string, unknown>;
    if (typeof err.message === 'string') message = err.message;
    if (typeof err.type === 'string') type = err.type;
    else if (typeof err.status === 'string') type = err.status;
    else if (typeof err.code === 'string') type = err.code;
  } catch {
    // body is not JSON — keep raw text
  }
  const status = response.status;
  const retryable = status === 408 || status === 409 || status === 429 || status >= 500;
  return new APIError(`${provider} API error ${status}: ${message}`, { status, type, retryable });
}
