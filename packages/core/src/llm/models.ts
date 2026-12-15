/**
 * Dynamic model discovery from the configured provider gateway.
 *   - Anthropic-compatible: GET <base>/v1/models (paginated via has_more / last_id)
 *   - OpenAI-compatible gateways: GET <base>/models
 *   - Gemini: GET <base>/v1beta/models (paginated via nextPageToken)
 * Used by the CLI (/model) to hot-load the gateway's current model list.
 */
import { DEFAULT_PROVIDER_BASE_URLS, resolveApiKey } from '../config.ts';
import type { ModelConfig, NekoConfig, ProviderConfig } from '../types.ts';

export interface RemoteModel {
  /** upstream model id (e.g. "claude-sonnet-4-5" or "wld-7/deepseek-flash") */
  id: string;
  displayName?: string;
  ownedBy?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsTools?: boolean;
  supportsImages?: boolean;
}

export interface FetchRemoteModelsOptions {
  /** alias whose provider should be queried (default: config.defaultModel) */
  alias?: string;
  /** query a specific provider by name instead of the alias's provider */
  provider?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

function defaultBaseFor(type: string): string {
  if (type === 'anthropic') return DEFAULT_PROVIDER_BASE_URLS.anthropic;
  if (type === 'gemini') return DEFAULT_PROVIDER_BASE_URLS.gemini;
  if (type === 'ollama') return 'http://localhost:11434/v1';
  return DEFAULT_PROVIDER_BASE_URLS.openai;
}

/** Resolve the model-list endpoint for a provider type + base URL. */
export function modelsUrl(type: string, baseUrl?: string): string {
  const t = (type || 'anthropic').toLowerCase();
  const base = (baseUrl || defaultBaseFor(t)).trim().replace(/\/+$/, '');
  if (t === 'anthropic') {
    let b = base;
    if (/\/messages$/.test(b)) b = b.slice(0, -'/messages'.length).replace(/\/+$/, '');
    if (/\/v1$/.test(b)) return `${b}/models`;
    if (/\/models$/.test(b)) return b;
    return `${b}/v1/models`;
  }
  if (t === 'gemini') {
    if (/\/models$/.test(base)) return base;
    if (/\/v1beta$/.test(base)) return `${base}/models`;
    return `${base}/v1beta/models`;
  }
  // openai / ollama / local / any OpenAI-compatible gateway
  if (/\/models$/.test(base)) return base;
  if (/\/v\d+$/.test(base)) return `${base}/models`;
  return `${base}/v1/models`;
}

export interface ProviderLookup {
  providerName: string;
  provider: ProviderConfig;
  aliasConfig?: ModelConfig;
}

/** Find the provider behind an alias (falls back to the default model's provider). */
export function resolveProviderForAlias(config: NekoConfig, alias?: string, providerName?: string): ProviderLookup {
  if (providerName) {
    const aliasConfig = Object.values(config.models).find((m) => m.provider === providerName);
    return { providerName, provider: config.providers[providerName] ?? { type: providerName }, aliasConfig };
  }
  const name = alias && config.models[alias] ? alias : config.defaultModel;
  const aliasConfig = config.models[name] ?? Object.values(config.models)[0];
  const pName = aliasConfig?.provider ?? 'anthropic';
  return { providerName: pName, provider: config.providers[pName] ?? { type: pName }, aliasConfig };
}

function toPositiveNumber(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) && Number(v) > 0) return Number(v);
  return undefined;
}

function parseModelEntry(type: string, raw: unknown): RemoteModel | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  let id = '';
  for (const key of ['id', 'name', 'model']) {
    if (typeof r[key] === 'string' && (r[key] as string).trim()) {
      id = (r[key] as string).trim();
      break;
    }
  }
  if (!id) return null;
  if (type === 'gemini' && id.startsWith('models/')) id = id.slice('models/'.length);
  if (!id) return null;

  const displayNameRaw = r.display_name ?? r.displayName ?? (typeof r.name === 'string' && r.name !== id ? r.name : undefined);
  const ownedBy = typeof r.owned_by === 'string' ? r.owned_by : typeof r.owner === 'string' ? r.owner : undefined;
  const contextWindow =
    toPositiveNumber(r.context_window) ??
    toPositiveNumber(r.context_length) ??
    toPositiveNumber(r.max_input_tokens) ??
    toPositiveNumber(r.inputTokenLimit) ??
    toPositiveNumber(r.contextWindow);
  const maxOutputTokens =
    toPositiveNumber(r.max_output_tokens) ??
    toPositiveNumber(r.max_completion_tokens) ??
    toPositiveNumber(r.outputTokenLimit);

  let supportsTools: boolean | undefined;
  if (typeof r.tool_call === 'boolean') supportsTools = r.tool_call;
  else if (Array.isArray(r.supported_parameters)) supportsTools = r.supported_parameters.includes('tools');

  let supportsImages: boolean | undefined;
  const modalities = r.modalities as { input?: unknown } | undefined;
  if (modalities && Array.isArray(modalities.input)) supportsImages = modalities.input.includes('image');
  const arch = r.architecture as { input_modalities?: unknown } | undefined;
  if (supportsImages === undefined && arch && Array.isArray(arch.input_modalities)) supportsImages = arch.input_modalities.includes('image');

  const out: RemoteModel = { id };
  if (typeof displayNameRaw === 'string' && displayNameRaw.trim() && displayNameRaw !== id) out.displayName = displayNameRaw.trim();
  if (ownedBy) out.ownedBy = ownedBy;
  if (contextWindow !== undefined) out.contextWindow = contextWindow;
  if (maxOutputTokens !== undefined) out.maxOutputTokens = maxOutputTokens;
  if (supportsTools !== undefined) out.supportsTools = supportsTools;
  if (supportsImages !== undefined) out.supportsImages = supportsImages;
  return out;
}

function extractEntries(type: string, json: unknown): unknown[] {
  if (Array.isArray(json)) return json;
  if (!json || typeof json !== 'object') return [];
  const obj = json as Record<string, unknown>;
  if (Array.isArray(obj.data)) return obj.data;
  if (Array.isArray(obj.models)) return obj.models;
  return [];
}

/**
 * Fetch the list of upstream models available from the configured gateway.
 * Throws when the gateway is unreachable / returns an error / returns non-JSON.
 */
export async function fetchRemoteModels(config: NekoConfig, opts: FetchRemoteModelsOptions = {}): Promise<RemoteModel[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const { provider } = resolveProviderForAlias(config, opts.alias, opts.provider);
  const type = String(provider.type || opts.provider || 'anthropic').toLowerCase();
  const apiKey = resolveApiKey(provider);
  const baseUrl = modelsUrl(type, provider.baseUrl);

  const headers: Record<string, string> = { accept: 'application/json', ...(provider.headers ?? {}) };
  if (type === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (apiKey) headers['x-api-key'] = apiKey;
  } else if (type === 'gemini') {
    if (apiKey) headers['x-goog-api-key'] = apiKey;
  } else if (apiKey) {
    headers['authorization'] = `Bearer ${apiKey}`;
  }

  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? 8000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const onOuterAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener('abort', onOuterAbort, { once: true });
  }

  const seen = new Set<string>();
  const models: RemoteModel[] = [];
  const collect = (json: unknown) => {
    for (const entry of extractEntries(type, json)) {
      const m = parseModelEntry(type, entry);
      if (!m || seen.has(m.id)) continue;
      seen.add(m.id);
      models.push(m);
    }
  };

  try {
    let url = baseUrl;
    if (type === 'anthropic') url = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}limit=1000`;
    const MAX_PAGES = 10;
    for (let page = 0; page < MAX_PAGES; page++) {
      let response: Response;
      try {
        response = await fetchImpl(url, { method: 'GET', headers, signal: controller.signal });
      } catch (e) {
        if (opts.signal?.aborted) throw e;
        if (controller.signal.aborted) throw new Error(`获取模型列表超时（${timeoutMs}ms）`);
        throw new Error(`无法连接模型网关: ${(e as Error)?.message ?? String(e)}`);
      }
      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        let detail = '';
        try {
          const parsed = JSON.parse(errText) as { error?: { message?: string } | string; message?: string };
          detail = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message ?? parsed.message ?? '';
        } catch {
          detail = errText.trim().slice(0, 120);
        }
        throw new Error(`模型网关返回 HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
      }
      let json: unknown;
      try {
        json = await response.json();
      } catch {
        throw new Error('模型网关返回了非 JSON 响应');
      }
      collect(json);

      const obj = json && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, unknown>) : {};
      if (type === 'anthropic') {
        const hasMore = obj.has_more === true;
        const lastId = typeof obj.last_id === 'string' ? obj.last_id : '';
        if (!hasMore || !lastId) break;
        url = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}limit=1000&after_id=${encodeURIComponent(lastId)}`;
      } else if (type === 'gemini') {
        const token = typeof obj.nextPageToken === 'string' ? obj.nextPageToken : '';
        if (!token) break;
        url = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}pageToken=${encodeURIComponent(token)}`;
      } else {
        break;
      }
    }
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onOuterAbort);
  }
  return models;
}

/** Find a remote model by exact id, then case-insensitive id, then display name. */
export function findRemoteModel(models: RemoteModel[], query: string): RemoteModel | undefined {
  const q = query.trim();
  if (!q) return undefined;
  const lower = q.toLowerCase();
  return (
    models.find((m) => m.id === q) ??
    models.find((m) => m.id.toLowerCase() === lower) ??
    models.find((m) => m.displayName?.toLowerCase() === lower)
  );
}

/** Reuse an existing alias pointing at the same upstream model, or pick a unique alias from the model id. */
export function modelAliasForRemote(config: NekoConfig, providerName: string, remote: RemoteModel): { alias: string; existing: boolean } {
  for (const [alias, m] of Object.entries(config.models)) {
    if (m.provider === providerName && m.model === remote.id) return { alias, existing: true };
  }
  const base = remote.id;
  let alias = base;
  let n = 2;
  while (config.models[alias]) alias = `${base}#${n++}`;
  return { alias, existing: false };
}

/** Build a ModelConfig for a discovered remote model, inheriting limits from the provider's existing alias. */
export function modelConfigForRemote(config: NekoConfig, providerName: string, remote: RemoteModel): ModelConfig {
  const template = Object.values(config.models).find((m) => m.provider === providerName) ?? Object.values(config.models)[0];
  const defaultMax = template?.maxTokens ?? 16000;
  const maxTokens = remote.maxOutputTokens ? Math.min(remote.maxOutputTokens, Math.max(defaultMax, 1024)) : defaultMax;
  return {
    provider: providerName,
    model: remote.id,
    maxTokens,
    contextWindow: remote.contextWindow ?? template?.contextWindow ?? 400_000,
  };
}
