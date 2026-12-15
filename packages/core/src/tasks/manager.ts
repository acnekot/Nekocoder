/**
 * TaskManager — first-class delegated tasks with isolated git worktrees and
 * PR-style review / merge. Tasks run in the same Node process (one AgentLoop
 * per task) while the main agent continues its own conversation.
 *
 * Invariants:
 *  - The main agent can create / inspect / steer / cancel / comment on tasks,
 *    but NEVER merge them: merging is triggered by the human only.
 *  - Task children are hard-confined to their worktree (edit tasks) and never
 *    receive computer_* tools or task_create.
 *  - Every state transition is persisted in task.jsonl and emitted as task_update.
 */
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentEvent,
  HunkRef,
  MergeStrategy,
  Mode,
  NekoConfig,
  PermissionRequest,
  PermissionResponse,
  SessionStats,
  StopReason,
  TaskBrief,
  TaskBriefInput,
  TaskCostLine,
  TaskCreateInput,
  TaskEntry,
  TaskInfo,
  TaskMeta,
  TaskMode,
  TaskReport,
  TaskState,
  TaskToolApi,
  Usage,
} from '../types.ts';
import { AgentLoop } from '../loop/agent-loop.ts';
import { LLMGateway } from '../llm/gateway.ts';
import { SessionStore } from '../session/store.ts';
import { cacheHitRate, computeCost, resolvePricing } from '../session/cost.ts';
import {
  applyPatchToMain,
  cleanOrphanWorktrees,
  commitMain,
  commitWorktree,
  diffCommits,
  mergeBranch,
  mergeMainIntoWorktree,
  prepareWorkspace,
  pruneMainWorktrees,
  removeTaskWorktree,
  shadowRepoDir,
  stagedFiles,
  worktreePathFor,
  type WorkspaceInfo,
} from './workspace.ts';
import { currentHead, gitTopLevel, isDirty, runGit } from './git.ts';
import { conflictedFilesFromError, filterPatch, hunkInRefs, parsePatch, type ParsedPatch } from './patch.ts';
import { TaskStore, generateTaskId, repoKeyFor, type ReviewComment, type TaskRecord } from './store.ts';
import {
  buildBriefPrompt,
  buildInboxMessage,
  buildReviewPrompt,
  buildTaskUpdatesMessage,
  formatTaskLine,
  normalizeReport,
} from './brief.ts';
import { globToRegExp, runShellCommand, taskPortBase } from '../tools/coding.ts';

export interface SwarmPlanInfo {
  swarmId: string;
  goal: string;
  roles: {
    name: string;
    title: string;
    brief: TaskBrief;
    owns: string[];
    dependsOn: string[];
    mode: TaskMode;
    model?: string;
  }[];
  warnings: string[];
}

export interface TaskManagerOptions {
  config: NekoConfig;
  configDir?: string;
  mainCwd: string;
  gateway?: LLMGateway;
  modelAlias?: string;
  sessionId?: string;
  emit?: (event: AgentEvent) => void;
  /** route a child's permission request to the host (non-modal inbox in the TUI) */
  askTaskPermission?: (req: PermissionRequest) => Promise<PermissionResponse>;
  /** persist lightweight task events into the main session JSONL */
  writeMainSessionEvent?: (name: string, data: unknown) => void;
  /** account child usage to the main session stats */
  onTaskUsage?: (taskId: string, usage: Usage, costUsd: number) => void;
  autoApproveAll?: boolean;
  nonInteractive?: boolean;
  /** current main-agent permission mode (plan mode only allows readonly tasks) */
  getMode?: () => Mode;
  /** confirm a swarm plan with the human; resolves true to create the tasks */
  confirmSwarmPlan?: (plan: SwarmPlanInfo) => Promise<boolean>;
  /** auto-approve swarm plans without asking (headless --swarm) */
  autoApproveSwarm?: boolean;
}

export interface MergeResult {
  ok: boolean;
  state: TaskState;
  error?: string;
  conflicted?: boolean;
  conflictFiles?: string[];
  files?: string[];
}

const TERMINAL_STATES: TaskState[] = ['merged', 'rejected', 'failed', 'cancelled'];
const SETTLED_STATES: TaskState[] = ['review', 'conflicted', 'interrupted', ...TERMINAL_STATES];
const MAX_EVENTS_PER_TASK = 2000;
const MAX_MESSAGE_CHARS = 4000;

interface TaskRuntime {
  store: TaskStore;
  record: TaskRecord;
  info: WorkspaceInfo | null;
  running: boolean;
  starting: boolean;
  loop: AgentLoop | null;
  abort: AbortController | null;
  pendingReport: TaskReport | null;
  pendingMessages: string[];
  cancelRequested: boolean;
  timedOut: boolean;
  finalizing: boolean;
  lastError?: string;
  events: AgentEvent[];
  patchCache: string | null;
  parsed: ParsedPatch;
  conflictFiles: string[];
  lastVerify?: { command: string; result: 'pass' | 'fail'; note?: string };
  recordedUsage: Usage;
  recordedRequests: number;
  staleFlagLocal: boolean;
}

function zeroUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

function nowIso(): string {
  return new Date().toISOString();
}

function isSettled(state: TaskState): boolean {
  return SETTLED_STATES.includes(state);
}

/** Quick glob overlap heuristic used for swarm ownership validation. */
export function globsMayOverlap(a: string, b: string): boolean {
  const norm = (g: string) => g.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (globToRegExp(x).test(y.replace(/\*/g, 'x')) || globToRegExp(y).test(x.replace(/\*/g, 'x'))) return true;
  const base = (g: string) => g.replace(/\/\*\*?$/, '').replace(/\/\*$/, '');
  const bx = base(x);
  const by = base(y);
  if (!bx || !by) return false;
  if (bx === by) return true;
  if (bx.startsWith(by + '/') || by.startsWith(bx + '/')) return true;
  // Single-segment wildcards like "*.ts" overlap with any matching basename glob.
  if (!x.includes('/') && !y.includes('/')) return true;
  return false;
}

export class TaskManager {
  readonly config: NekoConfig;
  readonly configDir: string;
  readonly mainCwd: string;
  readonly repoKey: string;
  private gateway: LLMGateway;
  private modelAlias: string;
  private sessionId: string;
  private opts: TaskManagerOptions;
  private store: TaskStore;
  private runtimes = new Map<string, TaskRuntime>();
  private waiters: (() => void)[] = [];
  private pendingUpdates: { id: string; title: string; state: TaskState; round: number; summary?: string }[] = [];
  private leadMessages: { id: string; from: string; ts: number; body: string }[] = [];
  private disposed = false;

  constructor(opts: TaskManagerOptions) {
    this.opts = opts;
    this.config = opts.config;
    this.configDir = path.resolve(opts.configDir ?? opts.config.configDir);
    this.mainCwd = path.resolve(opts.mainCwd);
    this.repoKey = repoKeyFor(this.mainCwd);
    this.gateway = opts.gateway ?? new LLMGateway({ config: this.config });
    this.modelAlias = opts.modelAlias ?? this.config.defaultModel;
    this.sessionId = opts.sessionId ?? '';
    this.store = new TaskStore(this.configDir, this.repoKey);
  }

  /** Update host bindings after the main loop/session changes (e.g. /resume). */
  reattach(opts: {
    gateway?: LLMGateway;
    modelAlias?: string;
    sessionId?: string;
    emit?: (event: AgentEvent) => void;
    askTaskPermission?: (req: PermissionRequest) => Promise<PermissionResponse>;
    writeMainSessionEvent?: (name: string, data: unknown) => void;
    onTaskUsage?: (taskId: string, usage: Usage, costUsd: number) => void;
    getMode?: () => Mode;
    confirmSwarmPlan?: (plan: SwarmPlanInfo) => Promise<boolean>;
  }): void {
    if (opts.gateway) this.gateway = opts.gateway;
    if (opts.modelAlias) this.modelAlias = opts.modelAlias;
    if (opts.sessionId) this.sessionId = opts.sessionId;
    const merged = { ...this.opts } as TaskManagerOptions;
    if (opts.emit) merged.emit = opts.emit;
    if (opts.askTaskPermission) merged.askTaskPermission = opts.askTaskPermission;
    if (opts.writeMainSessionEvent) merged.writeMainSessionEvent = opts.writeMainSessionEvent;
    if (opts.onTaskUsage) merged.onTaskUsage = opts.onTaskUsage;
    if (opts.getMode) merged.getMode = opts.getMode;
    if (opts.confirmSwarmPlan) merged.confirmSwarmPlan = opts.confirmSwarmPlan;
    this.opts = merged;
  }

  private get tasksCfg() {
    return this.config.tasks;
  }

  private get swarmCfg() {
    return this.config.swarm;
  }

  private emit(ev: AgentEvent): void {
    try {
      this.opts.emit?.(ev);
    } catch {
      // host errors never break the manager
    }
  }

  private writeMainEvent(name: string, data: unknown): void {
    try {
      this.opts.writeMainSessionEvent?.(name, data);
    } catch {
      // best effort
    }
  }

  private notify(): void {
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) {
      try {
        w();
      } catch {
        // ignore
      }
    }
  }

  private taskEnv(taskId: string): Record<string, string> {
    return { NEKO_TASK_ID: taskId, NEKO_PORT_BASE: String(taskPortBase(taskId)) };
  }

  // ───────────────────────────── records / runtimes ─────────────────────────────

  private refreshRecord(rt: TaskRuntime): void {
    const rec = rt.store.loadRecord(rt.record.meta.id);
    if (rec) rt.record = rec;
  }

  private runtimeFromRecord(store: TaskStore, record: TaskRecord): TaskRuntime {
    const meta = record.meta;
    let info: WorkspaceInfo | null = null;
    if (meta.mode === 'edit' && meta.worktree) {
      const linked = this.linkedPathsFor(meta);
      info = {
        worktree: meta.worktree,
        branch: meta.branch,
        baseCommit: meta.baseRef,
        shadow: Boolean(meta.shadow),
        linkedDirs: linked,
        repoRoot: meta.shadow ? null : meta.repoRoot ?? this.mainCwd,
      };
    }
    const lastReport = record.reports[record.reports.length - 1];
    const verifyTest = lastReport?.report.tests.find((t) => t.note === 'verify');
    return {
      store,
      record,
      info,
      running: false,
      starting: false,
      loop: null,
      abort: null,
      pendingReport: null,
      pendingMessages: [],
      cancelRequested: false,
      timedOut: false,
      finalizing: false,
      events: [],
      patchCache: null,
      parsed: parsePatch(''),
      conflictFiles: [],
      ...(verifyTest ? { lastVerify: { command: verifyTest.command, result: verifyTest.result === 'fail' ? 'fail' : 'pass', note: verifyTest.note } } : {}),
      recordedUsage: { ...record.usage },
      recordedRequests: record.requests,
      staleFlagLocal: false,
    };
  }

  private linkedPathsFor(meta: TaskMeta): string[] {
    if (!meta.worktree) return [];
    const out: string[] = [];
    for (const rel of this.config.tasks?.linkDirs ?? []) {
      if (!rel) continue;
      const abs = path.join(meta.worktree, rel);
      if (fs.existsSync(abs)) out.push(path.resolve(abs));
    }
    return out;
  }

  private rt(id: string): TaskRuntime {
    const r = this.runtimes.get(id);
    if (!r) throw new Error(`Task not found: ${id}`);
    return r;
  }

  async ensurePatch(rt: TaskRuntime): Promise<string> {
    if (rt.patchCache !== null) return rt.patchCache;
    const meta = rt.record.meta;
    if (meta.mode !== 'edit') {
      rt.patchCache = '';
      rt.parsed = parsePatch('');
      return '';
    }
    if (!meta.worktree || !fs.existsSync(meta.worktree)) {
      // Worktree cleaned/removed: fall back to the cumulative patch persisted at last review.
      const stored = rt.store.readCumulativePatch(meta.id);
      rt.patchCache = stored;
      rt.parsed = parsePatch(stored);
      return stored;
    }
    const head = await currentHead(meta.worktree);
    const patch = head ? await diffCommits(meta.worktree, meta.baseRef, head) : '';
    rt.patchCache = patch;
    rt.parsed = parsePatch(patch);
    return patch;
  }

  infoOf(rt: TaskRuntime): TaskInfo {
    const rec = rt.record;
    const meta = rec.meta;
    const decision = rec.decisions[rec.decisions.length - 1];
    const files = rt.parsed.files.map((f) => {
      const rejectedAll = Boolean(decision) && f.hunks.length > 0 && f.hunks.every((h) => hunkInRefs(decision!.rejected, f.path, h));
      const acceptedAll = Boolean(decision) && f.hunks.length > 0 && f.hunks.every((h) => hunkInRefs(decision!.accepted, f.path, h));
      return {
        path: f.path,
        additions: f.additions,
        deletions: f.deletions,
        status: rejectedAll ? ('rejected' as const) : acceptedAll ? ('accepted' as const) : ('undecided' as const),
      };
    });
    const info: TaskInfo = {
      id: meta.id,
      title: meta.title,
      state: rec.state,
      mode: meta.mode,
      round: rec.round,
      parentSessionId: meta.parentSessionId,
      repoKey: meta.repoKey,
      branch: meta.branch,
      worktree: meta.worktree,
      childSessionId: meta.childSessionId,
      files,
      additions: rt.parsed.additions,
      deletions: rt.parsed.deletions,
      costUsd: rec.costUsd,
      usage: rec.usage,
      stale: rt.staleFlagLocal || rec.stale,
      createdAt: meta.createdAt,
      ...(meta.dependsOn && meta.dependsOn.length ? { dependsOn: meta.dependsOn } : {}),
      ...(meta.swarmId ? { swarmId: meta.swarmId } : {}),
      ...(meta.role ? { role: meta.role } : {}),
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.scope && meta.scope.length ? { scope: meta.scope } : {}),
      ...(rt.lastVerify ? { verify: rt.lastVerify } : {}),
      ...(rt.conflictFiles.length ? { conflictFiles: rt.conflictFiles } : {}),
      ...(rec.lastMessage ? { lastMessage: rec.lastMessage } : {}),
      ...(rec.updatedAt ? { updatedAt: rec.updatedAt } : {}),
    };
    return info;
  }

  list(): TaskInfo[] {
    return [...this.runtimes.values()]
      .sort((a, b) => a.record.meta.createdAt.localeCompare(b.record.meta.createdAt))
      .map((rt) => this.infoOf(rt));
  }

  getInfo(id: string): TaskInfo {
    return this.infoOf(this.rt(id));
  }

  getTaskEvents(id: string): AgentEvent[] {
    const r = this.runtimes.get(id);
    return r ? r.events : [];
  }

  get childSessionId(): (id: string) => string | undefined {
    return (id) => this.runtimes.get(id)?.record.meta.childSessionId;
  }

  getWorktreeOf(id: string): string | null {
    return this.runtimes.get(id)?.record.meta.worktree ?? null;
  }

  isRunning(id: string): boolean {
    const r = this.runtimes.get(id);
    return Boolean(r && (r.running || r.starting));
  }

  /** Summary counts for the TUI header: running ▶, waiting-for-human ⏸ (review/conflicted/approval), done ✓. */
  counts(): { running: number; waiting: number; done: number; total: number; pendingApprovals: number; pendingReviews: number } {
    let running = 0;
    let waiting = 0;
    let done = 0;
    let pendingReviews = 0;
    for (const rt of this.runtimes.values()) {
      const s = rt.record.state;
      if (s === 'running' || s === 'merging' || rt.starting) running++;
      else if (s === 'review' || s === 'conflicted') {
        waiting++;
        pendingReviews++;
      } else if (s === 'blocked') waiting++;
      else if (s === 'merged') done++;
    }
    return { running, waiting, done, total: this.runtimes.size, pendingApprovals: this.pendingApprovalCount, pendingReviews };
  }

  private pendingApprovalCount = 0;

  get pendingApprovals(): number {
    return this.pendingApprovalCount;
  }

  private setPendingApprovals(delta: number): void {
    this.pendingApprovalCount = Math.max(0, this.pendingApprovalCount + delta);
    this.notify();
  }

  taskCostLines(): TaskCostLine[] {
    return [...this.runtimes.values()].map((rt) => ({
      id: rt.record.meta.id,
      title: rt.record.meta.title,
      usage: rt.record.usage,
      costUsd: rt.record.costUsd,
      cacheHitRate: cacheHitRate(rt.record.usage),
    }));
  }

  // ───────────────────────────── state transitions ─────────────────────────────

  private setState(rt: TaskRuntime, to: TaskState, reason?: string): void {
    const id = rt.record.meta.id;
    const from = rt.record.state;
    if (from === to) return;
    rt.store.append(id, { type: 'state', ts: nowIso(), from, to, ...(reason ? { reason } : {}) });
    this.refreshRecord(rt);
    this.emit({ type: 'task_update', taskId: id, state: to, title: rt.record.meta.title, ...(reason ? { summary: reason } : {}) });
    this.writeMainEvent('task_state', { taskId: id, state: to, title: rt.record.meta.title, ...(reason ? { reason } : {}) });
    if (to !== 'running' && to !== 'blocked' && to !== 'merging' && to !== 'queued') {
      this.pendingUpdates.push({
        id,
        title: rt.record.meta.title,
        state: to,
        round: rt.record.round,
        ...(reason ? { summary: reason } : {}),
      });
    }
    this.notify();
    if (to === 'merged' || to === 'review' || to === 'rejected' || to === 'failed' || to === 'cancelled') this.schedule();
  }

  // ───────────────────────────── create ─────────────────────────────

  async createTask(input: TaskCreateInput): Promise<TaskInfo> {
    if (this.disposed) throw new Error('TaskManager has been disposed.');
    const title = (input.title ?? '').trim();
    if (!title) throw new Error('title is required');
    const brief: TaskBrief = {
      goal: (input.brief?.goal ?? '').trim(),
      context: input.brief?.context ?? '',
      acceptance: Array.isArray(input.brief?.acceptance) ? input.brief.acceptance.map(String) : [],
      ...(input.brief?.constraints && input.brief.constraints.length ? { constraints: input.brief.constraints.map(String) } : {}),
    };
    if (!brief.goal) throw new Error('brief.goal is required');
    let mode: TaskMode = input.mode === 'readonly' || input.mode === 'edit' ? input.mode : 'edit';
    const agent = input.agent?.trim().toLowerCase();
    if (agent === 'explore' && input.mode === undefined) mode = 'readonly';
    if (mode === 'edit' && this.opts.getMode?.() === 'plan') {
      if (input.mode === 'readonly') mode = 'readonly';
      else throw new Error('Plan mode only allows creating readonly research tasks.');
    }
    const model = input.model?.trim() || this.modelAlias;
    if (!this.config.models[model]) throw new Error(`Unknown model alias "${model}". Available: ${Object.keys(this.config.models).join(', ')}`);
    const dependsOn = (input.dependsOn ?? []).map((d) => d.trim()).filter(Boolean);
    for (const d of dependsOn) {
      if (!this.runtimes.has(d)) throw new Error(`depends_on references unknown task: ${d}`);
    }
    const existing = new Set<string>([...this.runtimes.keys(), ...this.store.ids()]);
    const id = generateTaskId(existing);
    const scope = (input.scope ?? []).map((s) => s.trim()).filter(Boolean);
    const swarmId = input.swarmId?.trim() || undefined;
    const meta: TaskMeta = {
      id,
      title,
      parentSessionId: this.sessionId,
      repoKey: this.repoKey,
      baseRef: '',
      branch: '',
      worktree: null,
      childSessionId: '',
      mode,
      model,
      createdAt: nowIso(),
      repoRoot: this.mainCwd,
      ...(scope.length ? { scope } : {}),
      ...(dependsOn.length ? { dependsOn } : {}),
      ...(swarmId ? { swarmId } : {}),
      ...(input.role ? { role: input.role } : {}),
    };

    let info: WorkspaceInfo | null = null;
    if (mode === 'edit') {
      const res = await prepareWorkspace({
        configDir: this.configDir,
        repoKey: this.repoKey,
        taskId: id,
        mainCwd: this.mainCwd,
        baseRefMode: this.tasksCfg?.baseRef ?? 'head',
        copyIgnored: this.tasksCfg?.copyIgnored ?? [],
        linkDirs: this.tasksCfg?.linkDirs ?? [],
        setup: this.tasksCfg?.setup ?? [],
        shadowMaxFiles: this.tasksCfg?.shadowMaxFiles ?? 20_000,
        env: this.taskEnv(id),
      });
      if (!res.ok) {
        // setup failure after worktree creation is cleaned up inside prepareWorkspace's caller contract
        await this.tryCleanupFailedWorkspace(id, null);
        throw new Error(res.error);
      }
      info = res.info;
      meta.worktree = info.worktree;
      meta.branch = info.branch;
      meta.baseRef = info.baseCommit;
      if (info.shadow) meta.shadow = true;
    }

    // Child session (hidden from /resume because it carries taskId).
    const workdir = mode === 'edit' && meta.worktree ? meta.worktree : this.mainCwd;
    let childSessionId = '';
    try {
      const session = SessionStore.create({
        configDir: this.configDir,
        cwd: workdir,
        model,
        taskId: id,
        parentSessionId: this.sessionId,
      });
      childSessionId = session.id;
    } catch (e) {
      await this.tryCleanupFailedWorkspace(id, info);
      throw new Error(`Failed to create child session: ${(e as Error).message}`);
    }
    meta.childSessionId = childSessionId;

    this.store.create(meta, brief);
    const record = this.store.loadRecord(id);
    if (!record) throw new Error('Failed to persist task record.');
    const rt = this.runtimeFromRecord(this.store, record);
    rt.info = info;
    this.runtimes.set(id, rt);

    this.emit({ type: 'task_update', taskId: id, state: 'queued', title });
    this.writeMainEvent('task_created', { taskId: id, title, mode });
    this.notify();
    this.schedule();
    return this.infoOf(rt);
  }

  private async tryCleanupFailedWorkspace(id: string, info: WorkspaceInfo | null): Promise<void> {
    const branch = `neko/t/${id}`;
    const worktree = info?.worktree ?? worktreePathFor(this.configDir, this.repoKey, id);
    if (!fs.existsSync(worktree)) return;
    let repoRoot: string | null = info?.repoRoot ?? null;
    if (!info) {
      try {
        repoRoot = await gitTopLevel(this.mainCwd);
      } catch {
        repoRoot = null;
      }
    }
    const shadow = info ? info.shadow : !repoRoot;
    try {
      await removeTaskWorktree({
        mainCwd: this.mainCwd,
        repoRoot,
        shadowDir: shadow ? shadowRepoDir(this.configDir, this.repoKey) : null,
        branch,
        worktree,
        keepBranch: false,
      });
    } catch {
      // ignore
    }
  }

  // ───────────────────────────── scheduling ─────────────────────────────

  private depsSatisfied(rt: TaskRuntime): boolean {
    const deps = rt.record.meta.dependsOn ?? [];
    for (const d of deps) {
      const drt = this.runtimes.get(d);
      if (!drt) return false;
      const s = drt.record.state;
      if (s === 'merged') continue;
      if (this.swarmCfg?.unblockOn === 'review' && s === 'review') continue;
      return false;
    }
    return true;
  }

  private runningCount(filter?: (rt: TaskRuntime) => boolean): number {
    let n = 0;
    for (const rt of this.runtimes.values()) {
      if (!(rt.running || rt.starting)) continue;
      if (filter && !filter(rt)) continue;
      n++;
    }
    return n;
  }

  private schedule(): void {
    if (this.disposed) return;
    const max = Math.max(1, this.tasksCfg?.maxConcurrent ?? 2);
    for (const rt of this.runtimes.values()) {
      if (this.runningCount() >= max) break;
      if (rt.record.state !== 'queued' || rt.running || rt.starting) continue;
      if (!this.depsSatisfied(rt)) continue;
      const swarmId = rt.record.meta.swarmId;
      if (swarmId) {
        const swarmMax = Math.max(1, this.swarmCfg?.maxAgents ?? 4);
        if (this.runningCount((r) => r.record.meta.swarmId === swarmId) >= swarmMax) continue;
      }
      this.startTask(rt);
    }
  }

  private startTask(rt: TaskRuntime): void {
    if (rt.running || rt.starting || this.disposed) return;
    rt.starting = true;
    const meta = rt.record.meta;
    const brief = rt.record.briefs[0]?.brief ?? { goal: meta.title, context: '', acceptance: [] };
    const roleNote = meta.role
      ? `你是蜂群成员「${meta.role}」${meta.swarmId ? `（swarm ${meta.swarmId}）` : ''}。用 board_post / board_read 广播信息，用 send_message 私信其他成员或 lead。`
      : undefined;
    const text = buildBriefPrompt(meta, brief, 1, { worktree: meta.worktree, mainCwd: this.mainCwd, ...(roleNote ? { roleNote } : {}) });
    void this.runTask(rt, text).catch((e) => this.failTask(rt, (e as Error)?.message ?? String(e)));
  }

  private failTask(rt: TaskRuntime, error: string): void {
    rt.running = false;
    rt.starting = false;
    rt.lastError = error;
    if (!TERMINAL_STATES.includes(rt.record.state)) {
      try {
        this.setState(rt, 'failed', error.slice(0, 400));
      } catch {
        // ignore
      }
    }
    this.emit({ type: 'notice', text: `任务 ${rt.record.meta.id} 失败：${error.slice(0, 200)}`, level: 'error' });
  }

  // ───────────────────────────── running a task ─────────────────────────────

  private async buildChildLoop(rt: TaskRuntime): Promise<AgentLoop> {
    const meta = rt.record.meta;
    const workdir = meta.mode === 'edit' && meta.worktree ? meta.worktree : this.mainCwd;
    let session: SessionStore;
    try {
      session = SessionStore.open(this.configDir, meta.childSessionId);
    } catch {
      session = SessionStore.create({
        configDir: this.configDir,
        cwd: workdir,
        model: meta.model || this.modelAlias,
        taskId: meta.id,
        parentSessionId: meta.parentSessionId,
        ...(meta.childSessionId ? { id: meta.childSessionId } : {}),
      });
    }
    const loaded = session.load();
    const resume = loaded.messages.length > 0 ? loaded : undefined;
    const linked = this.linkedPathsFor(meta);
    const loop = new AgentLoop({
      config: this.config,
      cwd: workdir,
      session,
      ...(resume ? { resume } : {}),
      modelAlias: meta.model || this.modelAlias,
      mode: 'normal',
      guiEnabled: false,
      gateway: this.gateway,
      emit: (ev) => this.onChildEvent(rt, ev),
      askPermission: (req) => this.askTaskPermission(rt, req),
      nonInteractive: this.opts.nonInteractive,
      autoApproveAll: this.opts.autoApproveAll,
      depth: 1,
      roleLabel: `task ${meta.id}`,
      taskId: meta.id,
      taskTitle: meta.title,
      taskChild: true,
      readonlyChild: meta.mode === 'readonly',
      ...(meta.mode === 'edit' && meta.worktree ? { confineToCwd: meta.worktree, mainWorkspace: this.mainCwd, readonlyPaths: linked } : {}),
      maxTurns: this.tasksCfg?.defaults?.maxTurns ?? 40,
      taskApi: this.childApi(rt),
    });
    await loop.init();
    return loop;
  }

  private async runTask(rt: TaskRuntime, text: string): Promise<void> {
    const id = rt.record.meta.id;
    if (rt.running) {
      rt.pendingMessages.push(text);
      return;
    }
    rt.starting = false;
    rt.running = true;
    rt.cancelRequested = false;
    rt.timedOut = false;
    rt.lastError = undefined;
    rt.abort = new AbortController();
    this.setState(rt, 'running');
    if (rt.pendingMessages.length) {
      const pending = rt.pendingMessages.splice(0);
      text = `${text}\n\n${buildInboxMessage(pending.map((m) => ({ from: 'user', ts: Date.now(), body: m })))}`;
    }

    let timeoutHandle: NodeJS.Timeout | null = null;
    try {
      if (!rt.loop) rt.loop = await this.buildChildLoop(rt);
      const loop = rt.loop;
      const timeoutMin = this.tasksCfg?.defaults?.timeoutMin ?? 60;
      if (timeoutMin > 0) {
        timeoutHandle = setTimeout(() => {
          rt.timedOut = true;
          try {
            loop.abort();
          } catch {
            // ignore
          }
          try {
            rt.abort?.abort();
          } catch {
            // ignore
          }
        }, Math.max(1, timeoutMin) * 60_000);
      }

      let current = text;
      let stop: StopReason = 'end_turn';
      for (let roundTrip = 0; roundTrip < 20; roundTrip++) {
        rt.pendingReport = null;
        stop = await loop.submit(current, { signal: rt.abort.signal });
        this.reconcileUsage(rt, loop);
        if (rt.cancelRequested || rt.timedOut) break;
        if (rt.pendingReport) break;
        if (stop === 'error' || stop === 'aborted' || stop === 'max_turns') break;
        if (stop === 'aborted') break;
        if (rt.pendingMessages.length) {
          const msgs = rt.pendingMessages.splice(0);
          current = buildInboxMessage(msgs.map((m) => ({ from: 'user', ts: Date.now(), body: m })));
          continue;
        }
        break;
      }

      if (rt.cancelRequested) {
        this.setState(rt, 'cancelled', 'cancelled by user');
      } else if (rt.timedOut) {
        await this.finalizeSynthesized(rt, `超时中断（${this.tasksCfg?.defaults?.timeoutMin ?? 60} 分钟）`);
      } else if (rt.pendingReport) {
        const rep = rt.pendingReport;
        rt.pendingReport = null;
        await this.finalizeTask(rt, rep);
      } else if (stop === 'error') {
        const err = rt.lastError || 'LLM error';
        this.setState(rt, 'failed', err.slice(0, 400));
      } else if (stop === 'max_turns') {
        await this.finalizeSynthesized(rt, `轮数用完（maxTurns=${this.tasksCfg?.defaults?.maxTurns ?? 40}）`);
      } else {
        // Model ended without calling task_report: synthesize a report from the last message.
        await this.finalizeSynthesized(rt, '未正式提交报告');
      }
    } catch (e) {
      if (rt.cancelRequested) this.setState(rt, 'cancelled', 'cancelled by user');
      else this.failTask(rt, (e as Error)?.message ?? String(e));
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      rt.running = false;
      rt.starting = false;
      rt.abort = null;
      void id;
      this.notify();
      this.schedule();
    }
  }

  private onChildEvent(rt: TaskRuntime, ev: AgentEvent): void {
    rt.events.push(ev);
    if (rt.events.length > MAX_EVENTS_PER_TASK) rt.events.splice(0, rt.events.length - MAX_EVENTS_PER_TASK);
    if (ev.type === 'usage') this.recordUsage(rt, ev.usage);
    if (ev.type === 'error') rt.lastError = ev.error;
    this.emit({ type: 'task_event', taskId: rt.record.meta.id, event: ev });
  }

  private recordUsage(rt: TaskRuntime, usage: Usage): void {
    const meta = rt.record.meta;
    let cost = 0;
    try {
      const modelCfg = this.config.models[meta.model || this.modelAlias];
      const pricing = resolvePricing(this.config, modelCfg, meta.model || this.modelAlias);
      cost = computeCost(usage, pricing);
    } catch {
      cost = 0;
    }
    const id = meta.id;
    rt.store.append(id, { type: 'usage', ts: nowIso(), usage, costUsd: cost });
    rt.recordedUsage = {
      inputTokens: rt.recordedUsage.inputTokens + usage.inputTokens,
      outputTokens: rt.recordedUsage.outputTokens + usage.outputTokens,
      cacheReadTokens: rt.recordedUsage.cacheReadTokens + usage.cacheReadTokens,
      cacheWriteTokens: rt.recordedUsage.cacheWriteTokens + usage.cacheWriteTokens,
    };
    rt.recordedRequests += 1;
    this.refreshRecord(rt);
    try {
      this.opts.onTaskUsage?.(id, usage, cost);
    } catch {
      // ignore
    }
  }

  /** Account for requests that did not emit a usage event (e.g. compaction calls) at the end of a submit. */
  private reconcileUsage(rt: TaskRuntime, loop: AgentLoop): void {
    const s: SessionStats = loop.stats;
    const residual: Usage = {
      inputTokens: s.inputTokens - rt.recordedUsage.inputTokens,
      outputTokens: s.outputTokens - rt.recordedUsage.outputTokens,
      cacheReadTokens: s.cacheReadTokens - rt.recordedUsage.cacheReadTokens,
      cacheWriteTokens: s.cacheWriteTokens - rt.recordedUsage.cacheWriteTokens,
    };
    if (residual.inputTokens > 0 || residual.outputTokens > 0 || residual.cacheReadTokens > 0 || residual.cacheWriteTokens > 0) {
      const beforeCost = rt.record.costUsd;
      // Cost of residual requests is unknown in detail; attribute loop's remaining cost when available.
      const residualCost = Math.max(0, s.costUsd - beforeCost);
      const meta = rt.record.meta;
      let cost = residualCost;
      if (cost === 0) {
        try {
          const pricing = resolvePricing(this.config, this.config.models[meta.model || this.modelAlias], meta.model || this.modelAlias);
          cost = computeCost(residual, pricing);
        } catch {
          cost = 0;
        }
      }
      rt.store.append(meta.id, { type: 'usage', ts: nowIso(), usage: residual, costUsd: cost });
      rt.recordedUsage = {
        inputTokens: rt.recordedUsage.inputTokens + residual.inputTokens,
        outputTokens: rt.recordedUsage.outputTokens + residual.outputTokens,
        cacheReadTokens: rt.recordedUsage.cacheReadTokens + residual.cacheReadTokens,
        cacheWriteTokens: rt.recordedUsage.cacheWriteTokens + residual.cacheWriteTokens,
      };
      rt.recordedRequests += 1;
      this.refreshRecord(rt);
      try {
        this.opts.onTaskUsage?.(meta.id, residual, cost);
      } catch {
        // ignore
      }
    }
  }

  private async askTaskPermission(rt: TaskRuntime, req: PermissionRequest): Promise<PermissionResponse> {
    if (this.opts.autoApproveAll) return { decision: 'allow_once' };
    if (this.opts.nonInteractive || !this.opts.askTaskPermission) return { decision: 'deny' };
    const id = rt.record.meta.id;
    const wasBlocked = rt.record.state === 'running';
    if (wasBlocked) this.setState(rt, 'blocked', `waiting for approval: ${req.toolName} ${req.summary.slice(0, 80)}`);
    this.setPendingApprovals(1);
    let resp: PermissionResponse;
    try {
      resp = await this.opts.askTaskPermission({ ...req, taskId: id, taskTitle: rt.record.meta.title });
    } catch {
      resp = { decision: 'deny' };
    } finally {
      this.setPendingApprovals(-1);
    }
    if (!rt.cancelRequested && rt.running && rt.record.state === 'blocked') {
      this.setState(rt, 'running', 'approval resolved');
    }
    return resp;
  }

  // ───────────────────────────── reporting / finalizing ─────────────────────────────

  private async finalizeTask(rt: TaskRuntime, rawReport: TaskReport, opts: { synthesized?: string } = {}): Promise<void> {
    if (rt.finalizing) return;
    rt.finalizing = true;
    const meta = rt.record.meta;
    const id = meta.id;
    try {
      const round = rt.record.round;
      const report: TaskReport = {
        summary: rawReport.summary || '(no summary)',
        filesChanged: Array.isArray(rawReport.filesChanged) ? [...rawReport.filesChanged] : [],
        tests: Array.isArray(rawReport.tests) ? rawReport.tests.map((t) => ({ ...t })) : [],
        openQuestions: Array.isArray(rawReport.openQuestions) ? [...rawReport.openQuestions] : [],
        risks: Array.isArray(rawReport.risks) ? [...rawReport.risks] : [],
      };
      if (opts.synthesized) {
        report.risks.push(opts.synthesized);
        report.risks.push('未正式提交报告（synthesized from last assistant message）');
      }

      let commit = '';
      let patch = '';
      if (meta.mode === 'edit' && meta.worktree) {
        const message = `task ${id} round ${round}: ${meta.title}\n\n${report.summary.slice(0, 1500)}\n\nNeko-Task: ${id}\nNeko-Round: ${round}`;
        const res = await commitWorktree(meta.worktree, message);
        if (!res.ok) {
          this.setState(rt, 'failed', `git commit failed: ${res.error ?? 'unknown error'}`);
          return;
        }
        commit = res.commit;
        const prevReport = rt.record.reports[rt.record.reports.length - 1];
        const prevCommit = prevReport?.commit || meta.baseRef;
        const roundDiff = prevCommit && commit && prevCommit !== commit ? await diffCommits(meta.worktree, prevCommit, commit) : '';
        rt.store.writePatch(id, round, roundDiff);
        patch = await diffCommits(meta.worktree, meta.baseRef, commit);
        rt.store.writeCumulativePatch(id, patch);
        rt.patchCache = patch;
        rt.parsed = parsePatch(patch);
        const changed = rt.parsed.files.map((f) => f.path);
        if (changed.length) report.filesChanged = changed;

        // Owned-scope check for swarm members: warn + auto board post, never block.
        if (meta.scope && meta.scope.length && meta.swarmId) {
          const owners = meta.scope.map((g) => globToRegExp(g));
          const outside = changed.filter((f) => !owners.some((re) => re.test(f)));
          if (outside.length) {
            const msg = `${id} 改了不属于自己拥有的文件: ${outside.join(', ')}`;
            report.risks.push(`scope: ${msg}`);
            try {
              rt.store.appendBoard(meta.swarmId, { ts: Date.now(), from: meta.role || id, topic: 'scope-warning', body: msg });
            } catch {
              // ignore
            }
          }
        }
      } else if (meta.mode === 'edit') {
        rt.patchCache = '';
        rt.parsed = parsePatch('');
      }

      // Optional verify command (CI-like badge, does not block review).
      if (meta.mode === 'edit' && meta.worktree && this.tasksCfg?.verify?.trim()) {
        const cmd = this.tasksCfg.verify.trim();
        try {
          const vr = await runShellCommand(cmd, { cwd: meta.worktree, timeoutMs: 600_000, env: this.taskEnv(id) });
          const result: 'pass' | 'fail' = vr.exitCode === 0 && !vr.timedOut ? 'pass' : 'fail';
          rt.lastVerify = { command: cmd, result, note: 'verify' };
          report.tests.push({ command: cmd, result, note: 'verify' });
        } catch (e) {
          rt.lastVerify = { command: cmd, result: 'fail', note: 'verify' };
          report.tests.push({ command: cmd, result: 'fail', note: `verify error: ${(e as Error).message}`.slice(0, 200) });
        }
      }

      // Mark older comments as outdated when the new round touched the referenced lines.
      if (round > 1) {
        const prevReport = rt.record.reports[rt.record.reports.length - 1];
        const prevCommit = prevReport?.commit;
        if (prevCommit && commit && meta.worktree && prevCommit !== commit) {
          const rdiff = await diffCommits(meta.worktree, prevCommit, commit);
          const changedLines = this.changedLinesMap(rdiff);
          for (const c of rt.record.comments) {
            if (c.outdated || c.round >= round) continue;
            const lines = changedLines.get(c.file);
            let outdated = false;
            if (lines) {
              if (c.line === undefined) outdated = lines.size > 0;
              else if (lines.has(c.line)) outdated = true;
            }
            if (outdated) {
              rt.store.append(id, {
                type: 'review_comment',
                ts: nowIso(),
                round: c.round,
                id: c.id,
                file: c.file,
                ...(c.hunk ? { hunk: c.hunk } : {}),
                ...(c.line !== undefined ? { line: c.line } : {}),
                body: c.body,
                ...(c.by === 'ai' ? { by: 'ai' as const } : {}),
                outdated: true,
              });
            }
          }
        }
      }

      rt.store.append(id, { type: 'report', ts: nowIso(), round, report, commit });
      this.refreshRecord(rt);
      rt.conflictFiles = [];
      this.setState(rt, 'review', report.summary.replace(/\s+/g, ' ').slice(0, 160));

      if (meta.swarmId && meta.role) {
        // Each swarm member sends the lead a completion note with its report summary.
        this.deliverLeadMessage(meta.role, `任务 ${id}（${meta.title}）进入审阅（round ${round}）：${report.summary.replace(/\s+/g, ' ').slice(0, 400)}`);
      }
    } finally {
      rt.finalizing = false;
      this.notify();
    }
  }

  private changedLinesMap(patch: string): Map<string, Set<number>> {
    const map = new Map<string, Set<number>>();
    for (const f of parsePatch(patch).files) {
      const set = new Set<number>();
      for (const h of f.hunks) {
        let newLine = h.newStart;
        for (const l of h.lines) {
          if (l.startsWith('+')) {
            set.add(newLine);
            newLine++;
          } else if (l.startsWith('-')) {
            set.add(newLine);
          } else if (l.startsWith(' ')) {
            newLine++;
          }
        }
      }
      map.set(f.path, set);
    }
    return map;
  }

  private async finalizeSynthesized(rt: TaskRuntime, note: string): Promise<void> {
    const meta = rt.record.meta;
    let text = '';
    if (rt.loop) {
      for (let i = rt.loop.history.length - 1; i >= 0; i--) {
        const m = rt.loop.history[i];
        if (m.role !== 'assistant') continue;
        const t = m.content
          .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
          .map((b) => b.text)
          .join('\n')
          .trim();
        if (t) {
          text = t;
          break;
        }
      }
    }
    const report: TaskReport = {
      summary: text ? `${note}\n\n${text.slice(0, 3000)}` : `${note}（${meta.title}）`,
      filesChanged: [],
      tests: [],
      openQuestions: [],
      risks: [note],
    };
    await this.finalizeTask(rt, normalizeReport(report), { synthesized: note });
  }

  // ───────────────────────────── main-agent actions ─────────────────────────────

  private cleanupsFor(rt: TaskRuntime, keepBranch: boolean): Promise<void> {
    const meta = rt.record.meta;
    if (meta.mode !== 'edit' || !meta.worktree) return Promise.resolve();
    const repoRoot = meta.shadow ? null : meta.repoRoot ?? this.mainCwd;
    return removeTaskWorktree({
      mainCwd: meta.repoRoot ?? this.mainCwd,
      repoRoot,
      shadowDir: meta.shadow ? shadowRepoDir(this.configDir, meta.repoKey) : null,
      branch: meta.branch,
      worktree: meta.worktree,
      keepBranch,
    });
  }

  async mergeTask(
    id: string,
    opts: { strategy?: MergeStrategy; accepted?: HunkRef[]; rejected?: HunkRef[]; dryRun?: boolean } = {},
  ): Promise<MergeResult> {
    const rt = this.rt(id);
    const state = rt.record.state;
    if (state !== 'review' && state !== 'conflicted') {
      return { ok: false, state, error: `Task ${id} is in state "${state}"; only review or conflicted tasks can be merged.` };
    }
    if (rt.record.meta.mode === 'readonly') {
      await this.cleanupsFor(rt, true);
      this.setState(rt, 'merged', 'readonly task accepted');
      this.writeMainEvent('task_merged', { taskId: id, title: rt.record.meta.title, files: [] });
      return { ok: true, state: 'merged', files: [] };
    }
    if ((opts.accepted || opts.rejected) && !opts.dryRun) {
      this.saveDecision(id, opts.accepted ?? [], opts.rejected ?? []);
    }
    const meta = rt.record.meta;
    if (!meta.worktree) return { ok: false, state, error: 'Task has no worktree.' };
    const strategy: MergeStrategy = opts.strategy ?? this.tasksCfg?.mergeStrategy ?? 'apply';
    const fullPatch = await this.ensurePatch(rt);
    const decision = rt.record.decisions[rt.record.decisions.length - 1];
    const filteredPatch = filterPatch(fullPatch, decision ?? null);
    const files = parsePatch(filteredPatch).files.map((f) => f.path);
    if (fullPatch.trim() && !filteredPatch.trim()) {
      return { ok: false, state, error: 'All hunks were rejected — nothing to merge. Accept at least one hunk or reject the task.' };
    }
    if (!fullPatch.trim()) {
      // No changes at all: nothing to apply.
      if (opts.dryRun) return { ok: true, state, files: [] };
      await this.cleanupsFor(rt, this.tasksCfg?.keepBranches ?? false);
      rt.conflictFiles = [];
      rt.store.append(id, { type: 'merge', ts: nowIso(), strategy, result: 'applied', files: [] });
      this.refreshRecord(rt);
      this.setState(rt, 'merged', 'no changes to apply');
      this.writeMainEvent('task_merged', { taskId: id, title: meta.title, files: [] });
      this.markStaleOthers(rt, []);
      return { ok: true, state: 'merged', files: [] };
    }

    const shadow = Boolean(meta.shadow);
    const repoRoot = shadow ? null : meta.repoRoot ?? (await gitTopLevel(this.mainCwd));
    const mainCwd = meta.repoRoot ?? this.mainCwd;

    if ((strategy === 'merge' || strategy === 'squash') && decision?.rejected?.length) {
      return { ok: false, state, error: `Merge strategy "${strategy}" requires accepting every hunk; use the "apply" strategy for partial merges.` };
    }
    if (strategy === 'merge' || strategy === 'squash') {
      if (shadow) return { ok: false, state, error: `Merge strategy "${strategy}" needs a git repository; use "apply".` };
      if (await isDirty(mainCwd)) {
        return { ok: false, state, error: 'Main workspace has uncommitted changes; commit or stash them first, or use the "apply" strategy.' };
      }
    }

    const mergePatchFile = path.join(rt.store.patchesDir(id), 'merge.patch');
    fs.mkdirSync(rt.store.patchesDir(id), { recursive: true });
    fs.writeFileSync(mergePatchFile, filteredPatch.endsWith('\n') ? filteredPatch : filteredPatch + '\n', 'utf8');

    const toConflict = (stderr: string, filesList: string[]): MergeResult => {
      const cf = conflictedFilesFromError(stderr, filteredPatch);
      rt.conflictFiles = cf.length ? cf : filesList;
      rt.store.append(id, { type: 'merge', ts: nowIso(), strategy, result: 'conflict', files: rt.conflictFiles });
      this.refreshRecord(rt);
      this.setState(rt, 'conflicted', `merge conflict: ${rt.conflictFiles.join(', ')}`);
      return { ok: false, state: 'conflicted', conflicted: true, conflictFiles: rt.conflictFiles, error: stderr.trim().slice(0, 600) || 'patch does not apply cleanly' };
    };

    const check = await applyPatchToMain(mainCwd, mergePatchFile, { checkOnly: true, shadow, repoRoot });
    if (!check.ok) {
      if (opts.dryRun) {
        const out = `${check.stderr}\n${check.stdout}`;
        const cf = conflictedFilesFromError(out, filteredPatch);
        return {
          ok: false,
          state,
          conflicted: true,
          conflictFiles: cf.length ? cf : files,
          error: out.trim().slice(0, 600) || 'patch does not apply cleanly',
        };
      }
      this.setState(rt, 'merging');
      return toConflict(`${check.stderr}\n${check.stdout}`, files);
    }
    if (opts.dryRun) {
      return { ok: true, state, files };
    }
    this.setState(rt, 'merging');

    if (strategy === 'merge' || strategy === 'squash') {
      const mr = await mergeBranch(mainCwd, meta.branch, strategy, repoRoot);
      if (!mr.ok) {
        if (strategy === 'merge') {
          try {
            await runGit(['merge', '--abort'], { cwd: mainCwd, timeoutMs: 15_000 });
          } catch {
            // ignore
          }
        }
        return toConflict(`${mr.stderr}\n${mr.stdout}`, files);
      }
    } else {
      const apply = await applyPatchToMain(mainCwd, mergePatchFile, { checkOnly: false, shadow, repoRoot });
      if (!apply.ok) {
        return toConflict(`${apply.stderr}\n${apply.stdout}`, files);
      }
      if (strategy === 'apply-commit') {
        const summary = rt.record.reports[rt.record.reports.length - 1]?.report.summary ?? rt.record.meta.title;
        const cm = await commitMain(mainCwd, `Merge task ${id}: ${meta.title}\n\n${summary.slice(0, 1500)}\n\nNeko-Task: ${id}`);
        if (!cm.ok) {
          rt.store.append(id, { type: 'merge', ts: nowIso(), strategy, result: 'applied', files });
          this.refreshRecord(rt);
          this.setState(rt, 'review', `changes applied but commit failed: ${cm.error ?? ''}`);
          return { ok: false, state: 'review', error: `Changes were applied and staged, but git commit failed: ${cm.error ?? ''}` };
        }
      }
    }

    rt.store.append(id, { type: 'merge', ts: nowIso(), strategy, result: 'applied', files });
    this.refreshRecord(rt);
    rt.conflictFiles = [];
    await this.cleanupsFor(rt, this.tasksCfg?.keepBranches ?? false);
    rt.info = null;
    this.setState(rt, 'merged', `merged with strategy ${strategy}`);
    this.writeMainEvent('task_merged', { taskId: id, title: meta.title, files });
    this.markStaleOthers(rt, files);
    try {
      await rt.loop?.dispose();
    } catch {
      // ignore
    }
    rt.loop = null;
    return { ok: true, state: 'merged', files };
  }

  /**
   * Conflict option "我自己解决": apply the filtered patch to the main worktree WITHOUT dry-run,
   * so git writes conflict markers and the user resolves them by hand. Main IS modified on purpose.
   */
  async applyToMainManually(id: string): Promise<{ ok: boolean; files: string[]; conflict?: boolean; error?: string }> {
    const rt = this.rt(id);
    const state = rt.record.state;
    if (state !== 'conflicted' && state !== 'review') {
      return { ok: false, files: [], error: `Task ${id} is in state "${state}"; only conflicted or review tasks can be applied manually.` };
    }
    const meta = rt.record.meta;
    if (meta.mode === 'readonly' || !meta.worktree) return { ok: false, files: [], error: 'Task has no worktree.' };
    const strategy: MergeStrategy = this.tasksCfg?.mergeStrategy ?? 'apply';
    const fullPatch = await this.ensurePatch(rt);
    const decision = rt.record.decisions[rt.record.decisions.length - 1];
    const filteredPatch = filterPatch(fullPatch, decision ?? null);
    const files = parsePatch(filteredPatch).files.map((f) => f.path);
    if (!filteredPatch.trim()) return { ok: false, files: [], error: 'Nothing to apply (all hunks rejected or empty patch).' };
    if (meta.shadow) return { ok: false, files: [], error: 'Manual conflict resolution needs a git repository.' };
    const repoRoot = meta.repoRoot ?? (await gitTopLevel(this.mainCwd));
    const mainCwd = meta.repoRoot ?? this.mainCwd;
    const mergePatchFile = path.join(rt.store.patchesDir(id), 'merge.patch');
    fs.mkdirSync(rt.store.patchesDir(id), { recursive: true });
    fs.writeFileSync(mergePatchFile, filteredPatch.endsWith('\n') ? filteredPatch : filteredPatch + '\n', 'utf8');
    const r = await applyPatchToMain(mainCwd, mergePatchFile, { checkOnly: false, shadow: false, repoRoot });
    let changed: string[] = [];
    try {
      const st = await runGit(['diff', '--name-only'], { cwd: mainCwd, timeoutMs: 15_000 });
      changed = st.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      // ignore
    }
    const appliedAny = r.ok || changed.length > 0 || /with conflicts/i.test(`${r.stdout}\n${r.stderr}`);
    if (!appliedAny) {
      return { ok: false, files, error: (r.stderr || r.stdout || 'git apply failed').trim().slice(0, 600) };
    }
    if (r.ok) {
      rt.store.append(id, { type: 'merge', ts: nowIso(), strategy, result: 'applied', files });
      this.refreshRecord(rt);
      rt.conflictFiles = [];
      await this.cleanupsFor(rt, this.tasksCfg?.keepBranches ?? false);
      rt.info = null;
      this.setState(rt, 'merged', 'applied manually to main');
      this.writeMainEvent('task_merged', { taskId: id, title: meta.title, files });
      this.markStaleOthers(rt, files);
      return { ok: true, files };
    }
    rt.store.append(id, { type: 'merge', ts: nowIso(), strategy, result: 'conflict', files });
    this.refreshRecord(rt);
    rt.conflictFiles = changed.length ? changed : files;
    this.setState(rt, 'conflicted', `applied to main with conflict markers for manual resolution: ${rt.conflictFiles.join(', ')}`);
    return { ok: true, files, conflict: true };
  }

  private markStaleOthers(mergedRt: TaskRuntime, files: string[]): void {
    if (!files.length) return;
    const set = new Set(files);
    for (const other of this.runtimes.values()) {
      if (other === mergedRt) continue;
      if (other.record.state !== 'review') continue;
      if (other.record.meta.mode !== 'edit') continue;
      const parsed = other.parsed;
      const overlap = parsed.files.map((f) => f.path).filter((p) => set.has(p));
      if (overlap.length) {
        other.staleFlagLocal = true;
        try {
          other.store.append(other.record.meta.id, { type: 'stale', ts: nowIso(), files: overlap });
          this.refreshRecord(other);
        } catch {
          // ignore
        }
        this.emit({
          type: 'task_update',
          taskId: other.record.meta.id,
          state: 'review',
          title: other.record.meta.title,
          summary: `mainline changed (${overlap.join(', ')}) — merge may conflict`,
        });
        this.notify();
      }
    }
  }

  /** Let the child follow the mainline after a conflict (or stale review): merge main HEAD into the worktree. */
  async followMainline(id: string): Promise<string> {
    const rt = this.rt(id);
    const meta = rt.record.meta;
    const state = rt.record.state;
    if (state !== 'conflicted' && state !== 'review') throw new Error(`Task ${id} is in state "${state}"; follow-mainline needs review or conflicted.`);
    if (meta.mode !== 'edit' || !meta.worktree) throw new Error('Readonly tasks have no worktree to update.');
    if (meta.shadow) throw new Error('follow-mainline is not supported for shadow (non-git) workspaces.');
    const repoRoot = meta.repoRoot ?? this.mainCwd;
    const mainHead = await currentHead(repoRoot);
    if (!mainHead) throw new Error('Main workspace has no HEAD commit.');
    const merged = await mergeMainIntoWorktree(meta.worktree, mainHead);
    // The task diff is now computed relative to the new mainline commit.
    const newMeta: TaskMeta = { ...meta, baseRef: mainHead };
    rt.store.append(id, { type: 'task_meta', ts: nowIso(), meta: newMeta });
    this.refreshRecord(rt);
    rt.patchCache = null;
    rt.conflictFiles = [];
    const lines: string[] = [];
    lines.push(`主线有新提交（${mainHead.slice(0, 10)}）已合入你的 worktree。`);
    if (merged.conflicts.length) {
      lines.push('以下文件有合并冲突，需要你解决（删除冲突标记 <<<<<<< / ======= / >>>>>>>，保留双方正确的改动）：');
      for (const c of merged.conflicts) lines.push(`- ${c}`);
      lines.push('解决后运行相关测试，然后调用 task_report 重新提交。');
    } else {
      lines.push('没有产生冲突。请检查改动仍然正确（必要时运行测试），然后调用 task_report 提交。');
    }
    const text = lines.join('\n');
    void this.runTask(rt, text).catch((e) => this.failTask(rt, (e as Error)?.message ?? String(e)));
    return text;
  }

  async rejectTask(id: string, reason?: string): Promise<string> {
    const rt = this.rt(id);
    const state = rt.record.state;
    if (state !== 'review' && state !== 'conflicted' && state !== 'interrupted' && state !== 'failed') {
      throw new Error(`Task ${id} is in state "${state}"; only review/conflicted/interrupted/failed tasks can be rejected (use cancel for running tasks).`);
    }
    try {
      rt.loop?.abort();
    } catch {
      // ignore
    }
    if (state === 'interrupted' || state === 'failed') {
      this.setState(rt, 'rejected', reason ?? 'rejected by user');
    } else {
      this.setState(rt, 'rejected', reason ?? 'rejected by user');
    }
    await this.cleanupsFor(rt, this.tasksCfg?.keepBranches ?? false);
    rt.info = null;
    try {
      await rt.loop?.dispose();
    } catch {
      // ignore
    }
    rt.loop = null;
    return `Task ${id} rejected; worktree removed${this.tasksCfg?.keepBranches ? ' (branch kept)' : ' and branch deleted'}.`;
  }

  async cancelTask(id: string): Promise<string> {
    const rt = this.rt(id);
    const state = rt.record.state;
    if (TERMINAL_STATES.includes(state)) throw new Error(`Task ${id} is already ${state}.`);
    if (state === 'review' || state === 'conflicted') throw new Error(`Task ${id} is in review; use reject instead.`);
    rt.cancelRequested = true;
    rt.pendingMessages = [];
    try {
      rt.loop?.abort();
    } catch {
      // ignore
    }
    try {
      rt.abort?.abort();
    } catch {
      // ignore
    }
    if (!rt.running && !rt.starting) {
      this.setState(rt, 'cancelled', 'cancelled by user');
    }
    return `Task ${id} cancelled.`;
  }

  async messageTask(id: string, message: string): Promise<string> {
    const rt = this.rt(id);
    const text = message.trim();
    if (!text) throw new Error('message is required');
    const state = rt.record.state;
    if (TERMINAL_STATES.includes(state)) throw new Error(`Task ${id} has ended (${state}); create a new task or retry instead.`);
    if (rt.running || rt.starting) {
      rt.pendingMessages.push(text);
      return `Message queued for task ${id}; the child will receive it at its next turn.`;
    }
    if (state === 'queued') {
      rt.pendingMessages.push(text);
      return `Message queued for task ${id}; it will be delivered when the task starts.`;
    }
    if (state === 'review' || state === 'interrupted' || state === 'blocked' || state === 'failed' || state === 'conflicted') {
      void this.runTask(rt, text).catch((e) => this.failTask(rt, (e as Error)?.message ?? String(e)));
      return `Message delivered to task ${id}; it is resuming.`;
    }
    rt.pendingMessages.push(text);
    return `Message queued for task ${id}.`;
  }

  async requestChanges(id: string, opts: { comments?: ReviewComment[]; rejected?: HunkRef[]; general?: string[] } = {}): Promise<string> {
    const rt = this.rt(id);
    const state = rt.record.state;
    if (state !== 'review' && state !== 'conflicted') throw new Error(`Task ${id} is in state "${state}"; request-changes needs review or conflicted.`);
    if (rt.running || rt.finalizing) throw new Error(`Task ${id} is busy.`);
    const rec = rt.record;
    const round = rec.round;
    const decision = rec.decisions[rec.decisions.length - 1];
    const rejected = opts.rejected ?? decision?.rejected ?? [];
    const comments = (opts.comments ?? rec.comments).filter((c) => !c.outdated);
    const general = (opts.general ?? []).map((g) => g.trim()).filter(Boolean);
    if (!comments.length && !rejected.length && !general.length) {
      throw new Error('没有未解决的评论或被拒绝的 hunk：请先添加评论/拒绝 hunk，或直接合并（m）。');
    }
    const newRound = round + 1;
    // Bump the round with a brief entry carrying the same brief.
    const brief = rec.briefs[0]?.brief ?? { goal: rec.meta.title, context: '', acceptance: [] };
    rt.store.append(id, { type: 'brief', ts: nowIso(), round: newRound, brief });
    this.refreshRecord(rt);
    const text = buildReviewPrompt({ round, comments, rejected, general });
    // Pending queued messages from the user are folded in as general notes.
    let toSend = text;
    if (rt.pendingMessages.length) {
      const pending = rt.pendingMessages.splice(0);
      toSend = `${text}\n\n${pending.join('\n')}`;
    }
    void this.runTask(rt, toSend).catch((e) => this.failTask(rt, (e as Error)?.message ?? String(e)));
    return `Round ${newRound} requested for task ${id}; the child is revising in the same session.`;
  }

  async retryTask(id: string): Promise<TaskInfo> {
    const rt = this.rt(id);
    const rec = rt.record;
    const brief = rec.briefs[0]?.brief ?? { goal: rec.meta.title, context: '', acceptance: [] };
    return this.createTask({
      title: rec.meta.title,
      brief,
      ...(rec.meta.mode ? { mode: rec.meta.mode } : {}),
      ...(rec.meta.model ? { model: rec.meta.model } : {}),
      ...(rec.meta.scope ? { scope: rec.meta.scope } : {}),
      ...(rec.meta.role ? { role: rec.meta.role } : {}),
      ...(rec.meta.swarmId ? { swarmId: rec.meta.swarmId } : {}),
    });
  }

  async getDiff(id: string, opts: { round?: number; interdiff?: boolean } = {}): Promise<{ patch: string; files: string[]; error?: string }> {
    const rt = this.rt(id);
    let patch = '';
    if (opts.interdiff) {
      const round = opts.round ?? rt.record.round;
      const cur = rt.record.reports.find((r) => r.round === round);
      const prev = rt.record.reports.find((r) => r.round === round - 1);
      if (!cur) return { patch: '', files: [], error: `No report for round ${round}.` };
      if (!prev) return { patch: cur.report ? await this.historyDiff(rt, cur.commit) : '', files: [] };
      if (rt.record.meta.worktree && fs.existsSync(rt.record.meta.worktree) && cur.commit && prev.commit) {
        patch = await diffCommits(rt.record.meta.worktree, prev.commit, cur.commit);
      }
    } else if (opts.round !== undefined) {
      patch = rt.store.readPatch(id, opts.round);
    } else {
      patch = await this.ensurePatch(rt);
    }
    return { patch, files: parsePatch(patch).files.map((f) => f.path) };
  }

  private async historyDiff(rt: TaskRuntime, commit: string): Promise<string> {
    if (!commit || !rt.record.meta.worktree) return '';
    return diffCommits(rt.record.meta.worktree, rt.record.meta.baseRef, commit);
  }

  saveDecision(id: string, accepted: HunkRef[], rejected: HunkRef[]): void {
    const rt = this.rt(id);
    const round = rt.record.round;
    rt.store.append(id, { type: 'decision', ts: nowIso(), round, accepted, rejected });
    this.refreshRecord(rt);
    this.emit({ type: 'task_update', taskId: id, state: rt.record.state, title: rt.record.meta.title, summary: `decision saved (${accepted.length} accepted, ${rejected.length} rejected)` });
    this.notify();
  }

  async addComment(id: string, input: { file?: string; line?: number; hunk?: string; body: string; by?: 'user' | 'ai' }): Promise<string> {
    const rt = this.rt(id);
    const body = (input.body ?? '').trim();
    if (!body) throw new Error('comment body is required');
    const round = rt.record.round;
    const cid = 'c' + Math.random().toString(36).slice(2, 6);
    const entry: TaskEntry = {
      type: 'review_comment',
      ts: nowIso(),
      round,
      id: cid,
      file: input.file ?? '',
      body,
      by: input.by ?? 'user',
      ...(input.hunk ? { hunk: input.hunk } : {}),
      ...(input.line !== undefined ? { line: input.line } : {}),
    };
    rt.store.append(id, entry);
    this.refreshRecord(rt);
    this.emit({ type: 'task_update', taskId: id, state: rt.record.state, title: rt.record.meta.title, summary: `comment added (${cid})` });
    this.notify();
    return `Comment ${cid} added to task ${id}${input.file ? ` on ${input.file}${input.line !== undefined ? `:${input.line}` : ''}` : ''}.`;
  }

  /** Remove or adopt an AI pre-review comment (marks it outdated so it is not sent on request-changes). */
  updateComment(id: string, commentId: string, patch: { body?: string; by?: 'user' | 'ai'; outdated?: boolean }): void {
    const rt = this.rt(id);
    const c = rt.record.comments.find((x) => x.id === commentId);
    if (!c) throw new Error(`Comment not found: ${commentId}`);
    rt.store.append(id, {
      type: 'review_comment',
      ts: nowIso(),
      round: c.round,
      id: c.id,
      file: c.file,
      body: patch.body ?? c.body,
      ...(c.hunk ? { hunk: c.hunk } : {}),
      ...(c.line !== undefined ? { line: c.line } : {}),
      by: patch.by ?? c.by,
      ...(patch.outdated !== undefined ? { outdated: patch.outdated } : c.outdated !== undefined ? { outdated: c.outdated } : {}),
    });
    this.refreshRecord(rt);
    this.emit({ type: 'task_update', taskId: id, state: rt.record.state, title: rt.record.meta.title, summary: 'comment updated' });
    this.notify();
  }

  handleAsk(id: string, question: string): string {
    const rt = this.rt(id);
    const q = question.trim();
    if (!q) throw new Error('question is required');
    rt.store.append(id, { type: 'question', ts: nowIso(), round: rt.record.round, question: q });
    this.refreshRecord(rt);
    this.emit({ type: 'task_update', taskId: id, state: rt.record.state, title: rt.record.meta.title, summary: `❓ ${q}` });
    this.writeMainEvent('task_question', { taskId: id, title: rt.record.meta.title, question: q });
    this.pendingUpdates.push({ id, title: rt.record.meta.title, state: rt.record.state, round: rt.record.round, summary: `问题: ${q}` });
    this.notify();
    return `Question recorded for the user: ${q}\n如非阻塞请继续；最终请把未解决的问题列在 task_report 的 open_questions 中。用户回复会作为消息在下一轮注入。`;
  }

  private handleReportFromTool(id: string, report: TaskReport): string {
    const rt = this.rt(id);
    rt.pendingReport = normalizeReport(report);
    try {
      rt.loop?.requestFinish();
    } catch {
      // ignore
    }
    return 'Report received. The task is being finalized: worktree changes are committed, the diff is generated and the task moves to review for the user.';
  }

  // ───────────────────────────── waiting / updates ─────────────────────────────

  private selectForWait(selector: { id?: string; ids?: string[]; swarmId?: string }): TaskRuntime[] {
    if (selector.id) {
      const r = this.runtimes.get(selector.id);
      return r ? [r] : [];
    }
    if (selector.ids && selector.ids.length) {
      return selector.ids.map((i) => this.runtimes.get(i)).filter((r): r is TaskRuntime => Boolean(r));
    }
    if (selector.swarmId) {
      return [...this.runtimes.values()].filter((r) => r.record.meta.swarmId === selector.swarmId);
    }
    return [...this.runtimes.values()].filter((r) => !isSettled(r.record.state));
  }

  async wait(selector: { id?: string; ids?: string[]; swarmId?: string }, timeoutMs = 120_000): Promise<{ tasks: TaskInfo[]; timedOut: boolean }> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (true) {
      const rts = this.selectForWait(selector);
      const done =
        rts.length === 0 ||
        rts.every(
          (r) =>
            !r.running &&
            !r.starting &&
            (isSettled(r.record.state) || (r.record.state === 'queued' && !this.depsSatisfied(r))),
        );
      if (done) return { tasks: rts.map((r) => this.infoOf(r)), timedOut: false };
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { tasks: rts.map((r) => this.infoOf(r)), timedOut: true };
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 250));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  /** Text injected into the next main-agent turn: task updates + lead messages. Consumes the queue. */
  takeUpdatesText(): string | null {
    const updates = this.pendingUpdates.splice(0);
    const msgs = this.leadMessages.splice(0);
    if (!updates.length && !msgs.length) return null;
    const parts: string[] = [];
    if (updates.length) parts.push(buildTaskUpdatesMessage(updates));
    if (msgs.length) parts.push(buildInboxMessage(msgs));
    return parts.join('\n\n');
  }

  private deliverLeadMessage(from: string, body: string): void {
    const ts = Date.now();
    this.leadMessages.push({ id: 'm' + ts.toString(36), from, ts, body });
    try {
      this.store.appendInbox('lead', { ts, from, body });
    } catch {
      // ignore
    }
  }

  // ───────────────────────────── swarm ─────────────────────────────

  private defaultSwarmId(): string | undefined {
    let found: string | undefined;
    for (const rt of this.runtimes.values()) {
      if (rt.record.meta.swarmId) found = rt.record.meta.swarmId;
    }
    return found;
  }

  private resolveSwarmId(explicit?: string): string | undefined {
    return explicit || this.defaultSwarmId();
  }

  boardPost(topic: string, body: string, ctx?: { from?: string; swarmId?: string }): string {
    const swarmId = this.resolveSwarmId(ctx?.swarmId);
    if (!swarmId) throw new Error('No swarm is active; board_post is only available in swarm tasks.');
    const t = topic.trim() || 'general';
    const b = body.trim().slice(0, MAX_MESSAGE_CHARS);
    if (!b) throw new Error('body is required');
    this.store.appendBoard(swarmId, { ts: Date.now(), from: ctx?.from ?? 'lead', topic: t, body: b });
    this.emit({ type: 'task_update', taskId: `swarm-${swarmId}`, state: 'running', title: `board:${t}`, summary: `board post from ${ctx?.from ?? 'lead'}` });
    return `Posted to board (${swarmId}) topic "${t}".`;
  }

  boardRead(topic?: string, since?: number, swarmId?: string): string {
    const sid = this.resolveSwarmId(swarmId);
    if (!sid) return '(no swarm board)';
    const posts = this.store
      .readBoard(sid)
      .filter((p) => (!topic || p.topic === topic) && (since === undefined || p.ts >= since));
    if (!posts.length) return `(board ${sid} is empty${topic ? ` for topic "${topic}"` : ''})`;
    return posts
      .map((p) => `[${new Date(p.ts).toISOString().slice(11, 19)}] ${p.from} (${p.topic}): ${p.body}`)
      .join('\n');
  }

  getBoard(swarmId: string): { ts: number; from: string; topic: string; body: string }[] {
    return this.store.readBoard(swarmId);
  }

  getLeadInbox(): { id: string; from: string; ts: number; body: string }[] {
    return this.store.readInbox('lead').map((m, i) => ({ id: `m${i}`, ...m }));
  }

  private countSent(from: string): number {
    let n = 0;
    const dir = path.join(this.store.rootDir, 'inbox');
    try {
      for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl'))) {
        const lines = fs.readFileSync(path.join(dir, f), 'utf8').split('\n');
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const m = JSON.parse(line) as { from?: string };
            if (m.from === from) n++;
          } catch {
            // skip
          }
        }
      }
    } catch {
      return 0;
    }
    return n;
  }

  sendMessage(fromId: string, to: string, body: string, swarmId?: string): string {
    const b = body.trim();
    if (!b) throw new Error('body is required');
    if (b.length > MAX_MESSAGE_CHARS) throw new Error(`message too long (max ${MAX_MESSAGE_CHARS} chars)`);
    const fromRt = this.runtimes.get(fromId);
    const from = fromId === 'lead' ? 'lead' : fromRt?.record.meta.role || fromId;
    const maxMsgs = this.swarmCfg?.maxMessagesPerTask ?? 50;
    if (fromId !== 'lead' && this.countSent(fromId) >= maxMsgs) {
      throw new Error(`Message limit reached for this task (${maxMsgs}). Use board_post for broadcasts or summarize in your report.`);
    }
    if (to === 'lead') {
      this.deliverLeadMessage(from, b);
      this.notify();
      return 'Message sent to lead (the main agent will see it at its next turn).';
    }
    const sid = swarmId ?? fromRt?.record.meta.swarmId;
    let target: TaskRuntime | undefined;
    if (this.runtimes.has(to)) target = this.runtimes.get(to);
    else if (this.runtimes.has(to)) target = this.runtimes.get(to);
    else {
      target = [...this.runtimes.values()].find((r) => r.record.meta.role === to && (!sid || r.record.meta.swarmId === sid));
    }
    if (!target && this.runtimes.has(to)) target = this.runtimes.get(to);
    if (!target) {
      // fall back to raw id lookup
      target = this.runtimes.get(to);
    }
    if (!target) throw new Error(`Unknown recipient "${to}". Use a task id, a role name in your swarm, or "lead".`);
    const tid = target.record.meta.id;
    if (tid === fromId) throw new Error('Cannot send a message to yourself.');
    const ts = Date.now();
    this.store.appendInbox(tid, { ts, from, body: b });
    const state = target.record.state;
    if (TERMINAL_STATES.includes(state)) {
      throw new Error(`Recipient ${tid} has ended (${state}).`);
    }
    if (target.running || target.starting) {
      target.pendingMessages.push(b);
    } else if (state === 'queued') {
      target.pendingMessages.push(b);
    } else {
      // ended its turn (review/interrupted/blocked/failed/conflicted): resume with the message
      const msgText = buildInboxMessage([{ from, ts, body: b }]);
      void this.runTask(target, msgText).catch((e) => this.failTask(target, (e as Error)?.message ?? String(e)));
    }
    this.notify();
    return `Message sent to ${to}${tid !== to ? ` (${tid})` : ''}.`;
  }

  async planSwarm(input: { goal: string; roles: { name: string; title?: string; brief: TaskBriefInput; owns?: string[]; dependsOn?: string[]; mode?: TaskMode; model?: string }[]; swarmId?: string }): Promise<string> {
    const goal = (input.goal ?? '').trim();
    if (!goal) throw new Error('goal is required');
    const rawRoles = input.roles ?? [];
    if (!rawRoles.length) throw new Error('roles must be a non-empty array');
    const names = new Set<string>();
    const roles: SwarmPlanInfo['roles'] = [];
    const warnings: string[] = [];
    for (const r of rawRoles) {
      const name = (r.name ?? '').trim();
      if (!name) throw new Error('every role needs a name');
      if (names.has(name)) throw new Error(`Duplicate role name "${name}".`);
      if (/^t[0-9a-f]{4}$/i.test(name) || name === 'lead') throw new Error(`Role name "${name}" is reserved.`);
      names.add(name);
      const brief: TaskBrief = {
        goal: (r.brief?.goal ?? '').trim() || r.title || name,
        context: r.brief?.context ?? '',
        acceptance: Array.isArray(r.brief?.acceptance) ? r.brief.acceptance.map(String) : [],
        ...(r.brief?.constraints && r.brief.constraints.length ? { constraints: r.brief.constraints.map(String) } : {}),
      };
      const dependsOn = (r.dependsOn ?? []).map((d) => d.trim()).filter(Boolean);
      const owns = (r.owns ?? []).map((o) => o.trim()).filter(Boolean);
      const mode: TaskMode = r.mode === 'readonly' || r.mode === 'edit' ? r.mode : name === 'explore' || name === 'review' ? 'readonly' : 'edit';
      if (r.model && !this.config.models[r.model]) throw new Error(`Role "${name}" references unknown model alias "${r.model}".`);
      roles.push({ name, title: (r.title ?? name).trim(), brief, owns, dependsOn, mode, ...(r.model ? { model: r.model } : {}) });
    }
    for (const r of roles) {
      for (const d of r.dependsOn) {
        if (!names.has(d)) throw new Error(`Role "${r.name}" depends on unknown role "${d}".`);
        if (d === r.name) throw new Error(`Role "${r.name}" cannot depend on itself.`);
      }
    }
    // Cycle check + topological order.
    const order = this.topoRoles(roles);
    if (!order) throw new Error('Dependency cycle detected in swarm roles.');
    // Ownership overlap check (allowed only when one depends transitively on the other).
    const reaches = (a: string, b: string): boolean => {
      const seen = new Set<string>();
      const stack = [a];
      while (stack.length) {
        const cur = stack.pop()!;
        if (cur === b) return true;
        if (seen.has(cur)) continue;
        seen.add(cur);
        const role = roles.find((x) => x.name === cur);
        for (const d of role?.dependsOn ?? []) stack.push(d);
      }
      return false;
    };
    for (let i = 0; i < roles.length; i++) {
      for (let j = i + 1; j < roles.length; j++) {
        const a = roles[i];
        const b = roles[j];
        const overlap: string[] = [];
        for (const ga of a.owns) for (const gb of b.owns) if (globsMayOverlap(ga, gb)) overlap.push(`${ga} ↔ ${gb}`);
        if (!overlap.length) continue;
        if (reaches(a.name, b.name) || reaches(b.name, a.name)) continue;
        throw new Error(
          `Roles "${a.name}" and "${b.name}" have overlapping owned scopes (${overlap.join(', ')}). Adjust owns scopes so they are disjoint, or add depends_on so one runs after the other.`,
        );
      }
    }
    const swarmId = input.swarmId?.trim() || 's' + Math.random().toString(36).slice(2, 6);
    const plan: SwarmPlanInfo = { swarmId, goal, roles: order.map((n) => roles.find((r) => r.name === n)!), warnings };
    const planText = this.formatSwarmPlan(plan);

    const approved = this.opts.autoApproveSwarm
      ? true
      : this.opts.confirmSwarmPlan
        ? await this.opts.confirmSwarmPlan(plan)
        : false;
    if (!approved) {
      return `${planText}\n\n(蜂群计划尚未确认：请在交互式界面确认，或使用 --swarm 自动确认。尚未创建任何任务。)`;
    }

    const nameToId = new Map<string, string>();
    const created: TaskInfo[] = [];
    for (const role of plan.roles) {
      const dependsOn = role.dependsOn.map((d) => nameToId.get(d)).filter((x): x is string => Boolean(x));
      const brief: TaskBrief = {
        ...role.brief,
        context: `${role.brief.context ? role.brief.context.trim() + '\n\n' : ''}[蜂群目标] ${goal}`,
      };
      const info = await this.createTask({
        title: role.title,
        brief,
        mode: role.mode,
        ...(role.model ? { model: role.model } : {}),
        ...(role.owns.length ? { scope: role.owns } : {}),
        ...(dependsOn.length ? { dependsOn } : {}),
        role: role.name,
        swarmId,
      });
      nameToId.set(role.name, info.id);
      created.push(info);
    }
    const lines = [planText, '', '蜂群已启动，成员任务：'];
    for (const info of created) {
      const role = plan.roles.find((r) => r.name === info.role);
      lines.push(`- ${info.id} (${info.role}) ${info.state} · ${info.title}${role?.owns.length ? ` · owns ${role.owns.join(', ')}` : ''}`);
    }
    lines.push('');
    lines.push(`用 task_wait {swarm_id:"${swarmId}"} 等待成员到 review/终态，然后用 board_read、task_status、task_diff 汇总每个成员做了什么、建议合并哪些、有哪些冲突或风险。合并仍由用户决定（你没有 merge 工具）。`);
    return lines.join('\n');
  }

  private topoRoles(roles: { name: string; dependsOn: string[] }[]): string[] | null {
    const out: string[] = [];
    const state = new Map<string, 0 | 1 | 2>();
    const visit = (n: string): boolean => {
      const s = state.get(n) ?? 0;
      if (s === 1) return false;
      if (s === 2) return true;
      state.set(n, 1);
      const role = roles.find((r) => r.name === n);
      for (const d of role?.dependsOn ?? []) {
        if (!visit(d)) return false;
      }
      state.set(n, 2);
      out.push(n);
      return true;
    };
    for (const r of roles) if (!visit(r.name)) return null;
    return out;
  }

  formatSwarmPlan(plan: SwarmPlanInfo): string {
    const lines = [`蜂群计划 ${plan.swarmId} · 目标: ${plan.goal}`];
    for (const r of plan.roles) {
      lines.push(`· ${r.name}${r.title !== r.name ? ` (${r.title})` : ''} [${r.mode}${r.model ? ` · ${r.model}` : ''}]${r.owns.length ? ` owns: ${r.owns.join(', ')}` : ''}${r.dependsOn.length ? ` ← ${r.dependsOn.join(', ')}` : ''}`);
      lines.push(`    goal: ${r.brief.goal.replace(/\s+/g, ' ').slice(0, 140)}`);
    }
    for (const w of plan.warnings) lines.push(`⚠ ${w}`);
    return lines.join('\n');
  }

  // ───────────────────────────── recovery / cleanup ─────────────────────────────

  /**
   * Load persisted task records without mutating state or starting queued work.
   * Used by CLI subcommands (`nekocoder task ...`) that inspect or act on tasks offline.
   */
  async loadOffline(): Promise<void> {
    for (const id of this.store.ids()) {
      if (this.runtimes.has(id)) continue;
      const rec = this.store.loadRecord(id);
      if (!rec) continue;
      const rt = this.runtimeFromRecord(this.store, rec);
      this.runtimes.set(id, rt);
      if (rec.meta.mode === 'edit') await this.ensurePatch(rt);
    }
    this.notify();
  }

  /** Startup recovery: load persisted tasks, mark crashed tasks interrupted, prune worktrees, resume queue. */
  async recover(): Promise<void> {
    const ids = this.store.ids();
    for (const id of ids) {
      if (this.runtimes.has(id)) continue;
      const rec = this.store.loadRecord(id);
      if (!rec) continue;
      const rt = this.runtimeFromRecord(this.store, rec);
      this.runtimes.set(id, rt);
      if (rec.meta.mode === 'edit' && rec.meta.worktree) await this.ensurePatch(rt);
    }
    for (const rt of this.runtimes.values()) {
      const state = rt.record.state;
      const id = rt.record.meta.id;
      if (state === 'running' || state === 'blocked') {
        rt.store.append(id, { type: 'state', ts: nowIso(), from: state, to: 'interrupted', reason: 'process exited while task was running' });
        this.refreshRecord(rt);
        this.pendingUpdates.push({ id, title: rt.record.meta.title, state: 'interrupted', round: rt.record.round, summary: '上次运行被中断，可恢复（/task resume 或 task_message）' });
        this.emit({ type: 'task_update', taskId: id, state: 'interrupted', title: rt.record.meta.title, summary: 'interrupted' });
      } else if (state === 'merging') {
        const meta = rt.record.meta;
        const staged = meta.mode === 'edit' ? await stagedFiles(meta.repoRoot ?? this.mainCwd) : [];
        const patch = await this.ensurePatch(rt);
        const files = parsePatch(patch).files.map((f) => f.path);
        if (files.length && files.every((f) => staged.includes(f))) {
          rt.store.append(id, { type: 'merge', ts: nowIso(), strategy: this.tasksCfg?.mergeStrategy ?? 'apply', result: 'applied', files });
          rt.store.append(id, { type: 'state', ts: nowIso(), from: 'merging', to: 'merged', reason: 'recovered crash during merge (patch already staged)' });
          this.refreshRecord(rt);
          await this.cleanupsFor(rt, this.tasksCfg?.keepBranches ?? false);
        } else {
          rt.store.append(id, { type: 'state', ts: nowIso(), from: 'merging', to: 'review', reason: 'crash during merge; patch not applied, please review and retry merge' });
          this.refreshRecord(rt);
        }
      }
    }
    // Prune git worktree metadata and orphan worktree directories.
    try {
      const top = await gitTopLevel(this.mainCwd);
      await pruneMainWorktrees(top, this.mainCwd);
    } catch {
      // ignore
    }
    try {
      cleanOrphanWorktrees(this.configDir, this.repoKey, new Set(this.runtimes.keys()));
    } catch {
      // ignore
    }
    this.notify();
    this.schedule();
  }

  /** `nekocoder task clean` / `/task clean`: remove terminal worktrees and expire old task records. */
  async clean(): Promise<string> {
    let removedWorktrees = 0;
    let removedRecords = 0;
    const days = this.tasksCfg?.cleanupDays ?? 30;
    const cutoff = Date.now() - days * 24 * 3600 * 1000;
    for (const rt of [...this.runtimes.values()]) {
      const rec = rt.record;
      const meta = rec.meta;
      const terminal = TERMINAL_STATES.includes(rec.state);
      if (!terminal || rt.running || rt.starting) continue;
      const wtExists = Boolean(meta.mode === 'edit' && meta.worktree && fs.existsSync(meta.worktree));
      if (wtExists) {
        await this.cleanupsFor(rt, false);
        removedWorktrees++;
      }
      const updated = rec.updatedAt ? Date.parse(rec.updatedAt) : Date.parse(meta.createdAt);
      if (days >= 0 && Number.isFinite(updated) && updated < cutoff) {
        try {
          fs.rmSync(rt.store.taskDir(meta.id), { recursive: true, force: true });
        } catch {
          // ignore
        }
        this.runtimes.delete(meta.id);
        removedRecords++;
      }
    }
    try {
      const top = await gitTopLevel(this.mainCwd);
      await pruneMainWorktrees(top, this.mainCwd);
    } catch {
      // ignore
    }
    this.notify();
    return `Cleaned: ${removedWorktrees} worktree(s) removed, ${removedRecords} old task record(s) deleted.`;
  }

  /** Abort everything without marking tasks cancelled (next startup marks them interrupted). */
  dispose(): void {
    this.disposed = true;
    for (const rt of this.runtimes.values()) {
      try {
        rt.loop?.abort();
      } catch {
        // ignore
      }
      try {
        rt.abort?.abort();
      } catch {
        // ignore
      }
    }
    this.notify();
  }

  // ───────────────────────────── tool APIs ─────────────────────────────

  mainToolApi(): TaskToolApi {
    return {
      create: (input) => this.createTask(input),
      status: (id?: string) => (id ? (this.runtimes.has(id) ? [this.getInfo(id)] : []) : this.list()),
      wait: (selector, timeoutMs) => this.wait(selector, timeoutMs ?? 120_000),
      message: (id, message) => this.messageTask(id, message),
      cancel: (id) => this.cancelTask(id),
      diff: (id, opts) => this.getDiff(id, opts),
      comment: (id, input) => this.addComment(id, input),
      report: async () => {
        throw new Error('task_report is only available inside a task child agent.');
      },
      ask: async () => {
        throw new Error('task_ask is only available inside a task child agent.');
      },
      boardPost: async (topic, body) => this.boardPost(topic, body, { from: 'lead' }),
      boardRead: async (topic, since) => this.boardRead(topic, since),
      sendMessage: async (to, body) => this.sendMessage('lead', to, body),
      swarmPlan: (input) => this.planSwarm(input),
    };
  }

  childApi(rt: TaskRuntime): TaskToolApi {
    const id = rt.record.meta.id;
    const swarmId = rt.record.meta.swarmId;
    const from = rt.record.meta.role || id;
    const deny = async (): Promise<never> => {
      throw new Error('This task tool is not available to task child agents.');
    };
    return {
      create: deny,
      status: () => [],
      wait: deny,
      message: deny,
      cancel: deny,
      diff: deny,
      comment: deny,
      report: async (report) => this.handleReportFromTool(id, report),
      ask: async (question) => this.handleAsk(id, question),
      boardPost: async (topic, body) => this.boardPost(topic, body, { from, ...(swarmId ? { swarmId } : {}) }),
      boardRead: async (topic, since) => this.boardRead(topic, since, swarmId),
      sendMessage: async (to, body) => this.sendMessage(id, to, body, swarmId),
      swarmPlan: deny,
    };
  }
}

