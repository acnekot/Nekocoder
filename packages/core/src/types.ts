/**
 * nekocoder core shared types.
 *
 * This file is the single source of truth for the contract between
 * packages/core modules, packages/cli and tests. Every runtime module must
 * import types from here (with `import type`).
 *
 * NOTE: the codebase runs directly on Node's native TypeScript type-stripping
 * (Node >= 22.18 / 26). Therefore: no enums, no namespaces, no parameter
 * properties, type-only imports must use `import type`, and relative imports
 * MUST carry the `.ts` extension.
 */

// ───────────────────────────── Messages ─────────────────────────────

export type Role = 'user' | 'assistant';

export interface TextBlock {
  type: 'text';
  text: string;
}

export interface ThinkingBlock {
  type: 'thinking';
  thinking: string;
  /** opaque provider signature (Anthropic extended thinking) */
  signature?: string;
}

export interface ImageBlock {
  type: 'image';
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  /** base64 payload without the data: prefix. Stripped when persisted with a path. */
  dataBase64?: string;
  /** absolute path of the screenshot file saved on disk (for persistence/resume) */
  path?: string;
  width?: number;
  height?: number;
  /** one-line description used when old screenshots are collapsed during compaction */
  caption?: string;
}

export interface ToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultBlock {
  type: 'tool_result';
  toolUseId: string;
  content: string | ContentBlock[];
  isError?: boolean;
}

export type ContentBlock = TextBlock | ThinkingBlock | ImageBlock | ToolUseBlock | ToolResultBlock;

export type MessageKind = 'user' | 'tool_result' | 'environment' | 'compaction' | 'reminder' | 'screenshot' | 'synthetic';

export interface MessageMeta {
  kind?: MessageKind;
  [key: string]: unknown;
}

export interface Message {
  role: Role;
  content: ContentBlock[];
  /** internal metadata — never sent to providers */
  meta?: MessageMeta;
}

// ───────────────────────────── Usage / cost ─────────────────────────────

/**
 * Normalized token usage.
 * `inputTokens` counts ONLY non-cached input tokens.
 * Total prompt tokens = inputTokens + cacheReadTokens + cacheWriteTokens.
 */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface Pricing {
  inputPerM: number;
  outputPerM: number;
  cacheReadPerM?: number;
  cacheWritePerM?: number;
}

export interface SessionStats {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  requests: number;
  costUsd: number;
  /** prompt tokens reported by the API for the most recent request */
  lastPromptTokens: number;
  /** cacheRead / (input + cacheRead + cacheWrite) of the most recent request */
  lastCacheHitRate: number;
  startedAt: number;
  updatedAt: number;
}

export interface CostSummary {
  stats: SessionStats;
  cacheHitRate: number;
  byModel: Record<string, { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number; requests: number }>;
  pricingKnown: boolean;
}

export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence' | 'aborted' | 'error' | 'refusal' | (string & {});

// ───────────────────────────── LLM ─────────────────────────────

export interface ToolSchema {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

export interface SystemSection {
  /** 'L1' = static system prompt, 'L3' = rules + skills index (others allowed) */
  id: string;
  text: string;
  /** request a provider cache breakpoint after this section (or after the last tool for L2) */
  cacheBreakpoint?: boolean;
}

export interface LLMRequest {
  /** model alias from config.models (resolved by LLMGateway) */
  model: string;
  system: SystemSection[];
  tools: ToolSchema[];
  messages: Message[];
  maxTokens?: number;
  temperature?: number;
  purpose?: 'chat' | 'compaction';
  signal?: AbortSignal;
}

export type StreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'tool_call_start'; index: number; id: string; name: string }
  | { type: 'tool_call_delta'; index: number; argumentsDelta: string }
  | { type: 'tool_call_end'; index: number; id: string; name: string; input: Record<string, unknown> }
  | { type: 'usage'; usage: Usage }
  | { type: 'done'; stopReason: StopReason; message: Message; usage: Usage }
  | { type: 'error'; error: APIErrorInfo };

export interface APIErrorInfo {
  message: string;
  status?: number;
  type?: string;
  retryable?: boolean;
}

export interface CompletionResult {
  message: Message;
  usage: Usage;
  stopReason: StopReason;
}

// ───────────────────────────── Config ─────────────────────────────

export type Mode = 'normal' | 'auto-edit' | 'plan';

export interface ProviderConfig {
  type: 'anthropic' | 'openai' | 'gemini' | (string & {});
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  headers?: Record<string, string>;
}

export interface ModelConfig {
  /** key into config.providers */
  provider: string;
  /** upstream model id, e.g. "claude-sonnet-4-5" */
  model: string;
  maxTokens?: number;
  contextWindow?: number;
  pricing?: Pricing;
  /** extra provider-specific body fields merged into the request */
  extraBody?: Record<string, unknown>;
}

export interface ResolvedModel {
  alias: string;
  model: string;
  providerName: string;
  providerType: string;
  provider: ProviderConfig;
  baseUrl: string;
  apiKey: string;
  maxTokens: number;
  contextWindow: number;
  pricing?: Pricing;
  extra: ModelConfig;
}

export interface GuiConfig {
  enabled: boolean;
  driverPath: string;
  maxLongEdge: number;
  overlay: boolean;
  settleMs: number;
  autoPauseOnHuman: boolean;
  /** Pointer movement (in physical pixels) from the last injected position that counts as a human interrupt. */
  humanMoveThresholdPx: number;
}

export interface ContextConfig {
  softLimit: number;
  hardLimit: number;
  hotTailTokens: number;
  keepRecentScreenshots: number;
}

export interface PermissionConfig {
  mode: Mode;
  autoApproveEdits: boolean;
  shellWhitelist: string[];
}

export interface NekoConfig {
  defaultModel: string;
  models: Record<string, ModelConfig>;
  providers: Record<string, ProviderConfig>;
  permissions: PermissionConfig;
  context: ContextConfig;
  gui: GuiConfig;
  maxTurns: number;
  /** pricing overrides keyed by model alias (or "*" for a fallback) */
  pricing?: Record<string, Partial<Pricing>>;
  /** extra ignore globs for glob/grep (from project .nekocoder/settings.json) */
  ignore: string[];
  /** MCP servers from project settings */
  mcpServers: Record<string, MCPServerConfig>;
  /** resolved config directory (default ~/.nekocoder) */
  configDir: string;
  raw?: unknown;
}

export interface MCPServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  enabled?: boolean;
}

export interface ProjectSettings {
  shellWhitelist?: string[];
  autoApproveEdits?: boolean;
  ignore?: string[];
  mcpServers?: Record<string, MCPServerConfig>;
  model?: string;
  gui?: Partial<GuiConfig>;
}

// ───────────────────────────── Tools ─────────────────────────────

export type PermissionLevel = 'L0' | 'L1' | 'L2' | 'L3';
export type ToolCategory = 'coding' | 'orchestration' | 'skill' | 'gui' | 'mcp';

export interface TodoItem {
  id: string;
  title: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface ToolContext {
  cwd: string;
  signal: AbortSignal;
  config: NekoConfig;
  sessionId: string;
  /** writable per-session scratch directory (~/.nekocoder/sessions/tmp/<sessionId>) */
  tempDir: string;
  /** directory where screenshots are persisted (~/.nekocoder/sessions/screenshots/<sessionId>) */
  screenshotsDir: string;
  mode: Mode;
  gui: GuiDriverLike | null;
  todo: TodoItem[];
  emit: (event: AgentEvent) => void;
  spawnSubagent?: (req: SubagentRequest) => Promise<SubagentResult>;
  callMcpTool?: (fullName: string, input: Record<string, unknown>) => Promise<string>;
}

export interface SubagentRequest {
  role: string;
  prompt: string;
  readonly: boolean;
}

export interface SubagentResult {
  text: string;
  ok: boolean;
  usage?: Usage;
}

export interface ToolResult {
  content: string | ContentBlock[];
  isError?: boolean;
  meta?: Record<string, unknown>;
}

export interface ToolPreview {
  summary?: string;
  /** unified diff for edit/write proposals */
  diff?: string;
  warning?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: ToolSchema['inputSchema'];
  permission: PermissionLevel;
  concurrency: 'parallel' | 'serial';
  category: ToolCategory;
  /** only exposed when Computer Use is enabled */
  requiresGui?: boolean;
  /** blocked in plan mode (also derived from permission >= L1 when mutating) */
  mutating?: boolean;
  /** human-readable one-line summary of a call, e.g. `src/auth.ts (L1-180)` */
  summarize?: (input: Record<string, unknown>, ctx?: ToolContext) => string;
  /** optional rich preview computed BEFORE asking for permission (diff etc.) */
  preview?: (input: Record<string, unknown>, ctx: ToolContext) => Promise<ToolPreview> | ToolPreview;
  execute: (input: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
}

// ───────────────────────────── GUI driver ─────────────────────────────

/**
 * Minimal facade of the win-gui-driver sidecar used by tools and the loop.
 * Implemented by GuiDriverClient (packages/core/src/gui/driver-client.ts).
 */
export interface GuiDriverLike {
  ensureStarted(): Promise<void>;
  isRunning(): boolean;
  request<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  /** subscribe to driver notifications (event.user_interrupt, event.hotkey_kill, ...) */
  onNotification(handler: (method: string, params: Record<string, unknown>) => void): () => void;
  stop(): Promise<void>;
  readonly paused: boolean;
}

// ───────────────────────────── Permissions ─────────────────────────────

export interface PermissionRequest {
  toolName: string;
  level: PermissionLevel;
  /** one-line description, e.g. `edit src/auth.ts (+14 / -8)` or the shell command */
  summary: string;
  input: Record<string, unknown>;
  /** unified diff preview for edit_file / write_file */
  diff?: string;
  /** extra warning text (L3 danger, outside-workspace writes, ...) */
  warning?: string;
}

export type ApprovalDecision = 'allow_once' | 'allow_session' | 'deny' | 'edit';

export interface PermissionResponse {
  decision: ApprovalDecision;
  /** feedback returned to the model when decision === 'edit' */
  feedback?: string;
}

export interface PermissionClassification {
  level: PermissionLevel;
  /** true when the call may proceed without asking the user */
  autoAllow: boolean;
  /** hard-blocked by policy (e.g. plan mode) */
  blocked?: boolean;
  warning?: string;
  reason?: string;
}

// ───────────────────────────── Context ─────────────────────────────

export type ContextZone = 'green' | 'soft' | 'hard';

export interface ContextInfo {
  /** raw local estimate of the next request */
  estimatedTokens: number;
  /** calibrated token count (estimate × calibration ratio) */
  tokens: number;
  limit: number;
  softLimit: number;
  /** 0..100+ percent of limit */
  percent: number;
  zone: ContextZone;
  /** 0..1 cache hit rate of the last request */
  cacheHitRate: number;
}

// ───────────────────────────── Sessions ─────────────────────────────

export type SessionEntry =
  | { type: 'session_meta'; id: string; createdAt: number; cwd: string; model: string; version: string; title?: string }
  | { type: 'message'; ts: number; message: Message }
  | { type: 'usage'; ts: number; model: string; usage: Usage; requestTokens?: number; costUsd?: number }
  | { type: 'compaction'; ts: number; summary: string; coldMessageCount: number; hotTailStart: number; tokensBefore: number; tokensAfter: number; reason: 'auto' | 'manual'; focus?: string; collapsedScreenshots?: number; summaryMessage: Message; preservedImages?: ImageBlock[] }
  | { type: 'todo'; ts: number; items: TodoItem[] }
  | { type: 'meta'; ts: number; model?: string; mode?: Mode; guiEnabled?: boolean; title?: string }
  | { type: 'event'; ts: number; name: string; data?: unknown };

export interface CompactionRecord {
  ts: number;
  summary: string;
  coldMessageCount: number;
  hotTailStart: number;
  tokensBefore: number;
  tokensAfter: number;
  reason: 'auto' | 'manual';
  focus?: string;
  collapsedScreenshots?: number;
  summaryMessage: Message;
  /** Recent screenshots carried over as real images, placed right after the summary. */
  preservedImages?: ImageBlock[];
}

export interface SessionSummary {
  id: string;
  filePath: string;
  createdAt: number;
  updatedAt: number;
  cwd: string;
  model: string;
  title: string;
  messageCount: number;
  costUsd: number;
}

// ───────────────────────────── Agent events ─────────────────────────────

export type AgentEvent =
  | { type: 'turn_start'; turn: number }
  | { type: 'llm_start'; requestIndex: number }
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'assistant_message'; message: Message }
  | { type: 'tool_start'; id: string; name: string; summary: string; level: PermissionLevel; input: Record<string, unknown>; diff?: string; warning?: string }
  | { type: 'tool_end'; id: string; name: string; summary: string; ok: boolean; durationMs: number; level: PermissionLevel; resultText: string; diff?: string; images?: ImageBlock[]; meta?: Record<string, unknown> }
  | { type: 'usage'; usage: Usage; stats: SessionStats; context: ContextInfo }
  | { type: 'compaction_start'; reason: 'auto' | 'manual'; estimatedTokens: number; focus?: string }
  | { type: 'compaction_end'; reason: 'auto' | 'manual'; summary: string; tokensBefore: number; tokensAfter: number; collapsedScreenshots: number; preservedScreenshots?: number; coldMessageCount?: number; usedFallback: boolean }
  | { type: 'todo_update'; items: TodoItem[] }
  | { type: 'gui_interrupt'; reason: string; params?: Record<string, unknown> }
  | { type: 'gui_state'; enabled: boolean; info?: string }
  | { type: 'mode_change'; mode: Mode }
  | { type: 'model_change'; model: string }
  | { type: 'notice'; text: string; level?: 'info' | 'warn' | 'error' }
  | { type: 'error'; error: string; fatal?: boolean }
  | { type: 'turn_end'; stopReason: StopReason; aborted?: boolean }
  | { type: 'session_cleared' };

// ───────────────────────────── Misc ─────────────────────────────

export interface SkillMeta {
  name: string;
  description: string;
  path: string;
  source: 'global' | 'project';
}

export interface PromptEnv {
  cwd: string;
  os?: string;
  shell?: string;
  gitBranch?: string;
  gitDirty?: string;
  mode: Mode;
  guiEnabled: boolean;
  displayInfo?: string;
  modelAlias?: string;
}
