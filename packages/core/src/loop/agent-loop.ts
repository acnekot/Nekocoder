/**
 * Agent Loop state machine:
 *   Turn scheduling • streaming LLM ↔ tool loop • parallel read-only /
 *   serial mutating tool scheduling • AbortController cancellation •
 *   400k context guard (auto-compaction, L7 reminder, overflow guard) •
 *   permission gate integration • session persistence.
 */
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentEvent,
  APIErrorInfo,
  CompactionRecord,
  ContentBlock,
  ContextInfo,
  CostSummary,
  ImageBlock,
  LLMRequest,
  Message,
  Mode,
  NekoConfig,
  PermissionLevel,
  PermissionRequest,
  PermissionResponse,
  PromptEnv,
  ResolvedModel,
  SessionStats,
  StopReason,
  StreamEvent,
  SubagentRequest,
  SubagentResult,
  SystemSection,
  TaskCostLine,
  TaskToolApi,
  TextBlock,
  TodoItem,
  ToolContext,
  ToolDefinition,
  ToolPreview,
  ToolResult,
  ToolResultBlock,
  ToolSchema,
  ToolUseBlock,
  Usage,
} from '../types.ts';
import { taskToolNames } from '../tools/tasks.ts';
import { applyProjectSettings, loadConfig } from '../config.ts';
import { LLMGateway } from '../llm/gateway.ts';
import { SessionStore, type LoadedSession } from '../session/store.ts';
import { ContextManager } from '../context/context-manager.ts';
import { compactMessages, type CompactOutput } from '../context/compactor.ts';
import {
  estimateBlockTokens,
  estimateMessageTokens,
  estimateMessagesTokens,
  estimateSystemTokens,
  estimateTextTokens,
  estimateToolsTokens,
  formatTokens,
} from '../context/tokens.ts';
import { shrinkToTokenBudget } from '../context/truncate.ts';
import { PromptAssembler, buildEnvironmentMessage, type AssemblerInit } from '../prompt/assembler.ts';
import { COMPACTION_PROMPT } from '../prompt/templates.ts';
import { collectEnvInfo, collectGitInfo, discoverSkills, loadRules } from '../prompt/rules.ts';
import { PermissionGate } from '../security/permissions.ts';
import { ToolRegistry, createDefaultTools, toolToSchema } from '../tools/registry.ts';
import { makeError } from '../tools/coding.ts';
import { McpManager } from '../mcp/client.ts';
import { GuiDriverClient, resolveDriverPath } from '../gui/driver-client.ts';
import { accumulateStats, cacheHitRate, computeCost, createStats, resolvePricing } from '../session/cost.ts';

export interface AgentLoopOptions {
  config: NekoConfig;
  cwd: string;
  session?: SessionStore;
  modelAlias?: string;
  mode?: Mode;
  guiEnabled?: boolean;
  gateway?: LLMGateway;
  emit?: (event: AgentEvent) => void;
  askPermission?: (request: PermissionRequest) => Promise<PermissionResponse>;
  /** resume from a previously loaded session state */
  resume?: LoadedSession;
  /** never prompt: non-auto actions are denied (unless autoApproveAll) */
  nonInteractive?: boolean;
  /** approve every non-blocked action (e.g. --yolo) */
  autoApproveAll?: boolean;
  /** internal: sub-agent nesting depth (0 = top level) */
  depth?: number;
  /** internal: sub-agent role label */
  roleLabel?: string;
  /** internal: restrict tools to L0 read-only */
  readonlyChild?: boolean;
  /** internal: parent session id for child sessions (sub-agents / task children) */
  parentSessionId?: string;
  /** delegated task child: task id + title (disables computer use, binds task tools to this task) */
  taskId?: string;
  taskTitle?: string;
  /** internal: true for delegated task child agents */
  taskChild?: boolean;
  /** hard-confine edits to this directory (task worktree) */
  confineToCwd?: string;
  /** main workspace path (task child shell commands must not reference it and stay un-approved) */
  mainWorkspace?: string;
  /** linked directories inside the worktree that are read-only */
  readonlyPaths?: string[];
  /** per-task max turns override */
  maxTurns?: number;
  /** task system API exposed as tool context (main agent) */
  taskApi?: TaskToolApi;
  /** provider of <task_updates> text injected at the start of a main-agent turn */
  taskUpdatesProvider?: () => string | null;
  /** provider of per-task cost lines for /cost */
  taskCostProvider?: () => TaskCostLine[];
  /** main agent task tools enabled (false in headless without --tasks) */
  tasksEnabled?: boolean;
}

function textOf(message: Message): string {
  return message.content
    .filter((b): b is TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

function extractEnvText(history: Message[]): string | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.meta?.kind === 'environment') return textOf(m);
  }
  return null;
}

async function runWithConcurrency<T>(items: T[], limit: number, worker: (item: T, index: number) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const n = Math.min(Math.max(1, limit), items.length);
  const runners: Promise<void>[] = [];
  for (let w = 0; w < n; w++) {
    runners.push(
      (async () => {
        while (true) {
          const idx = next++;
          if (idx >= items.length) return;
          await worker(items[idx], idx);
        }
      })(),
    );
  }
  await Promise.all(runners);
}

export class AgentLoop {
  config: NekoConfig;
  readonly cwd: string;
  readonly gateway: LLMGateway;
  readonly registry: ToolRegistry;
  readonly gate: PermissionGate;
  readonly context: ContextManager;
  session: SessionStore;
  modelAlias: string;
  mode: Mode;
  guiEnabled: boolean;
  busy = false;
  history: Message[] = [];
  stats: SessionStats;
  todo: TodoItem[] = [];
  driver: GuiDriverClient | null = null;

  private opts: AgentLoopOptions;
  private mcp: McpManager | null = null;
  private mcpDefs: ToolDefinition[] = [];
  private assembler!: PromptAssembler;
  private rulesInit!: AssemblerInit;
  private abortController: AbortController | null = null;
  private lastEnvText: string | null = null;
  private lastContextInfo: ContextInfo | null = null;
  private requestIndex = 0;
  private cachedDisplayInfo: string | undefined;
  private readonly depth: number;
  private readonly readonlyChild: boolean;
  private readonly taskChild: boolean;
  private readonly maxTurnLimit: number;
  private finishedStopReason: StopReason = 'end_turn';
  private finishRequested = false;
  /** task API exposed to tools (main agent) */
  taskApi?: TaskToolApi;
  /** provider of <task_updates> text injected at the start of a main-agent turn */
  taskUpdatesProvider?: (() => string | null) | null;
  /** provider of per-task cost lines for /cost */
  taskCostProvider?: (() => TaskCostLine[]) | null;
  /** main agent task tools enabled */
  tasksEnabled: boolean;

  constructor(opts: AgentLoopOptions) {
    this.opts = opts;
    this.config = opts.config;
    this.cwd = path.resolve(opts.cwd);
    this.depth = opts.depth ?? 0;
    this.readonlyChild = Boolean(opts.readonlyChild);
    this.taskChild = Boolean(opts.taskChild || opts.taskId);
    this.taskApi = opts.taskApi;
    this.taskUpdatesProvider = opts.taskUpdatesProvider ?? null;
    this.taskCostProvider = opts.taskCostProvider ?? null;
    this.tasksEnabled = opts.tasksEnabled ?? true;
    this.maxTurnLimit = Math.max(1, Math.floor(opts.maxTurns ?? this.config.maxTurns));
    this.session =
      opts.session ??
      SessionStore.create({
        configDir: this.config.configDir,
        cwd: this.cwd,
        model: opts.modelAlias ?? this.config.defaultModel,
        ...(opts.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
        ...(opts.taskId ? { taskId: opts.taskId } : {}),
      });
    const resume = opts.resume;
    this.modelAlias = opts.modelAlias ?? resume?.model ?? this.config.defaultModel;
    this.mode = opts.mode ?? resume?.mode ?? this.config.permissions.mode ?? 'normal';
    this.guiEnabled = this.taskChild ? false : (opts.guiEnabled ?? resume?.guiEnabled ?? this.config.gui.enabled ?? false);
    this.stats = resume?.stats ? { ...resume.stats, tasks: resume.stats.tasks ?? { usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0 } } : createStats();
    this.todo = resume?.todos ? resume.todos.map((t) => ({ ...t })) : [];
    this.gateway = opts.gateway ?? new LLMGateway({ config: this.config });
    this.registry = new ToolRegistry(createDefaultTools());
    this.gate = new PermissionGate({
      mode: this.mode,
      autoApproveEdits: this.config.permissions.autoApproveEdits,
      shellWhitelist: this.config.permissions.shellWhitelist,
      ...(opts.confineToCwd ? { confineToCwd: opts.confineToCwd } : {}),
      ...(opts.mainWorkspace ? { mainWorkspace: opts.mainWorkspace } : {}),
      ...(opts.readonlyPaths && opts.readonlyPaths.length ? { readonlyPaths: opts.readonlyPaths } : {}),
    });
    this.context = new ContextManager(this.config.context);
  }

  /** Create and initialise a loop (rules, skills, MCP, GUI driver). */
  static async create(opts: AgentLoopOptions): Promise<AgentLoop> {
    const loop = new AgentLoop(opts);
    await loop.init();
    return loop;
  }

  /** Build a loop from config for a working directory. */
  static async fromConfig(opts: { cwd: string; config?: NekoConfig; configDir?: string; resume?: boolean; sessionId?: string; modelAlias?: string; guiEnabled?: boolean; mode?: Mode; emit?: (e: AgentEvent) => void; askPermission?: (r: PermissionRequest) => Promise<PermissionResponse>; nonInteractive?: boolean; autoApproveAll?: boolean }): Promise<{ loop: AgentLoop; resumed: boolean }> {
    const base = opts.config ?? loadConfig(opts.configDir);
    const config = applyProjectSettings(base, opts.cwd);
    if (opts.resume) {
      let store: SessionStore | null = null;
      if (opts.sessionId) store = SessionStore.open(config.configDir, opts.sessionId);
      else {
        const list = SessionStore.list(config.configDir);
        if (list.length) store = SessionStore.open(config.configDir, list[0].id);
      }
      if (store) {
        const loaded = store.load();
        const loop = new AgentLoop({ config, cwd: loaded.meta?.cwd || opts.cwd, session: store, resume: loaded, emit: opts.emit, askPermission: opts.askPermission, nonInteractive: opts.nonInteractive, autoApproveAll: opts.autoApproveAll, ...(opts.modelAlias ? { modelAlias: opts.modelAlias } : {}), ...(opts.guiEnabled !== undefined ? { guiEnabled: opts.guiEnabled } : {}), ...(opts.mode ? { mode: opts.mode } : {}) });
        await loop.init();
        return { loop, resumed: true };
      }
    }
    const loop = new AgentLoop({ config, cwd: opts.cwd, modelAlias: opts.modelAlias, guiEnabled: opts.guiEnabled, mode: opts.mode, emit: opts.emit, askPermission: opts.askPermission, nonInteractive: opts.nonInteractive, autoApproveAll: opts.autoApproveAll });
    await loop.init();
    return { loop, resumed: false };
  }

  get sessionId(): string {
    return this.session.id;
  }

  get roleLabel(): string | undefined {
    return this.opts.roleLabel;
  }

  /** Attach / replace the task API exposed to task tools (used when the host binds a TaskManager). */
  setTaskApi(api: TaskToolApi | undefined): void {
    this.taskApi = api;
  }

  /**
   * Record usage spent by a delegated task or sub-agent on behalf of this
   * session. It is tracked separately from the main counters (stats.tasks) and
   * persisted as a `child_usage` event so it survives resume.
   */
  recordChildUsage(usage: Usage, costUsd: number, taskId?: string): void {
    const prev = this.stats.tasks ?? { usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0 };
    this.stats = {
      ...this.stats,
      tasks: {
        usage: {
          inputTokens: prev.usage.inputTokens + (usage.inputTokens ?? 0),
          outputTokens: prev.usage.outputTokens + (usage.outputTokens ?? 0),
          cacheReadTokens: prev.usage.cacheReadTokens + (usage.cacheReadTokens ?? 0),
          cacheWriteTokens: prev.usage.cacheWriteTokens + (usage.cacheWriteTokens ?? 0),
        },
        costUsd: prev.costUsd + (costUsd ?? 0),
      },
    };
    try {
      this.session.append({ type: 'event', ts: Date.now(), name: 'child_usage', data: { usage, costUsd, ...(taskId ? { taskId } : {}) } });
    } catch {
      // persistence is best-effort
    }
  }

  get stopReason(): StopReason {
    return this.finishedStopReason;
  }

  async init(): Promise<void> {
    if (!this.config.models[this.modelAlias]) {
      const fallback = this.config.defaultModel in this.config.models ? this.config.defaultModel : Object.keys(this.config.models)[0];
      this.emit({ type: 'notice', text: `Model alias "${this.modelAlias}" not found in config; falling back to "${fallback}".`, level: 'warn' });
      this.modelAlias = fallback;
    }
    const rules = loadRules(this.cwd, this.config.configDir);
    const skills = discoverSkills(this.cwd, this.config.configDir);
    this.rulesInit = { ...rules, skills };
    this.assembler = new PromptAssembler(this.rulesInit, this.config);

    if (this.opts.resume) {
      this.history = this.opts.resume.messages.slice();
      this.lastEnvText = extractEnvText(this.history);
    }

    if (this.guiEnabled) this.ensureDriver();
    if (this.guiEnabled && this.driver) await this.refreshDisplayInfo(false);

    // MCP servers from project/global settings. Task children only get the configured allowlist.
    let servers = this.config.mcpServers ?? {};
    if (this.taskChild) {
      const allow = new Set(this.config.tasks?.mcpAllowlist ?? []);
      servers = Object.fromEntries(Object.entries(servers).filter(([name]) => allow.has(name)));
    }
    if (Object.keys(servers).length > 0 && (this.depth === 0 || (this.taskChild && this.config.tasks?.mcpAllowlist?.length))) {
      this.mcp = new McpManager();
      await this.mcp.connect(servers);
      this.mcpDefs = this.mcp.toolDefinitions();
      for (const err of this.mcp.errors()) this.emit({ type: 'notice', text: `MCP server failed: ${err}`, level: 'warn' });
      const tools = this.mcp.listTools();
      if (tools.length) this.emit({ type: 'notice', text: `MCP: connected ${tools.length} tool(s): ${tools.map((t) => t.fullName).join(', ')}`, level: 'info' });
    }

    this.refreshContextInfo(this.getToolsForRequest().schemas);
  }

  // ───────────────────────────── event helpers ─────────────────────────────

  private emit(event: AgentEvent): void {
    try {
      this.opts.emit?.(event);
    } catch {
      // UI errors must never break the loop
    }
  }

  private pushHistory(message: Message): void {
    this.history.push(message);
    this.session.appendMessage(message);
  }

  // ───────────────────────────── env / driver ─────────────────────────────

  private ensureDriver(): GuiDriverClient {
    if (this.driver) return this.driver;
    const resolved = resolveDriverPath(this.config, this.cwd);
    const driverPath = resolved ?? path.join(this.config.configDir, 'bin', 'win-gui-driver.exe');
    const client = new GuiDriverClient({
      driverPath,
      humanMoveThresholdPx: this.config.gui.humanMoveThresholdPx,
      notify: (method, params) => this.onDriverNotification(method, params),
    });
    this.driver = client;
    return client;
  }

  private onDriverNotification(method: string, params: Record<string, unknown>): void {
    if (method === 'event.user_interrupt') {
      const reason = String(params.reason ?? 'human_input');
      this.emit({ type: 'gui_interrupt', reason, params });
      this.emit({
        type: 'notice',
        text: `Computer Use paused: human input detected (${reason}). Pending GUI actions were cancelled — take over, then tell the agent how to continue.`,
        level: 'warn',
      });
    } else if (method === 'event.hotkey_kill') {
      this.emit({ type: 'gui_interrupt', reason: 'hotkey_kill', params });
      this.emit({ type: 'notice', text: 'Kill switch (Ctrl+Alt+Pause) pressed: GUI automation cancelled and paused.', level: 'warn' });
    }
  }

  /** Query driver status for display info used in the L6 environment snapshot. */
  private async refreshDisplayInfo(warnOnError = true): Promise<string | undefined> {
    if (!this.driver) return undefined;
    try {
      await this.driver.ensureStarted();
      const st = await this.driver.request<Record<string, unknown>>('status', {}, 8000);
      const displays = Array.isArray(st.displays) ? (st.displays as Record<string, unknown>[]) : [];
      const d = displays.find((x) => x.primary) ?? displays[0];
      if (d) {
        const scale = Number(d.scale) || 1;
        this.cachedDisplayInfo = `primary display ${String(d.logical_width ?? '?')}x${String(d.logical_height ?? '?')} logical / ${String(d.width ?? '?')}x${String(d.height ?? '?')} physical, dpi=${Math.round(scale * 100)}%`;
      }
    } catch (e) {
      this.cachedDisplayInfo = undefined;
      if (warnOnError) this.emit({ type: 'notice', text: `Computer Use driver unavailable: ${(e as Error).message}`, level: 'warn' });
    }
    return this.cachedDisplayInfo;
  }

  private buildEnvMessageNow(): Message {
    const origin = collectEnvInfo();
    const git = collectGitInfo(this.cwd);
    const osLabel = `${origin.os.replace(/\s*\([^)]*\)\s*$/, '')} (${origin.shell})`;
    const env: PromptEnv = {
      cwd: this.cwd,
      os: osLabel,
      gitBranch: git.branch,
      gitDirty: git.dirty,
      mode: this.mode,
      guiEnabled: this.guiEnabled,
      displayInfo: this.cachedDisplayInfo,
      modelAlias: this.modelAlias,
    };
    return buildEnvironmentMessage(env);
  }

  /** L6: inject on first turn or whenever the environment snapshot changed. */
  private pushEnvIfChanged(force: boolean): void {
    const msg = this.buildEnvMessageNow();
    const text = textOf(msg);
    if (!force && text === this.lastEnvText) return;
    this.pushHistory(msg);
    this.lastEnvText = text;
  }

  // ───────────────────────────── tools / context helpers ─────────────────────────────

  private getToolsForRequest(): { defs: ToolDefinition[]; schemas: ToolSchema[] } {
    let defs = this.registry.list({ guiEnabled: this.guiEnabled, extraTools: this.mcpDefs });
    const taskNames = new Set(taskToolNames());
    if (this.taskChild) {
      // Task children: all coding tools + task_report / task_ask (+ swarm messaging).
      // No task_create (no nested task spawning), no task_* management, no computer_*.
      const allowed = new Set([
        'read_file',
        'glob',
        'grep',
        'edit_file',
        'write_file',
        'run_shell',
        'spawn_subagent',
        'todo_write',
        'load_skill',
        'task_report',
        'task_ask',
        'board_post',
        'board_read',
        'send_message',
      ]);
      defs = defs.filter((d) => allowed.has(d.name));
    } else {
      // Main agent: management tools only; report/ask belong to children.
      defs = defs.filter((d) => d.name !== 'task_report' && d.name !== 'task_ask');
      if (!this.tasksEnabled) defs = defs.filter((d) => !taskNames.has(d.name));
    }
    if (this.depth > 0 && !this.taskChild) defs = defs.filter((d) => d.name !== 'spawn_subagent');
    if (this.readonlyChild) {
      const childTaskTools = new Set(['task_report', 'task_ask', 'board_post', 'board_read', 'send_message']);
      defs = defs.filter(
        (d) => d.permission === 'L0' && !d.requiresGui && (d.category !== 'task' || (this.taskChild && childTaskTools.has(d.name))),
      );
    }
    return { defs, schemas: defs.map(toolToSchema) };
  }

  private safeResolveModel(): ResolvedModel | null {
    try {
      return this.gateway.resolveModel(this.modelAlias);
    } catch {
      return null;
    }
  }

  private estimateCurrent(): { est: number; tokens: number } {
    const { schemas } = this.getToolsForRequest();
    const req = this.assembler.buildRequest({ history: this.history, tools: schemas, modelAlias: this.modelAlias, maxTokens: this.maxTokensForModel() });
    const est = this.context.estimateRequest(req);
    return { est, tokens: this.context.calibrated(est) };
  }

  private refreshContextInfo(schemas: ToolSchema[]): void {
    const system: SystemSection[] = this.assembler ? this.assembler.systemSections() : [];
    const est = estimateSystemTokens(system) + estimateToolsTokens(schemas) + estimateMessagesTokens(this.history) + 3;
    this.lastContextInfo = this.context.info(est);
  }

  getContextInfo(): ContextInfo {
    if (this.lastContextInfo) return this.lastContextInfo;
    const est = this.assembler ? this.estimateCurrent().est : 0;
    return this.context.info(est);
  }

  private maxTokensForModel(): number | undefined {
    return this.config.models[this.modelAlias]?.maxTokens;
  }

  private makeToolContext(signal: AbortSignal): ToolContext {
    return {
      cwd: this.cwd,
      signal,
      config: this.config,
      sessionId: this.session.id,
      tempDir: this.session.tempDir,
      screenshotsDir: this.session.screenshotsDir,
      mode: this.mode,
      gui: this.guiEnabled ? this.driver : null,
      todo: this.todo,
      emit: (e) => this.emit(e),
      spawnSubagent: (req) => this.runSubagent(req, signal),
      callMcpTool: this.mcp ? (fullName, input) => this.mcp!.callTool(fullName, input) : undefined,
      ...(this.taskApi ? { tasks: this.taskApi } : {}),
      ...(this.opts.taskId ? { taskId: this.opts.taskId } : {}),
      ...(this.opts.confineToCwd ? { confineToCwd: this.opts.confineToCwd } : {}),
    };
  }

  // ───────────────────────────── public control API ─────────────────────────────

  /** Abort the current generation / tool execution (Esc). */
  abort(): void {
    try {
      this.abortController?.abort();
    } catch {
      // ignore
    }
    if (this.driver && this.driver.isRunning()) {
      this.driver.request('stop', {}, 3000).catch(() => undefined);
    }
  }

  /** Ask the loop to stop cleanly after the current tool batch (used by task_report). */
  requestFinish(): void {
    this.finishRequested = true;
  }

  setMode(mode: Mode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.gate.setMode(mode);
    this.session.appendMeta({ mode });
    this.lastEnvText = null; // environment snapshot includes mode → refresh at next submit
    this.refreshContextInfo(this.getToolsForRequest().schemas);
    this.emit({ type: 'mode_change', mode });
  }

  setModel(alias: string): boolean {
    if (!this.config.models[alias]) return false;
    if (this.modelAlias === alias) return true;
    this.modelAlias = alias;
    this.session.appendMeta({ model: alias });
    this.lastEnvText = null;
    this.emit({ type: 'model_change', model: alias });
    return true;
  }

  async setGui(on: boolean): Promise<void> {
    this.guiEnabled = on;
    this.session.appendMeta({ guiEnabled: on });
    if (on) {
      this.ensureDriver();
      await this.refreshDisplayInfo(true);
    }
    this.lastEnvText = null;
    this.refreshContextInfo(this.getToolsForRequest().schemas);
    this.emit({ type: 'gui_state', enabled: on, info: this.cachedDisplayInfo });
  }

  /** Start a fresh session / clear the current context. */
  clear(): void {
    this.session = SessionStore.create({ configDir: this.config.configDir, cwd: this.cwd, model: this.modelAlias });
    this.history = [];
    this.stats = createStats();
    this.todo.length = 0;
    this.context.reset();
    this.lastEnvText = null;
    this.lastContextInfo = null;
    this.requestIndex = 0;
    this.session.appendMeta({ mode: this.mode, guiEnabled: this.guiEnabled });
    this.refreshContextInfo(this.getToolsForRequest().schemas);
    this.emit({ type: 'session_cleared' });
    this.emit({ type: 'notice', text: `Started a new session: ${this.session.id}`, level: 'info' });
  }

  getCostSummary(): CostSummary {
    const byModel: CostSummary['byModel'] = {};
    let pricingKnown = true;
    // Usage entries are keyed by resolved model id (and "<id>:compaction"); map both aliases and model ids to pricing availability.
    const pricingAvailable = new Map<string, boolean>();
    for (const alias of Object.keys(this.config.models)) {
      pricingAvailable.set(alias, Boolean(resolvePricing(this.config, this.config.models[alias], alias)));
      try {
        const r = this.gateway.resolveModel(alias);
        pricingAvailable.set(r.model, Boolean(r.pricing));
      } catch {
        // model without resolvable provider — keep alias entry only
      }
    }
    try {
      const content = fs.readFileSync(this.session.filePath, 'utf8');
      for (const line of content.split('\n')) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line) as { type?: string; model?: string; usage?: Usage; costUsd?: number };
          if (e.type !== 'usage' || !e.usage) continue;
          const key = String(e.model ?? 'unknown');
          const b = (byModel[key] ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, requests: 0 });
          b.inputTokens += e.usage.inputTokens ?? 0;
          b.outputTokens += e.usage.outputTokens ?? 0;
          b.cacheReadTokens += e.usage.cacheReadTokens ?? 0;
          b.cacheWriteTokens += e.usage.cacheWriteTokens ?? 0;
          b.costUsd += e.costUsd ?? 0;
          b.requests += 1;
          const baseName = key.split(':')[0];
          if (pricingAvailable.get(baseName) !== true) pricingKnown = false;
        } catch {
          // skip malformed line
        }
      }
    } catch {
      // session file may not exist yet
    }
    const agg: Usage = {
      inputTokens: this.stats.inputTokens,
      outputTokens: this.stats.outputTokens,
      cacheReadTokens: this.stats.cacheReadTokens,
      cacheWriteTokens: this.stats.cacheWriteTokens,
    };
    const taskStats = this.stats.tasks ?? { usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0 };
    let items: TaskCostLine[] = [];
    try {
      items = this.taskCostProvider ? this.taskCostProvider() : [];
    } catch {
      items = [];
    }
    return {
      stats: { ...this.stats },
      cacheHitRate: cacheHitRate(agg),
      byModel,
      pricingKnown,
      tasks: { usage: taskStats.usage, costUsd: taskStats.costUsd, items },
    };
  }

  async compact(focus?: string): Promise<CompactOutput | null> {
    if (this.busy) {
      this.emit({ type: 'notice', text: 'Cannot compact while a turn is running.', level: 'warn' });
      return null;
    }
    this.busy = true;
    try {
      const out = await this.runCompaction('manual', focus, undefined, undefined);
      return out;
    } catch (e) {
      this.emit({ type: 'error', error: `Compaction failed: ${(e as Error).message}` });
      return null;
    } finally {
      this.busy = false;
    }
  }

  async dispose(): Promise<void> {
    try {
      await this.driver?.stop();
    } catch {
      // ignore
    }
    try {
      await this.mcp?.closeAll();
    } catch {
      // ignore
    }
  }

  // ───────────────────────────── main turn ─────────────────────────────

  async submit(userText: string, opts?: { signal?: AbortSignal }): Promise<StopReason> {
    if (this.busy) throw new Error('AgentLoop is busy: a turn is already running.');
    this.busy = true;
    const ac = new AbortController();
    this.abortController = ac;
    const signal = ac.signal;
    const onOuterAbort = () => ac.abort();
    if (opts?.signal) {
      if (opts.signal.aborted) ac.abort();
      else opts.signal.addEventListener('abort', onOuterAbort, { once: true });
    }

    let finalStop: StopReason = 'end_turn';
    let aborted = false;
    const child = this.depth > 0;
    this.finishRequested = false;
    try {
      // L6 environment snapshot (first turn or state change)
      this.pushEnvIfChanged(false);
      // user message
      this.pushHistory({ role: 'user', content: [{ type: 'text', text: userText }], meta: { kind: 'user' } });
      // Task completion updates since the previous main-agent turn (appended near the tail,
      // after the cache breakpoint). Never auto-wakes the agent on its own.
      if (!child && this.taskUpdatesProvider) {
        let upd: string | null = null;
        try {
          upd = this.taskUpdatesProvider();
        } catch {
          upd = null;
        }
        if (upd && upd.trim()) {
          this.pushHistory({ role: 'user', content: [{ type: 'text', text: upd }], meta: { kind: 'task_updates' } });
        }
      }

      let doneLoop = false;
      for (let turn = 1; turn <= this.maxTurnLimit && !doneLoop; turn++) {
        if (signal.aborted) {
          aborted = true;
          break;
        }
        this.emit({ type: 'turn_start', turn });
        let { schemas } = this.getToolsForRequest();

        // ── 400k guard: auto compaction ──
        let preReq = this.assembler.buildRequest({ history: this.history, tools: schemas, modelAlias: this.modelAlias, maxTokens: this.maxTokensForModel() });
        let preEst = this.context.estimateRequest(preReq);
        let preTokens = this.context.calibrated(preEst);
        if (this.context.zone(preTokens) === 'hard' && this.history.length > 1) {
          await this.runCompaction('auto', undefined, schemas, signal);
          if (signal.aborted) {
            aborted = true;
            break;
          }
          schemas = this.getToolsForRequest().schemas;
          preReq = this.assembler.buildRequest({ history: this.history, tools: schemas, modelAlias: this.modelAlias, maxTokens: this.maxTokensForModel() });
          preEst = this.context.estimateRequest(preReq);
          preTokens = this.context.calibrated(preEst);
        }

        // ── L7 tail reminder in the soft zone ──
        const reminderText = this.context.reminderText(preTokens);
        const finalReq: LLMRequest = this.assembler.buildRequest({
          history: this.history,
          tools: schemas,
          modelAlias: this.modelAlias,
          reminderText,
          maxTokens: this.maxTokensForModel(),
          signal,
        });
        const estimatedPromptTokens = this.context.estimateRequest(finalReq);

        this.requestIndex++;
        this.emit({ type: 'llm_start', requestIndex: this.requestIndex });

        // ── stream the LLM response ──
        let textAcc = '';
        let done: Extract<StreamEvent, { type: 'done' }> | null = null;
        let errInfo: APIErrorInfo | null = null;
        for await (const ev of this.gateway.stream(finalReq, { signal })) {
          if (signal.aborted) break;
          if (ev.type === 'text_delta') {
            textAcc += ev.text;
            this.emit({ type: 'text_delta', text: ev.text });
          } else if (ev.type === 'thinking_delta') {
            this.emit({ type: 'thinking_delta', text: ev.text });
          } else if (ev.type === 'done') {
            done = ev;
            break;
          } else if (ev.type === 'error') {
            errInfo = ev.error;
            break;
          }
        }

        if (!done && (signal.aborted || errInfo?.type === 'aborted')) {
          aborted = true;
          finalStop = 'aborted';
          if (textAcc.trim()) {
            const partial: Message = { role: 'assistant', content: [{ type: 'text', text: textAcc }], meta: { partial: true } };
            this.pushHistory(partial);
            this.emit({ type: 'assistant_message', message: partial });
          }
          break;
        }
        if (errInfo || !done) {
          const msg = errInfo?.message ?? 'LLM stream ended unexpectedly';
          this.emit({ type: 'error', error: msg });
          finalStop = 'error';
          doneLoop = true;
          break;
        }

        // ── usage, calibration, cost ──
        const usage = done.usage;
        this.context.recordUsage(usage, estimatedPromptTokens);
        const resolved = this.safeResolveModel();
        const cost = computeCost(usage, resolved?.pricing);
        this.stats = accumulateStats(this.stats, usage, cost);
        this.session.appendUsage(usage, resolved?.model ?? this.modelAlias, { requestTokens: estimatedPromptTokens, costUsd: cost });

        // ── assistant message ──
        const assistant: Message =
          done.message.content.length > 0
            ? done.message
            : { role: 'assistant', content: [{ type: 'text', text: '' }] };
        const toolCalls = assistant.content.filter((b): b is ToolUseBlock => b.type === 'tool_use');
        let stopReason: StopReason = done.stopReason;
        if (toolCalls.length > 0 && stopReason !== 'tool_use' && stopReason !== 'max_tokens') stopReason = 'tool_use';
        if (toolCalls.length === 0 && stopReason === 'tool_use') stopReason = 'end_turn';

        this.pushHistory(assistant);
        this.emit({ type: 'assistant_message', message: assistant });
        this.refreshContextInfo(schemas);
        this.emit({ type: 'usage', usage, stats: this.stats, context: this.lastContextInfo! });

        if (toolCalls.length === 0) {
          finalStop = stopReason;
          doneLoop = true;
          break;
        }

        // ── execute tools ──
        const { defs } = this.getToolsForRequest();
        const { results, aborted: toolAborted } = await this.executeToolCalls(toolCalls, defs, signal);
        if (results.length > 0) {
          this.pushHistory({ role: 'user', content: results, meta: { kind: 'tool_result' } });
        }
        if (toolAborted || signal.aborted) {
          aborted = true;
          finalStop = 'aborted';
          break;
        }
        if (this.finishRequested) {
          this.finishRequested = false;
          finalStop = 'end_turn';
          doneLoop = true;
          break;
        }
        finalStop = stopReason;
      }

      if (!doneLoop && !aborted) {
        this.emit({ type: 'error', error: `Reached maxTurns (${this.maxTurnLimit}) without completing the task.` });
        finalStop = 'max_turns';
      }
    } catch (e) {
      if (ac.signal.aborted) {
        aborted = true;
        finalStop = 'aborted';
      } else {
        this.emit({ type: 'error', error: `Agent loop error: ${(e as Error)?.message ?? String(e)}` });
        finalStop = 'error';
      }
    } finally {
      if (opts?.signal) opts.signal.removeEventListener('abort', onOuterAbort);
      this.abortController = null;
      this.busy = false;
      this.finishedStopReason = aborted ? 'aborted' : finalStop;
      try {
        this.refreshContextInfo(this.getToolsForRequest().schemas);
      } catch {
        // ignore
      }
      this.emit({ type: 'turn_end', stopReason: this.finishedStopReason, aborted: aborted || undefined });
    }
    return this.finishedStopReason;
  }

  // ───────────────────────────── compaction ─────────────────────────────

  private async runCompaction(reason: 'auto' | 'manual', focus: string | undefined, schemas: ToolSchema[] | undefined, signal: AbortSignal | undefined): Promise<CompactOutput> {
    const toolsSchemas = schemas ?? this.getToolsForRequest().schemas;
    const system = this.assembler.systemSections();
    const systemTokens = estimateSystemTokens(system) + estimateToolsTokens(toolsSchemas);
    const oldLen = this.history.length;
    const estBefore = systemTokens + estimateMessagesTokens(this.history);
    this.emit({ type: 'compaction_start', reason, estimatedTokens: this.context.calibrated(estBefore), focus });

    const resolved = this.safeResolveModel();
    const summarize = async (transcript: string): Promise<{ text: string; usage?: Usage }> => {
      const req: LLMRequest = {
        model: this.modelAlias,
        system: [{ id: 'compaction', text: COMPACTION_PROMPT }],
        tools: [],
        messages: [{ role: 'user', content: [{ type: 'text', text: transcript }] }],
        maxTokens: 4096,
        temperature: 0,
        purpose: 'compaction',
        signal,
      };
      const res = await this.gateway.complete(req, { signal });
      return { text: textOf(res.message), usage: res.usage };
    };

    let out: CompactOutput;
    try {
      out = await compactMessages({
        messages: this.history,
        systemTokens,
        guiActive: this.guiEnabled,
        focus,
        reason,
        summarize,
        keepRecentScreenshots: this.context.keepRecentScreenshots,
        hotTailTokens: this.context.hotTailTokens,
      });
    } catch (e) {
      this.emit({ type: 'error', error: `Compaction failed: ${(e as Error).message}` });
      return {
        summary: '',
        newMessages: this.history,
        coldMessageCount: 0,
        hotTailStart: 0,
        tokensBefore: estBefore,
        tokensAfter: estBefore,
        collapsedScreenshots: 0,
        preservedScreenshots: 0,
        preservedImages: [],
        usedFallback: false,
      };
    }

    if (out.coldMessageCount > 0) {
      const hotTailCount = oldLen - out.hotTailStart;
      const carriedCount = out.preservedImages.length > 0 ? 1 : 0;
      const trailing = out.newMessages.slice(1 + carriedCount + hotTailCount);
      this.history = out.newMessages;
      const record: CompactionRecord = {
        ts: Date.now(),
        summary: out.summary,
        coldMessageCount: out.coldMessageCount,
        hotTailStart: out.hotTailStart,
        tokensBefore: out.tokensBefore,
        tokensAfter: out.tokensAfter,
        reason,
        focus,
        collapsedScreenshots: out.collapsedScreenshots,
        summaryMessage: out.newMessages[0],
        preservedImages: out.preservedImages.length ? out.preservedImages : undefined,
      };
      this.session.appendCompaction(record);
      for (const msg of trailing) this.session.appendMessage(msg);
      if (out.usage) {
        const cost = computeCost(out.usage, resolved?.pricing);
        this.stats = accumulateStats(this.stats, out.usage, cost);
        this.session.appendUsage(out.usage, `${resolved?.model ?? this.modelAlias}:compaction`, { costUsd: cost });
      }
      // Re-inject the L6 environment snapshot at the tail after compaction.
      this.pushEnvIfChanged(true);
    } else if (reason === 'manual') {
      this.emit({ type: 'notice', text: 'Nothing to compact yet — the history already fits in the hot-tail window.', level: 'info' });
    }

    this.refreshContextInfo(this.getToolsForRequest().schemas);
    this.emit({
      type: 'compaction_end',
      reason,
      summary: out.summary,
      tokensBefore: out.tokensBefore,
      tokensAfter: out.tokensAfter,
      collapsedScreenshots: out.collapsedScreenshots,
      preservedScreenshots: out.preservedScreenshots,
      coldMessageCount: out.coldMessageCount,
      usedFallback: out.usedFallback,
    });
    this.emit({ type: 'notice', text: `Compaction ${reason}: ${formatTokens(out.tokensBefore)} → ${formatTokens(out.tokensAfter)} tokens (${out.coldMessageCount} messages summarized, ${out.collapsedScreenshots} old screenshot(s) collapsed${out.usedFallback ? ', fallback summary used' : ''}).`, level: 'info' });
    return out;
  }

  // ───────────────────────────── tool scheduling ─────────────────────────────

  private async executeToolCalls(calls: ToolUseBlock[], defs: ToolDefinition[], signal: AbortSignal): Promise<{ results: ToolResultBlock[]; aborted: boolean }> {
    const lookup = new Map(defs.map((d) => [d.name, d]));
    const ctx = this.makeToolContext(signal);
    const results: (ToolResultBlock | undefined)[] = new Array(calls.length);
    let aborted = false;
    const skipped = (call: ToolUseBlock): ToolResultBlock => {
      const def = lookup.get(call.name);
      const summary = def?.name ?? call.name;
      const level = def?.permission ?? 'L0';
      const input = call.input && typeof call.input === 'object' ? call.input : {};
      const msg = 'Aborted by user before execution.';
      this.emit({ type: 'tool_start', id: call.id, name: call.name, summary, level, input });
      this.emit({ type: 'tool_end', id: call.id, name: call.name, summary, ok: false, durationMs: 0, level, resultText: msg });
      return { type: 'tool_result', toolUseId: call.id, content: msg, isError: true };
    };

    let i = 0;
    while (i < calls.length) {
      if (signal.aborted) {
        aborted = true;
        for (let k = i; k < calls.length; k++) results[k] = skipped(calls[k]);
        break;
      }
      const def = lookup.get(calls[i].name);
      if (def && def.concurrency === 'parallel') {
        // Consecutive read-only calls run concurrently (bounded).
        let j = i;
        while (j < calls.length && lookup.get(calls[j].name)?.concurrency === 'parallel') j++;
        const batch: { call: ToolUseBlock; def: ToolDefinition; pos: number }[] = [];
        for (let k = i; k < j; k++) batch.push({ call: calls[k], def: lookup.get(calls[k].name)!, pos: k });
        await runWithConcurrency(batch, 8, async (item) => {
          if (signal.aborted) {
            results[item.pos] = skipped(item.call);
            return;
          }
          results[item.pos] = await this.runOneTool(item.call, item.def, ctx, signal);
        });
        i = j;
        if (signal.aborted) aborted = true;
      } else {
        results[i] = await this.runOneTool(calls[i], def, ctx, signal);
        i++;
        if (signal.aborted) aborted = true;
      }
    }
    return { results: results as ToolResultBlock[], aborted };
  }

  private async runOneTool(call: ToolUseBlock, tool: ToolDefinition | undefined, ctx: ToolContext, signal: AbortSignal): Promise<ToolResultBlock> {
    const start = Date.now();
    const id = call.id;
    const name = call.name;
    const input: Record<string, unknown> = call.input && typeof call.input === 'object' ? call.input : {};
    const errorBlock = (msg: string): ToolResultBlock => ({ type: 'tool_result', toolUseId: id, content: msg, isError: true });

    if (!tool) {
      this.emit({ type: 'tool_start', id, name, summary: name, level: 'L0', input });
      const msg = `Unknown tool "${name}". Available tools: ${this.getToolsForRequest().defs.map((d) => d.name).join(', ')}`;
      this.emit({ type: 'tool_end', id, name, summary: name, ok: false, durationMs: 0, level: 'L0', resultText: msg });
      return errorBlock(msg);
    }

    let summary = name;
    try {
      summary = tool.summarize?.(input, ctx) ?? name;
    } catch {
      summary = name;
    }
    let preview: ToolPreview = {};
    if (tool.preview) {
      try {
        preview = (await tool.preview(input, ctx)) ?? {};
      } catch (e) {
        preview = { warning: (e as Error).message };
      }
    }
    if (preview.summary) summary = preview.summary;

    const cls = this.gate.classify(tool, input, { cwd: this.cwd });
    let level: PermissionLevel = cls.level;
    this.emit({ type: 'tool_start', id, name, summary, level, input, diff: preview.diff, warning: preview.warning ?? cls.warning });

    // ── permission gate ──
    let allowed = false;
    let reason: string | undefined;
    if (cls.blocked) {
      allowed = false;
      reason = cls.reason ?? 'Blocked by policy.';
    } else if (cls.autoAllow) {
      allowed = true;
    } else if (this.opts.autoApproveAll) {
      allowed = true;
    } else if (this.opts.nonInteractive || !this.opts.askPermission) {
      allowed = false;
      reason = `Permission denied: running non-interactively and "${tool.name}" requires approval. (Not auto-approved: modify the whitelist / config or run interactively.)`;
    } else {
      const rawAsk = this.opts.askPermission;
      const ask = this.opts.taskId
        ? (r: PermissionRequest) => rawAsk({ ...r, taskId: this.opts.taskId, ...(this.opts.taskTitle ? { taskTitle: this.opts.taskTitle } : {}) })
        : rawAsk;
      const auth = await this.gate.authorize(
        { tool, input, cwd: this.cwd, summary, diff: preview.diff, warning: preview.warning },
        ask,
      );
      allowed = auth.allowed;
      level = auth.level;
      reason = auth.reason;
      if (!allowed && auth.feedback) reason = `${reason ?? 'User rejected the call.'}\nUser feedback: ${auth.feedback}`;
    }

    if (!allowed) {
      const msg = reason ?? 'Permission denied.';
      this.emit({ type: 'tool_end', id, name, summary, ok: false, durationMs: Date.now() - start, level, resultText: msg });
      return errorBlock(msg);
    }

    // ── execute ──
    let result: ToolResult;
    try {
      if (signal.aborted) result = makeError('Aborted by user before execution.');
      else result = await tool.execute(input, ctx);
    } catch (e) {
      result = makeError(`Tool "${name}" failed: ${(e as Error)?.message ?? String(e)}`);
    }
    if (!result || typeof result !== 'object') result = makeError(`Tool "${name}" returned an invalid result.`);

    // ── overflow guard ──
    result = this.guardToolResult(result);

    const durationMs = Date.now() - start;
    const textPart =
      typeof result.content === 'string'
        ? result.content
        : result.content
            .filter((b): b is TextBlock => b.type === 'text')
            .map((b) => b.text)
            .join('\n');
    const images = Array.isArray(result.content) ? result.content.filter((b): b is ImageBlock => b.type === 'image') : [];
    const diff = typeof result.meta?.diff === 'string' ? (result.meta.diff as string) : preview.diff;
    this.emit({
      type: 'tool_end',
      id,
      name,
      summary,
      ok: !result.isError,
      durationMs,
      level,
      resultText: textPart.slice(0, 6000),
      diff,
      images: images.length ? images : undefined,
      meta: result.meta,
    });
    return { type: 'tool_result', toolUseId: id, content: result.content, isError: result.isError === true };
  }

  /** If a single tool output would push the next request over the 400k limit, shrink it now. */
  private guardToolResult(result: ToolResult): ToolResult {
    const { est } = this.estimateCurrent();
    const currentTokens = this.context.calibrated(est);
    const headroom = this.context.hardLimit - currentTokens - 4096;
    const estTokens = typeof result.content === 'string' ? estimateTextTokens(result.content) : estimateBlockTokens({ type: 'tool_result', toolUseId: '_', content: result.content, isError: result.isError });
    if (estTokens * this.context.ratio <= Math.max(headroom, 0)) return result;

    const allowedEst = Math.max(300, Math.floor(Math.max(headroom, 0) / Math.max(this.context.ratio, 0.4)));
    const notice = '\n\n[Output truncated by the overflow guard to keep the request under the ' + formatTokens(this.context.hardLimit) + ' context limit]';
    let shrunk: string | ContentBlock[];
    if (typeof result.content === 'string') {
      shrunk = shrinkToTokenBudget(result.content, Math.max(100, allowedEst - 60)) + notice;
    } else {
      const out: ContentBlock[] = [];
      const nText = result.content.filter((b) => b.type === 'text').length || 1;
      const perText = Math.max(150, Math.floor((allowedEst - 300) / nText) - 120);
      let keptImage = false;
      for (const b of result.content) {
        if (b.type === 'text') out.push({ type: 'text', text: shrinkToTokenBudget(b.text, perText) });
        else if (b.type === 'image') {
          if (!keptImage && allowedEst > 1800) {
            keptImage = true;
            out.push(b);
          } else {
            out.push({ type: 'text', text: `[screenshot omitted by overflow guard: ${b.caption ?? 'image'}]` });
          }
        } else out.push(b);
      }
      out.push({ type: 'text', text: notice.trim() });
      shrunk = out;
    }
    return { ...result, content: shrunk, meta: { ...(result.meta ?? {}), overflowGuarded: true } };
  }

  // ───────────────────────────── sub-agents ─────────────────────────────

  private async runSubagent(req: SubagentRequest, signal?: AbortSignal): Promise<SubagentResult> {
    // Top-level main agent and task children (depth 1) may spawn read-only research sub-agents.
    if (this.depth >= 2) return { text: 'Sub-agents cannot spawn further sub-agents.', ok: false };
    if (this.depth >= 1 && !req.readonly) {
      return { text: 'Only read-only research sub-agents are available from a child agent. Use task_report instead.', ok: false };
    }
    if (signal?.aborted) return { text: '(sub-agent aborted)', ok: false };
    const childSession = SessionStore.create({
      configDir: this.config.configDir,
      cwd: this.cwd,
      model: this.modelAlias,
      parentSessionId: this.session.id,
    });
    const child = new AgentLoop({
      config: this.config,
      cwd: this.cwd,
      session: childSession,
      modelAlias: this.modelAlias,
      mode: req.readonly ? 'normal' : this.mode,
      guiEnabled: false,
      gateway: this.gateway,
      // Forward a compact event stream to the host so delegated work is visible (never silent).
      emit: (ev) => {
        if (ev.type === 'tool_start' || ev.type === 'tool_end' || ev.type === 'notice' || ev.type === 'error' || ev.type === 'turn_end') {
          this.emit({ type: 'task_event', taskId: this.opts.taskId ?? `sub:${req.role}`, event: ev });
        }
      },
      askPermission: this.opts.askPermission,
      nonInteractive: this.opts.nonInteractive,
      autoApproveAll: this.opts.autoApproveAll,
      depth: this.depth + 1,
      roleLabel: req.role,
      readonlyChild: req.readonly,
      ...(this.opts.confineToCwd ? { confineToCwd: this.opts.confineToCwd } : {}),
      ...(this.opts.readonlyPaths && this.opts.readonlyPaths.length ? { readonlyPaths: this.opts.readonlyPaths } : {}),
    });
    const { defs } = child.getToolsForRequest();
    this.emit({ type: 'notice', text: `Sub-agent "${req.role}" started (${req.readonly ? 'read-only' : 'full'}): ${defs.map((d) => d.name).join(', ')}`, level: 'info' });
    await child.init();
    try {
      const prefix = `[Role: ${req.role}]\n${req.readonly ? '(Read-only task: investigate and report; do not modify files.)\n' : ''}`;
      // Propagate the parent's AbortSignal so Esc cancels a running sub-agent promptly.
      const stop = await child.submit(`${prefix}${req.prompt}`, signal ? { signal } : undefined);
      const usage: Usage = {
        inputTokens: child.stats.inputTokens,
        outputTokens: child.stats.outputTokens,
        cacheReadTokens: child.stats.cacheReadTokens,
        cacheWriteTokens: child.stats.cacheWriteTokens,
      };
      let text = '';
      for (let i = child.history.length - 1; i >= 0; i--) {
        const m = child.history[i];
        if (m.role === 'assistant') {
          text = textOf(m).trim();
          if (text) break;
        }
      }
      const aborted = stop === 'aborted' || Boolean(signal?.aborted);
      const ok = stop !== 'error' && !aborted;
      // Child usage is counted in the parent session's delegated-task stats and /cost.
      this.recordChildUsage(usage, child.stats.costUsd);
      this.emit({ type: 'notice', text: `Sub-agent "${req.role}" ${aborted ? 'aborted' : ok ? 'finished (ok)' : 'finished (error)'}${!aborted && text ? `, ${text.length} chars` : ''}.`, level: ok ? 'info' : 'warn' });
      return { text: text || (aborted ? '(sub-agent aborted)' : '(sub-agent finished without a final report)'), ok, usage };
    } catch (e) {
      return { text: `Sub-agent error: ${(e as Error).message}`, ok: false };
    } finally {
      await child.dispose();
    }
  }
}

/** Convenience: estimate tokens of a single message (re-exported for CLI/tests). */
export function messageTokens(message: Message): number {
  return estimateMessageTokens(message);
}
