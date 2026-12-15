/**
 * Unified LLM Gateway: alias resolution, provider dispatch, retry with
 * exponential backoff (only before any output was emitted), streaming.
 */
import type { CompletionResult, LLMRequest, NekoConfig, ResolvedModel, StreamEvent } from '../types.ts';
import { DEFAULT_PROVIDER_BASE_URLS, resolveApiKey } from '../config.ts';
import { resolvePricing } from '../session/cost.ts';
import { APIError, abortError, isAbortError } from './errors.ts';
import type { LLMProvider } from './provider.ts';
import { AnthropicProvider } from './anthropic.ts';
import { OpenAIProvider } from './openai.ts';
import { GeminiProvider } from './gemini.ts';

export type { LLMProvider } from './provider.ts';
export { AnthropicProvider } from './anthropic.ts';
export { OpenAIProvider } from './openai.ts';
export { GeminiProvider } from './gemini.ts';

export interface LLMGatewayOptions {
  config: NekoConfig;
  fetchImpl?: typeof fetch;
  maxRetries?: number;
  retryDelayMs?: number;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}

export class LLMGateway {
  readonly config: NekoConfig;
  private fetchImpl: typeof fetch;
  private maxRetries: number;
  private retryDelayMs: number;
  private providers = new Map<string, LLMProvider>();

  constructor(opts: LLMGatewayOptions) {
    this.config = opts.config;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.maxRetries = opts.maxRetries ?? 2;
    this.retryDelayMs = opts.retryDelayMs ?? 600;
    this.providers.set('anthropic', new AnthropicProvider(this.fetchImpl));
    this.providers.set('openai', new OpenAIProvider(this.fetchImpl));
    this.providers.set('gemini', new GeminiProvider(this.fetchImpl));
  }

  registerProvider(type: string, provider: LLMProvider): void {
    this.providers.set(type, provider);
  }

  listModels(): string[] {
    return Object.keys(this.config.models);
  }

  resolveModel(alias?: string): ResolvedModel {
    const a = alias && alias.trim() ? alias.trim() : this.config.defaultModel;
    const m = this.config.models[a];
    if (!m) {
      throw new Error(`Unknown model alias "${a}". Available models: ${Object.keys(this.config.models).join(', ')}`);
    }
    const provider = this.config.providers[m.provider];
    if (!provider) {
      throw new Error(`Model "${a}" references unknown provider "${m.provider}".`);
    }
    const baseUrl = (provider.baseUrl || DEFAULT_PROVIDER_BASE_URLS[provider.type] || '').replace(/\/+$/, '');
    const apiKey = resolveApiKey(provider, a);
    return {
      alias: a,
      model: m.model,
      providerName: m.provider,
      providerType: provider.type,
      provider,
      baseUrl,
      apiKey,
      maxTokens: m.maxTokens ?? 8192,
      contextWindow: m.contextWindow ?? this.config.context?.hardLimit ?? 400_000,
      pricing: resolvePricing(this.config, m, a),
      extra: m,
    };
  }

  async *stream(req: LLMRequest, opts?: { signal?: AbortSignal }): AsyncGenerator<StreamEvent> {
    let resolved: ResolvedModel;
    try {
      resolved = this.resolveModel(req.model);
    } catch (e) {
      yield { type: 'error', error: { message: (e as Error).message, type: 'config', retryable: false } };
      return;
    }
    const provider = this.providers.get(resolved.providerType);
    if (!provider) {
      yield {
        type: 'error',
        error: {
          message: `Unsupported provider type "${resolved.providerType}" for model alias "${resolved.alias}". Supported: ${[...this.providers.keys()].join(', ')}`,
          type: 'config',
          retryable: false,
        },
      };
      return;
    }

    const signal = opts?.signal ?? req.signal;
    const attempts = Math.max(1, this.maxRetries + 1);

    for (let attempt = 0; attempt < attempts; attempt++) {
      let emitted = false;
      let finished = false;
      try {
        for await (const ev of provider.stream(req, resolved, { signal })) {
          if (ev.type === 'error') {
            yield ev;
            return;
          }
          if (ev.type !== 'usage') emitted = true;
          yield ev;
          if (ev.type === 'done') {
            finished = true;
            return;
          }
        }
        return;
      } catch (e) {
        if (signal?.aborted || isAbortError(e)) {
          if (!emitted) yield { type: 'error', error: { message: 'Request aborted', type: 'aborted', retryable: false } };
          return;
        }
        const err = e instanceof APIError ? e : new APIError((e as Error)?.message ?? String(e), { type: 'unknown', retryable: true });
        if (!emitted && !finished && err.retryable && attempt < attempts - 1) {
          await sleep(this.retryDelayMs * Math.pow(2, attempt), signal);
          if (signal?.aborted) {
            yield { type: 'error', error: { message: 'Request aborted', type: 'aborted', retryable: false } };
            return;
          }
          continue;
        }
        yield { type: 'error', error: err.toInfo() };
        return;
      }
    }
  }

  /** Collect a full streaming response into a single CompletionResult. Throws APIError on failure. */
  async complete(req: LLMRequest, opts?: { signal?: AbortSignal; onEvent?: (e: StreamEvent) => void }): Promise<CompletionResult> {
    let done: Extract<StreamEvent, { type: 'done' }> | null = null;
    for await (const ev of this.stream(req, opts?.signal ? { signal: opts.signal } : undefined)) {
      opts?.onEvent?.(ev);
      if (ev.type === 'done') done = ev;
      else if (ev.type === 'error') {
        throw new APIError(ev.error.message, { status: ev.error.status, type: ev.error.type, retryable: ev.error.retryable });
      }
    }
    if (!done) throw new APIError('LLM stream ended without a completion', { type: 'incomplete', retryable: false });
    return { message: done.message, usage: done.usage, stopReason: done.stopReason };
  }
}

export { abortError };
