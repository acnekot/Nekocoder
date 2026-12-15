/**
 * ~/.nekocoder/config.json loading, defaults, env overrides and project settings.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ContextConfig,
  GuiConfig,
  MCPServerConfig,
  MergeStrategy,
  ModelConfig,
  NekoConfig,
  PermissionConfig,
  Pricing,
  ProjectSettings,
  ProviderConfig,
  SwarmConfig,
  TasksConfig,
} from './types.ts';
import { DEFAULT_SHELL_WHITELIST } from './security/permissions.ts';

export const NEKOCODER_VERSION = '0.1.0';

export const DEFAULT_PROVIDER_BASE_URLS: Record<string, string> = {
  anthropic: 'https://api.anthropic.com',
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com',
};

export function getConfigDir(): string {
  const env = process.env.NEKOCODER_HOME?.trim();
  if (env) return path.resolve(env);
  return path.join(os.homedir(), '.nekocoder');
}

export function defaultContextConfig(): ContextConfig {
  return { softLimit: 320_000, hardLimit: 400_000, hotTailTokens: 36_000, keepRecentScreenshots: 3 };
}

export function defaultGuiConfig(): GuiConfig {
  return {
    enabled: false,
    driverPath: '',
    maxLongEdge: 1280,
    overlay: true,
    settleMs: 350,
    autoPauseOnHuman: true,
    humanMoveThresholdPx: 20,
  };
}

export function defaultTasksConfig(): TasksConfig {
  return {
    maxConcurrent: 2,
    baseRef: 'head',
    copyIgnored: [],
    linkDirs: [],
    setup: [],
    verify: '',
    mergeStrategy: 'apply',
    preReview: false,
    mcpAllowlist: [],
    keepBranches: false,
    cleanupDays: 30,
    shadowMaxFiles: 20_000,
    defaults: { maxTurns: 40, timeoutMin: 60 },
  };
}

export function defaultSwarmConfig(): SwarmConfig {
  return { maxAgents: 4, maxMessagesPerTask: 50, unblockOn: 'merged' };
}

function stringArray(v: unknown): string[] | null {
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : null;
}

function pickStr<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

/** Merge a partial tasks config object (from config.json or project settings) onto a base. */
export function mergeTasksConfig(base: TasksConfig, raw: unknown): TasksConfig {
  if (!isRecord(raw)) return { ...base, defaults: { ...base.defaults } };
  const out: TasksConfig = { ...base, defaults: { ...base.defaults } };
  if (typeof raw.maxConcurrent === 'number' && Number.isFinite(raw.maxConcurrent)) {
    out.maxConcurrent = Math.min(8, Math.max(1, Math.floor(raw.maxConcurrent)));
  }
  out.baseRef = pickStr(raw.baseRef, ['head', 'snapshot'] as const, base.baseRef);
  const copyIgnored = stringArray(raw.copyIgnored);
  if (copyIgnored) out.copyIgnored = copyIgnored;
  const linkDirs = stringArray(raw.linkDirs);
  if (linkDirs) out.linkDirs = linkDirs;
  const setup = stringArray(raw.setup);
  if (setup) out.setup = setup;
  if (typeof raw.verify === 'string') out.verify = raw.verify;
  out.mergeStrategy = pickStr(raw.mergeStrategy, ['apply', 'apply-commit', 'merge', 'squash'] as const, base.mergeStrategy) as MergeStrategy;
  if (typeof raw.preReview === 'boolean') out.preReview = raw.preReview;
  const mcpAllowlist = stringArray(raw.mcpAllowlist);
  if (mcpAllowlist) out.mcpAllowlist = mcpAllowlist;
  if (typeof raw.keepBranches === 'boolean') out.keepBranches = raw.keepBranches;
  if (typeof raw.cleanupDays === 'number' && Number.isFinite(raw.cleanupDays) && raw.cleanupDays >= 0) out.cleanupDays = raw.cleanupDays;
  if (typeof raw.shadowMaxFiles === 'number' && Number.isFinite(raw.shadowMaxFiles) && raw.shadowMaxFiles > 0) {
    out.shadowMaxFiles = Math.floor(raw.shadowMaxFiles);
  }
  if (isRecord(raw.defaults)) {
    const d = raw.defaults;
    if (typeof d.maxTurns === 'number' && d.maxTurns > 0) out.defaults.maxTurns = Math.floor(d.maxTurns);
    if (typeof d.timeoutMin === 'number' && d.timeoutMin > 0) out.defaults.timeoutMin = d.timeoutMin;
    if (typeof d.maxCostUsd === 'number' && d.maxCostUsd > 0) out.defaults.maxCostUsd = d.maxCostUsd;
    if (typeof d.maxTokens === 'number' && d.maxTokens > 0) out.defaults.maxTokens = Math.floor(d.maxTokens);
  }
  return out;
}

export function mergeSwarmConfig(base: SwarmConfig, raw: unknown): SwarmConfig {
  if (!isRecord(raw)) return { ...base };
  const out = { ...base };
  if (typeof raw.maxAgents === 'number' && Number.isFinite(raw.maxAgents)) out.maxAgents = Math.min(16, Math.max(1, Math.floor(raw.maxAgents)));
  if (typeof raw.maxMessagesPerTask === 'number' && Number.isFinite(raw.maxMessagesPerTask) && raw.maxMessagesPerTask >= 0) {
    out.maxMessagesPerTask = Math.floor(raw.maxMessagesPerTask);
  }
  out.unblockOn = pickStr(raw.unblockOn, ['merged', 'review'] as const, base.unblockOn);
  return out;
}

export function defaultModels(): Record<string, ModelConfig> {
  return {
    'claude-sonnet': {
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      maxTokens: 16000,
      contextWindow: 400_000,
      pricing: { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75 },
    },
    'claude-opus': {
      provider: 'anthropic',
      model: 'claude-opus-4-1',
      maxTokens: 16000,
      contextWindow: 400_000,
      pricing: { inputPerM: 15, outputPerM: 75, cacheReadPerM: 1.5, cacheWritePerM: 18.75 },
    },
    gpt: {
      provider: 'openai',
      model: 'gpt-5',
      maxTokens: 16000,
      contextWindow: 400_000,
      pricing: { inputPerM: 1.25, outputPerM: 10, cacheReadPerM: 0.125 },
    },
    gemini: {
      provider: 'gemini',
      model: 'gemini-2.5-pro',
      maxTokens: 16000,
      contextWindow: 400_000,
      pricing: { inputPerM: 1.25, outputPerM: 10, cacheReadPerM: 0.31 },
    },
  };
}

export function defaultProviders(): Record<string, ProviderConfig> {
  return {
    anthropic: { type: 'anthropic', baseUrl: DEFAULT_PROVIDER_BASE_URLS.anthropic, apiKeyEnv: 'ANTHROPIC_API_KEY' },
    openai: { type: 'openai', baseUrl: DEFAULT_PROVIDER_BASE_URLS.openai, apiKeyEnv: 'OPENAI_API_KEY' },
    gemini: { type: 'gemini', baseUrl: DEFAULT_PROVIDER_BASE_URLS.gemini, apiKeyEnv: 'GEMINI_API_KEY' },
  };
}

export function defaultConfig(configDir: string = getConfigDir()): NekoConfig {
  return {
    defaultModel: 'claude-sonnet',
    models: defaultModels(),
    providers: defaultProviders(),
    permissions: {
      mode: 'normal',
      autoApproveEdits: false,
      shellWhitelist: [...DEFAULT_SHELL_WHITELIST],
    },
    context: defaultContextConfig(),
    gui: defaultGuiConfig(),
    maxTurns: 60,
    pricing: {},
    ignore: [],
    mcpServers: {},
    tasks: defaultTasksConfig(),
    swarm: defaultSwarmConfig(),
    configDir,
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function mergeConfig(base: NekoConfig, file: Record<string, unknown>, fileDir: string): NekoConfig {
  const cfg: NekoConfig = {
    ...base,
    configDir: fileDir,
    raw: file,
    models: { ...base.models },
    providers: { ...base.providers },
    pricing: { ...(base.pricing ?? {}) },
    mcpServers: { ...base.mcpServers },
    ignore: [...base.ignore],
  };

  if (typeof file.defaultModel === 'string' && file.defaultModel) cfg.defaultModel = file.defaultModel;

  if (isRecord(file.models)) {
    for (const [alias, raw] of Object.entries(file.models)) {
      if (!isRecord(raw) || typeof raw.model !== 'string') continue;
      const prev = cfg.models[alias];
      cfg.models[alias] = { ...(prev ?? { provider: 'anthropic' }), ...(raw as Partial<ModelConfig>), model: raw.model };
    }
  }

  if (isRecord(file.providers)) {
    for (const [name, raw] of Object.entries(file.providers)) {
      if (!isRecord(raw)) continue;
      const prev = cfg.providers[name] ?? { type: name };
      cfg.providers[name] = { ...prev, ...(raw as Partial<ProviderConfig>) } as ProviderConfig;
    }
  }

  if (isRecord(file.permissions)) {
    const p = file.permissions as Partial<PermissionConfig>;
    cfg.permissions = {
      mode: p.mode === 'plan' || p.mode === 'auto-edit' || p.mode === 'normal' ? p.mode : cfg.permissions.mode,
      autoApproveEdits: typeof p.autoApproveEdits === 'boolean' ? p.autoApproveEdits : cfg.permissions.autoApproveEdits,
      shellWhitelist: Array.isArray(p.shellWhitelist)
        ? [...DEFAULT_SHELL_WHITELIST, ...p.shellWhitelist.filter((s): s is string => typeof s === 'string')]
        : cfg.permissions.shellWhitelist,
    };
  }

  if (isRecord(file.context)) {
    const c = file.context as Partial<ContextConfig>;
    cfg.context = {
      softLimit: typeof c.softLimit === 'number' ? c.softLimit : cfg.context.softLimit,
      hardLimit: typeof c.hardLimit === 'number' ? c.hardLimit : cfg.context.hardLimit,
      hotTailTokens: typeof c.hotTailTokens === 'number' ? c.hotTailTokens : cfg.context.hotTailTokens,
      keepRecentScreenshots:
        typeof c.keepRecentScreenshots === 'number' ? c.keepRecentScreenshots : cfg.context.keepRecentScreenshots,
    };
  }

  if (isRecord(file.gui)) {
    const g = file.gui as Partial<GuiConfig>;
    cfg.gui = {
      enabled: typeof g.enabled === 'boolean' ? g.enabled : cfg.gui.enabled,
      driverPath: typeof g.driverPath === 'string' ? g.driverPath : cfg.gui.driverPath,
      maxLongEdge: typeof g.maxLongEdge === 'number' ? g.maxLongEdge : cfg.gui.maxLongEdge,
      overlay: typeof g.overlay === 'boolean' ? g.overlay : cfg.gui.overlay,
      settleMs: typeof g.settleMs === 'number' ? g.settleMs : cfg.gui.settleMs,
      autoPauseOnHuman: typeof g.autoPauseOnHuman === 'boolean' ? g.autoPauseOnHuman : cfg.gui.autoPauseOnHuman,
      humanMoveThresholdPx:
        typeof g.humanMoveThresholdPx === 'number' && Number.isFinite(g.humanMoveThresholdPx) && g.humanMoveThresholdPx > 0
          ? g.humanMoveThresholdPx
          : cfg.gui.humanMoveThresholdPx,
    };
  }

  if (typeof file.maxTurns === 'number' && file.maxTurns > 0) cfg.maxTurns = Math.floor(file.maxTurns);

  if (isRecord(file.pricing)) {
    for (const [alias, raw] of Object.entries(file.pricing)) {
      if (isRecord(raw)) cfg.pricing![alias] = { ...(cfg.pricing![alias] ?? {}), ...(raw as Partial<Pricing>) };
    }
  }

  if (isRecord(file.mcpServers)) {
    for (const [name, raw] of Object.entries(file.mcpServers)) {
      if (isRecord(raw) && typeof raw.command === 'string') {
        cfg.mcpServers[name] = {
          command: raw.command,
          args: Array.isArray(raw.args) ? raw.args.map(String) : undefined,
          env: isRecord(raw.env) ? (raw.env as Record<string, string>) : undefined,
          enabled: raw.enabled !== false,
        };
      }
    }
  }

  if (Array.isArray(file.ignore)) {
    cfg.ignore = [...cfg.ignore, ...file.ignore.filter((s): s is string => typeof s === 'string')];
  }

  if (isRecord(file.tasks)) cfg.tasks = mergeTasksConfig(base.tasks, file.tasks);
  if (isRecord(file.swarm)) cfg.swarm = mergeSwarmConfig(base.swarm, file.swarm);

  return cfg;
}

function applyEnvOverrides(cfg: NekoConfig): NekoConfig {
  const env = process.env;

  // NEKOCODER_MODEL: alias name, or a raw upstream model id (creates "custom" alias).
  const envModel = env.NEKOCODER_MODEL?.trim();
  if (envModel) {
    if (cfg.models[envModel]) {
      cfg.defaultModel = envModel;
    } else {
      const baseAlias = cfg.models[cfg.defaultModel];
      const provider = env.NEKOCODER_PROVIDER?.trim() || baseAlias?.provider || 'anthropic';
      cfg.models.custom = {
        ...(baseAlias ?? {}),
        provider,
        model: envModel,
      };
      cfg.defaultModel = 'custom';
    }
  }

  // Explicit provider overrides via environment (useful for relays / tests).
  const wantOverride = Boolean(env.NEKOCODER_BASE_URL?.trim() || env.NEKOCODER_API_KEY?.trim() || env.NEKOCODER_PROVIDER?.trim());
  if (wantOverride) {
    const aliasCfg = cfg.models[cfg.defaultModel];
    const providerName = env.NEKOCODER_PROVIDER?.trim() || aliasCfg?.provider || 'anthropic';
    const prev = cfg.providers[providerName] ?? { type: providerName };
    cfg.providers[providerName] = {
      ...prev,
      baseUrl: env.NEKOCODER_BASE_URL?.trim() || prev.baseUrl,
      apiKey: env.NEKOCODER_API_KEY?.trim() || prev.apiKey,
    };
  }

  return cfg;
}

/** Load config from `configDir` (default ~/.nekocoder). Missing file → defaults. */
export function loadConfig(configDir: string = getConfigDir()): NekoConfig {
  const dir = path.resolve(configDir);
  const base = defaultConfig(dir);
  const filePath = path.join(dir, 'config.json');
  let cfg = base;
  if (fs.existsSync(filePath)) {
    const text = fs.readFileSync(filePath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      throw new Error(`Invalid JSON in ${filePath}: ${(e as Error).message}`);
    }
    if (isRecord(parsed)) cfg = mergeConfig(base, parsed, dir);
  }
  return applyEnvOverrides(cfg);
}

/** Persist the user-editable portion of the config. */
export function saveConfig(cfg: NekoConfig, configDir: string = cfg.configDir ?? getConfigDir()): void {
  const dir = path.resolve(configDir);
  fs.mkdirSync(dir, { recursive: true });
  const toWrite: Record<string, unknown> = {
    defaultModel: cfg.defaultModel,
    models: cfg.models,
    providers: cfg.providers,
    permissions: cfg.permissions,
    context: cfg.context,
    gui: cfg.gui,
    maxTurns: cfg.maxTurns,
    pricing: cfg.pricing ?? {},
  };
  if (Object.keys(cfg.mcpServers).length) toWrite.mcpServers = cfg.mcpServers;
  if (cfg.tasks) toWrite.tasks = cfg.tasks;
  if (cfg.swarm) toWrite.swarm = cfg.swarm;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(toWrite, null, 2) + '\n', 'utf8');
}

const DEFAULT_NEKO_MD = `# Global nekocoder rules

- Keep changes minimal and scoped to the user's request.
- Prefer dedicated file tools over shell commands.
- Never bypass logins, CAPTCHAs, MFA, UAC prompts or payment confirmations when using Computer Use; pause and ask the user to take over.
`;

/** Ensure the config directory exists with a default config.json and NEKO.md. */
export function ensureConfigDir(configDir: string = getConfigDir()): NekoConfig {
  const dir = path.resolve(configDir);
  fs.mkdirSync(dir, { recursive: true });
  const configPath = path.join(dir, 'config.json');
  if (!fs.existsSync(configPath)) {
    const def = defaultConfig(dir);
    fs.writeFileSync(configPath, JSON.stringify({
      defaultModel: def.defaultModel,
      models: def.models,
      providers: def.providers,
      permissions: def.permissions,
      context: def.context,
      gui: def.gui,
      maxTurns: def.maxTurns,
      pricing: def.pricing ?? {},
      tasks: def.tasks,
      swarm: def.swarm,
    }, null, 2) + '\n', 'utf8');
  }
  const rulesPath = path.join(dir, 'NEKO.md');
  if (!fs.existsSync(rulesPath)) fs.writeFileSync(rulesPath, DEFAULT_NEKO_MD, 'utf8');
  fs.mkdirSync(path.join(dir, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  return loadConfig(dir);
}

/** Resolve the API key for a provider. Explicit config wins, then env vars. */
export function resolveApiKey(provider: ProviderConfig, alias?: string): string {
  if (provider.apiKey && provider.apiKey.trim()) return provider.apiKey.trim();
  if (provider.apiKeyEnv) {
    const v = process.env[provider.apiKeyEnv];
    if (v && v.trim()) return v.trim();
  }
  const type = provider.type;
  const fallbacks: Record<string, string[]> = {
    anthropic: ['NEKOCODER_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
    openai: ['NEKOCODER_API_KEY', 'OPENAI_API_KEY'],
    gemini: ['NEKOCODER_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  };
  for (const name of fallbacks[type] ?? ['NEKOCODER_API_KEY']) {
    const v = process.env[name];
    if (v && v.trim()) return v.trim();
    // Allow per-alias env override, e.g. NEKOCODER_API_KEY_CLAUDE_OPUS
    if (alias) {
      const aliasVar = `${name}_${alias.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
      const av = process.env[aliasVar];
      if (av && av.trim()) return av.trim();
    }
  }
  if (type === 'ollama' || type === 'local') return 'local';
  return '';
}

/** Load `<cwd>/.nekocoder/settings.json` (missing → {}). */
export function loadProjectSettings(cwd: string): ProjectSettings {
  const file = path.join(path.resolve(cwd), '.nekocoder', 'settings.json');
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`Invalid JSON in ${file}: ${(e as Error).message}`);
  }
  if (!isRecord(parsed)) return {};
  const ps: ProjectSettings = {};
  if (Array.isArray(parsed.shellWhitelist)) ps.shellWhitelist = parsed.shellWhitelist.filter((s): s is string => typeof s === 'string');
  if (typeof parsed.autoApproveEdits === 'boolean') ps.autoApproveEdits = parsed.autoApproveEdits;
  if (Array.isArray(parsed.ignore)) ps.ignore = parsed.ignore.filter((s): s is string => typeof s === 'string');
  if (typeof parsed.model === 'string') ps.model = parsed.model;
  if (isRecord(parsed.gui)) ps.gui = parsed.gui as Partial<GuiConfig>;
  if (isRecord(parsed.tasks)) ps.tasks = parsed.tasks as Partial<TasksConfig>;
  if (isRecord(parsed.mcpServers)) {
    const servers: Record<string, MCPServerConfig> = {};
    for (const [name, raw] of Object.entries(parsed.mcpServers)) {
      if (isRecord(raw) && typeof raw.command === 'string') {
        servers[name] = {
          command: raw.command,
          args: Array.isArray(raw.args) ? raw.args.map(String) : undefined,
          env: isRecord(raw.env) ? (raw.env as Record<string, string>) : undefined,
          enabled: raw.enabled !== false,
        };
      }
    }
    ps.mcpServers = servers;
  }
  return ps;
}

/** Merge project-level settings on top of the global config. */
export function applyProjectSettings(base: NekoConfig, cwd: string): NekoConfig {
  const ps = loadProjectSettings(cwd);
  const cfg: NekoConfig = {
    ...base,
    permissions: {
      ...base.permissions,
      shellWhitelist: [...base.permissions.shellWhitelist, ...(ps.shellWhitelist ?? [])],
      autoApproveEdits: base.permissions.autoApproveEdits || Boolean(ps.autoApproveEdits),
    },
    ignore: [...base.ignore, ...(ps.ignore ?? [])],
    mcpServers: { ...base.mcpServers, ...(ps.mcpServers ?? {}) },
    gui: { ...base.gui, ...(ps.gui ?? {}) },
  };
  if (ps.tasks) {
    // Project settings only override the fields they actually specify.
    cfg.tasks = mergeTasksConfig(base.tasks ?? defaultTasksConfig(), ps.tasks);
  }
  if (ps.model && cfg.models[ps.model]) cfg.defaultModel = ps.model;
  return cfg;
}
