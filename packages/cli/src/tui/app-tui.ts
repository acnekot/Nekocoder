/**
 * Interactive full-screen TUI application.
 *
 * Layout (top → bottom):
 *   header line 1: nekocoder v0.1 | Model: <name> | Ctx: 42.3k / 400k (Cache 94%)
 *   header line 2: Mode: [NORMAL] | GUI: [OFF] | Workspace: D:\... (main*)
 *   ──────────────
 *   scrollable transcript (markdown, tool cards, diffs, approvals, compaction, todo)
 *   ──────────────
 *   > input line (hardware cursor, CJK aware, history, slash completion)
 *   status line (spinner phase / elapsed / queue / session info)
 */
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  AgentLoop,
  NEKOCODER_VERSION,
  SessionStore,
  TaskManager,
  collectGitInfo,
  fetchRemoteModels,
  findRemoteModel,
  formatCostSummary,
  formatTokens,
  formatUsd,
  modelAliasForRemote,
  modelConfigForRemote,
  resolveProviderForAlias,
} from '@nekocoder/core';
import type {
  AgentEvent,
  ContextInfo,
  ImageBlock,
  Message,
  Mode,
  ModelConfig,
  NekoConfig,
  PermissionRequest,
  PermissionResponse,
  RemoteModel,
  SessionSummary,
  SwarmPlanInfo,
  TaskInfo,
  TodoItem,
} from '@nekocoder/core';
import { type Theme, defaultTheme, truncateToWidth, visibleWidth } from '../theme.ts';
import {
  Block,
  AssistantBlock,
  CompactionBlock,
  NoticeBlock,
  RawBlock,
  TodoBlock,
  ToolBlock,
  UserBlock,
  WelcomeBlock,
} from './blocks.ts';
import { type KeyEvent, parseKeys } from './keys.ts';
import { LineEditor } from './line-editor.ts';
import { Picker, type PickerItem } from './picker.ts';
import { ApprovalPrompt } from './approval.ts';
import { type ParsedSlash, type SlashCommand, formatSlashUsage, helpLines, matchSlashCommands, parseSlash } from '../commands/slash.ts';
import { Screen, type CursorPos } from './screen.ts';
import { TaskPanelView } from './task-panel.ts';
import { TaskLiveView } from './task-view.ts';
import { ReviewView } from './review-view.ts';
import { BoardView } from './board-view.ts';
import { orderedTaskList, wrapPlain, type TaskView, type TaskViewHost } from './task-views.ts';
import type { CliArgs } from '../args.ts';

export const INPUT_HINT = '输入指令，/ 查看命令，Esc 中断当前生成，Shift+Tab 切换模式';
const BUSY_HINT = '可先输入纠偏指令并回车排队 · Esc 中断当前生成';
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const MODE_LABEL: Record<Mode, string> = { normal: 'NORMAL', 'auto-edit': 'AUTO-EDIT', plan: 'PLAN' };

export function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatDuration(ms: number): string {
  if (ms < 0) ms = 0;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.floor(s % 60);
  return `${m}m${pad2(rem)}s`;
}

function formatWhen(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function clip(s: string, n: number): string {
  const arr = Array.from(s);
  return arr.length > n ? `${arr.slice(0, n - 1).join('')}…` : s;
}

/** One-line description of a tool call reconstructed from persisted history. */
export function summarizeToolInput(name: string, input: Record<string, unknown>): string {
  const str = (k: string): string | undefined => {
    const v = input[k];
    return typeof v === 'string' && v.trim() !== '' ? v : undefined;
  };
  const num = (k: string): number | undefined => (typeof input[k] === 'number' ? (input[k] as number) : undefined);
  switch (name) {
    case 'read_file': {
      const p = str('path') ?? str('file_path') ?? str('filePath') ?? '';
      // Real tool params are start_line/end_line; keep legacy offset/limit fallback for old sessions.
      const start = num('start_line') ?? num('offset');
      const end =
        num('end_line') ??
        (num('limit') !== undefined && num('start_line') === undefined ? (num('offset') ?? 1) + (num('limit') as number) - 1 : undefined);
      if (start !== undefined || end !== undefined) {
        return `${p} (L${start ?? 1}-${end ?? '…'})`;
      }
      return p;
    }
    case 'edit_file':
    case 'write_file':
      return str('path') ?? str('file_path') ?? str('filePath') ?? '';
    case 'glob':
    case 'grep': {
      const pat = str('pattern') ?? str('query') ?? '';
      const p = str('path');
      const q = name === 'grep' ? `"${pat}"` : pat;
      return p ? `${q} in ${p}` : q;
    }
    case 'run_shell':
      return clip(str('command') ?? '', 80);
    case 'todo_write': {
      // Real tool param is `items`; `todos` is kept for older persisted sessions.
      const items = Array.isArray(input.items) ? input.items : Array.isArray(input.todos) ? input.todos : null;
      return items ? `${items.length} 项待办` : '更新待办';
    }
    case 'spawn_subagent':
      return str('role') ?? '子代理';
    case 'load_skill':
      return str('name') ?? '';
    default: {
      if (name.startsWith('computer_')) {
        const parts: string[] = [];
        const action = str('action');
        if (action) parts.push(action);
        if (typeof input.x === 'number' && typeof input.y === 'number') parts.push(`(${input.x}, ${input.y})`);
        const key = str('key') ?? str('text') ?? str('title');
        if (key) parts.push(clip(key, 30));
        return parts.join(' ') || name.replace('computer_', '');
      }
      for (const k of ['path', 'file_path', 'pattern', 'query', 'url', 'command', 'name', 'title', 'role']) {
        const v = str(k);
        if (v) return clip(v, 80);
      }
      const first = Object.values(input).find((v) => typeof v === 'string') as string | undefined;
      return first ? clip(first, 80) : '';
    }
  }
}

function textOfMessage(msg: Message): string {
  return msg.content
    .filter((b): b is Extract<Message['content'][number], { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

function toolResultText(content: string | Message['content']): { text: string; images: ImageBlock[] } {
  if (typeof content === 'string') return { text: content, images: [] };
  const texts: string[] = [];
  const images: ImageBlock[] = [];
  for (const b of content) {
    if (b.type === 'text') texts.push(b.text);
    else if (b.type === 'image') images.push(b);
  }
  return { text: texts.join('\n'), images };
}

class ApprovalBlock extends Block {
  prompt: ApprovalPrompt;
  constructor(prompt: ApprovalPrompt) {
    super();
    this.prompt = prompt;
  }
  render(width: number, th: Theme): string[] {
    return this.prompt.render(width, th, 40);
  }
}

interface PendingApproval {
  prompt: ApprovalPrompt;
  block: ApprovalBlock;
  resolve: (resp: PermissionResponse) => void;
}

interface PickerState {
  picker: Picker<string>;
  onSelect: (value: string) => void;
  onCancel?: () => void;
}

export interface AppTUIOptions {
  cwd: string;
  /** base config as loaded from disk (project settings are applied by the loop) */
  config: NekoConfig;
  args: CliArgs;
  theme?: Theme;
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
}

export class AppTUI implements TaskViewHost {
  readonly cwd: string;
  readonly baseConfig: NekoConfig;
  readonly args: CliArgs;
  readonly theme: Theme;
  readonly stdin: NodeJS.ReadStream;
  readonly stdout: NodeJS.WriteStream;
  readonly screen: Screen;
  loop!: AgentLoop;
  tasks!: TaskManager;

  editor = new LineEditor();
  blocks: Block[] = [];

  private picker: PickerState | null = null;
  private approvals: PendingApproval[] = [];
  private taskApprovals: { req: PermissionRequest; resolve: (resp: PermissionResponse) => void }[] = [];
  private taskApprovalModal: { req: PermissionRequest; prompt: ApprovalPrompt; resolve: (resp: PermissionResponse) => void } | null = null;
  private view: TaskView | null = null;
  private confirmModal: { lines: string[]; hint: string; onYes: () => void; onNo?: () => void } | null = null;
  private taskLastState = new Map<string, string>();
  private slashIndex = 0;
  private slashDismissedText: string | null = null;
  private phase: 'idle' | 'thinking' | 'generating' | 'tool' | 'compacting' = 'idle';
  private busy = false;
  private toolName = '';
  private requestStartedAt = 0;
  private spinnerFrame = 0;
  private spinnerTimer: NodeJS.Timeout | null = null;
  private paintScheduled = false;
  private running = false;
  private resolveRun: ((code: number) => void) | null = null;
  private stopCode: number | null = null;
  private queue: string[] = [];
  private currentAssistant: AssistantBlock | null = null;
  private toolBlocks = new Map<string, ToolBlock>();
  private currentCompaction: CompactionBlock | null = null;
  private todoBlock: TodoBlock | null = null;
  private scrollOffset = 0;
  private ctrlCArmedAt = 0;
  private inputBuffer = '';
  private escTimer: NodeJS.Timeout | null = null;
  private decoder = new StringDecoder('utf8');
  private gitInfo: { branch?: string; dirty?: string } = {};
  private lastContext: ContextInfo | null = null;
  /** throwaway session created by the --resume startup picker; deleted once another session is chosen */
  private freshSessionCandidate: { id: string; filePath: string; screenshotsDir: string; tempDir: string } | null = null;

  constructor(opts: AppTUIOptions) {
    this.cwd = opts.cwd;
    this.baseConfig = opts.config;
    this.args = opts.args;
    this.stdin = opts.stdin ?? process.stdin;
    this.stdout = opts.stdout ?? process.stdout;
    this.theme = opts.theme ?? defaultTheme(this.stdout);
    this.screen = new Screen(this.stdout, this.stdin);
  }

  // ───────────────────────────── lifecycle ─────────────────────────────

  async run(): Promise<number> {
    this.gitInfo = this.safeGit(this.cwd);
    this.screen.enter();
    this.running = true;
    this.stdin.on('data', this.handleData);
    this.stdout.on('resize', this.handleResize);
    try {
      await this.startLoop({
        resume: this.args.resume && !!this.args.resumeId,
        sessionId: this.args.resumeId,
        modelAlias: this.args.model,
        guiEnabled: this.args.gui ? true : undefined,
        mode: this.args.plan ? 'plan' : undefined,
      });
      this.pushWelcome();
      await this.tasks.recover();
      if (this.args.resume && !this.args.resumeId) this.startupResumePicker();
      this.spinnerTimer = setInterval(() => this.onTick(), 100);
      this.schedulePaint();
      this.paint();
      if (this.stopCode !== null) return this.stopCode;
      return await new Promise<number>((resolve) => {
        this.resolveRun = resolve;
      });
    } finally {
      await this.cleanup();
    }
  }

  private async cleanup(): Promise<void> {
    this.running = false;
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
    if (this.escTimer) {
      clearTimeout(this.escTimer);
      this.escTimer = null;
    }
    this.stdin.off('data', this.handleData);
    this.stdout.off('resize', this.handleResize);
    while (this.approvals.length) {
      const pa = this.approvals.shift()!;
      try {
        pa.resolve({ decision: 'deny' });
      } catch {
        // ignore
      }
    }
    while (this.taskApprovals.length) {
      const ta = this.taskApprovals.shift()!;
      try {
        ta.resolve({ decision: 'deny' });
      } catch {
        // ignore
      }
    }
    if (this.taskApprovalModal) {
      const m = this.taskApprovalModal;
      this.taskApprovalModal = null;
      try {
        m.resolve({ decision: 'deny' });
      } catch {
        // ignore
      }
    }
    this.confirmModal = null;
    if (this.view) {
      const v = this.view;
      this.view = null;
      try {
        v.dispose?.();
      } catch {
        // ignore
      }
    }
    try {
      this.tasks?.dispose();
    } catch {
      // ignore
    }
    try {
      this.loop?.abort();
    } catch {
      // ignore
    }
    this.screen.leave();
    try {
      await this.loop?.dispose();
    } catch {
      // ignore
    }
  }

  private quit(code: number): void {
    if (!this.running) return;
    this.running = false;
    this.stopCode = code;
    const resolve = this.resolveRun;
    this.resolveRun = null;
    resolve?.(code);
  }

  /** Request shutdown from outside the key loop (used by tests / signal handlers). */
  stop(code = 0): void {
    this.quit(code);
  }

  private safeGit(cwd: string): { branch?: string; dirty?: string } {
    try {
      return collectGitInfo(cwd);
    } catch {
      return {};
    }
  }

  private createLoop(opts: { resume?: boolean; sessionId?: string; modelAlias?: string; guiEnabled?: boolean; mode?: Mode }): Promise<{ loop: AgentLoop; resumed: boolean }> {
    return AgentLoop.fromConfig({
      cwd: this.cwd,
      config: this.baseConfig,
      emit: (e) => this.onEvent(e),
      askPermission: (r) => this.askPermission(r),
      autoApproveAll: this.args.yolo ? true : undefined,
      ...(opts.resume ? { resume: true } : {}),
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(opts.modelAlias ? { modelAlias: opts.modelAlias } : {}),
      ...(opts.guiEnabled !== undefined ? { guiEnabled: opts.guiEnabled } : {}),
      ...(opts.mode ? { mode: opts.mode } : {}),
    });
  }

  private async startLoop(opts: { resume?: boolean; sessionId?: string; modelAlias?: string; guiEnabled?: boolean; mode?: Mode }): Promise<void> {
    const { loop, resumed } = await this.createLoop(opts);
    this.bindLoop(loop, resumed);
  }

  private bindLoop(loop: AgentLoop, resumed: boolean): void {
    this.loop = loop;
    this.toolBlocks.clear();
    this.currentAssistant = null;
    this.currentCompaction = null;
    this.phase = 'idle';
    this.scrollOffset = 0;
    this.gitInfo = this.safeGit(loop.cwd);
    this.lastContext = loop.getContextInfo();
    this.attachTasks(loop);
    if (resumed) this.rebuildFromHistory();
    this.invalidate();
  }

  /** Create (once) or re-bind the TaskManager to the active main loop/session. */
  private attachTasks(loop: AgentLoop): void {
    if (!this.tasks) {
      this.tasks = new TaskManager({
        config: loop.config,
        configDir: loop.config.configDir,
        mainCwd: this.cwd,
        gateway: loop.gateway,
        modelAlias: loop.modelAlias,
        sessionId: loop.sessionId,
        emit: (ev) => this.onTaskEvent(ev),
        askTaskPermission: (req) => this.askTaskPermission(req),
        writeMainSessionEvent: (name, data) => {
          try {
            this.loop.session.append({ type: 'event', ts: Date.now(), name, data });
          } catch {
            // ignore
          }
        },
        onTaskUsage: (taskId, usage, costUsd) => {
          try {
            this.loop.recordChildUsage(usage, costUsd, taskId);
          } catch {
            // ignore
          }
        },
        getMode: () => this.loop.mode,
        confirmSwarmPlan: (plan) => this.confirmSwarmPlan(plan),
        autoApproveAll: this.args.yolo ? true : undefined,
      });
    } else {
      this.tasks.reattach({ gateway: loop.gateway, modelAlias: loop.modelAlias, sessionId: loop.sessionId });
    }
    loop.setTaskApi(this.tasks.mainToolApi());
    loop.taskUpdatesProvider = () => this.tasks.takeUpdatesText();
    loop.taskCostProvider = () => this.tasks.taskCostLines();
    loop.tasksEnabled = true;
  }

  // ───────────────────────────── task view host ─────────────────────────────

  get manager(): TaskManager {
    return this.tasks;
  }

  notice(text: string, level: 'info' | 'warn' | 'error' = 'info'): void {
    this.pushBlock(new NoticeBlock(text, level));
  }

  open(view: TaskView): void {
    if (this.view?.dispose) {
      try {
        this.view.dispose();
      } catch {
        // ignore
      }
    }
    this.view = view;
    this.invalidate();
    this.schedulePaint();
  }

  close(): void {
    this.closeView();
  }

  confirm(lines: string | string[], onYes: () => void, onNo?: () => void, hint = 'y/Enter 确认 · n/Esc 取消'): void {
    this.confirmModal = { lines: Array.isArray(lines) ? lines : [lines], hint, onYes, onNo };
    this.invalidate();
    this.schedulePaint();
  }

  openTask(id: string): void {
    this.open(new TaskLiveView(this, id));
  }

  openReview(id: string): void {
    void this.openReviewAsync(id);
  }

  private async openReviewAsync(id: string): Promise<void> {
    try {
      const view = await ReviewView.create(this, id);
      if (!this.running) {
        view.dispose();
        return;
      }
      this.open(view);
    } catch (e) {
      this.notice(`无法打开审阅 ${id}: ${(e as Error)?.message ?? String(e)}`, 'error');
    }
  }

  openPanel(): void {
    this.open(new TaskPanelView(this));
  }

  openBoard(swarmId?: string): void {
    this.open(new BoardView(this, swarmId));
  }

  private closeView(): void {
    if (!this.view) return;
    const v = this.view;
    this.view = null;
    try {
      v.dispose?.();
    } catch {
      // ignore
    }
    this.invalidate();
    this.schedulePaint();
  }

  private currentTaskInfo(): TaskInfo | null {
    const id = this.view?.taskId();
    if (!id) return null;
    try {
      return this.tasks.getInfo(id);
    } catch {
      return null;
    }
  }

  private openTaskByIndex(idx: number): void {
    const list = orderedTaskList(this.tasks);
    const t = list[idx];
    if (!t) {
      this.notice(`没有第 ${idx + 1} 个任务。`, 'info');
      return;
    }
    this.openTask(t.id);
  }

  private handleCtrlR(): void {
    if (this.view?.kind === 'review') {
      this.closeView();
      return;
    }
    const cur = this.currentTaskInfo();
    let target: string | undefined;
    if (cur && (cur.state === 'review' || cur.state === 'conflicted')) target = cur.id;
    if (!target) {
      const earliest = orderedTaskList(this.tasks).find((t) => t.state === 'review' || t.state === 'conflicted');
      target = earliest?.id;
    }
    if (!target) {
      this.notice('没有待审阅的任务。', 'info');
      return;
    }
    this.openReview(target);
  }

  private onTaskEvent(ev: AgentEvent): void {
    if (ev.type === 'task_update') {
      if (!ev.taskId.startsWith('swarm-')) {
        const prev = this.taskLastState.get(ev.taskId);
        const ended = ev.state === 'cancelled' || ev.state === 'failed' || ev.state === 'rejected' || ev.state === 'merged' || ev.state === 'interrupted';
        if (ended) this.denyTaskApprovals(ev.taskId);
        if (prev !== ev.state) {
          this.taskLastState.set(ev.taskId, ev.state);
          const summary = ev.summary ? ` — ${ev.summary}` : '';
          const level: 'info' | 'warn' | 'error' = ev.state === 'failed' ? 'error' : ev.state === 'conflicted' || ev.state === 'blocked' ? 'warn' : 'info';
          this.blocks.push(new NoticeBlock(`[任务 ${ev.taskId}] ${ev.state}${ev.title ? ` · ${ev.title}` : ''}${summary}`, level));
        } else if (ev.summary && /mainline changed|^❓/.test(ev.summary)) {
          this.blocks.push(new NoticeBlock(`[任务 ${ev.taskId}] ${ev.summary}`, 'warn'));
        }
      }
    }
    this.invalidate();
    this.schedulePaint();
  }

  private askTaskPermission(req: PermissionRequest): Promise<PermissionResponse> {
    return new Promise<PermissionResponse>((resolve) => {
      this.taskApprovals.push({ req, resolve });
      this.invalidate();
      this.schedulePaint();
    });
  }

  private resolveTaskApproval(resp: PermissionResponse): void {
    const m = this.taskApprovalModal;
    if (!m) return;
    this.taskApprovalModal = null;
    try {
      m.resolve(resp);
    } catch {
      // ignore
    }
    this.invalidate();
    this.schedulePaint();
  }

  private openNextTaskApproval(): void {
    if (this.taskApprovalModal) return;
    const next = this.taskApprovals.shift();
    if (!next) {
      this.notice('没有待审批的任务请求。', 'info');
      return;
    }
    this.taskApprovalModal = { req: next.req, prompt: new ApprovalPrompt(next.req, { task: true }), resolve: next.resolve };
    this.invalidate();
    this.schedulePaint();
  }

  private denyTaskApprovals(taskId: string): void {
    const keep: typeof this.taskApprovals = [];
    for (const pa of this.taskApprovals) {
      if (pa.req.taskId === taskId) {
        try {
          pa.resolve({ decision: 'deny' });
        } catch {
          // ignore
        }
      } else {
        keep.push(pa);
      }
    }
    this.taskApprovals = keep;
    if (this.taskApprovalModal && this.taskApprovalModal.req.taskId === taskId) {
      const m = this.taskApprovalModal;
      this.taskApprovalModal = null;
      try {
        m.resolve({ decision: 'deny' });
      } catch {
        // ignore
      }
    }
  }

  private confirmSwarmPlan(plan: SwarmPlanInfo): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let text: string;
      try {
        text = this.tasks ? this.tasks.formatSwarmPlan(plan) : plan.goal;
      } catch {
        text = plan.goal;
      }
      this.confirm(
        text.split('\n'),
        () => resolve(true),
        () => resolve(false),
        '确认创建以上蜂群任务？ y/Enter 确认 · n/Esc 取消',
      );
    });
  }

  private pushWelcome(): void {
    const th = this.theme;
    const lines = [
      th.dim(`会话 ${this.loop.sessionId} · 输入任务开始 · / 命令 · /help 帮助 · PgUp/PgDn 或滚轮滚动`),
    ];
    const wb = new WelcomeBlock(lines);
    if (this.blocks.length > 0) this.blocks.unshift(wb);
    else this.blocks.push(wb);
  }

  // ───────────────────────────── loop events ─────────────────────────────

  private onEvent(ev: AgentEvent): void {
    switch (ev.type) {
      case 'turn_start':
        this.phase = 'thinking';
        this.requestStartedAt = Date.now();
        break;
      case 'llm_start':
        this.phase = 'thinking';
        this.requestStartedAt = Date.now();
        break;
      case 'text_delta': {
        this.ensureAssistant().appendText(ev.text);
        if (this.phase !== 'generating') {
          this.phase = 'generating';
          if (!this.requestStartedAt) this.requestStartedAt = Date.now();
        }
        break;
      }
      case 'thinking_delta': {
        this.ensureAssistant().appendThinking(ev.text);
        break;
      }
      case 'assistant_message': {
        this.finalizeAssistant();
        break;
      }
      case 'tool_start': {
        const tb = new ToolBlock({ id: ev.id, name: ev.name, summary: ev.summary, level: ev.level, input: ev.input, diff: ev.diff, warning: ev.warning });
        this.toolBlocks.set(ev.id, tb);
        this.blocks.push(tb);
        this.phase = 'tool';
        this.toolName = ev.name;
        break;
      }
      case 'tool_end': {
        const tb = this.toolBlocks.get(ev.id);
        if (tb) {
          tb.finish({ ok: ev.ok, durationMs: ev.durationMs, resultText: ev.resultText, diff: ev.diff, images: ev.images, meta: ev.meta });
          this.toolBlocks.delete(ev.id);
        }
        this.phase = 'thinking';
        break;
      }
      case 'usage': {
        this.lastContext = ev.context;
        break;
      }
      case 'compaction_start': {
        const cb = new CompactionBlock(ev.reason, ev.estimatedTokens);
        this.currentCompaction = cb;
        this.blocks.push(cb);
        break;
      }
      case 'compaction_end': {
        let cb = this.currentCompaction;
        if (!cb) {
          cb = new CompactionBlock(ev.reason);
          this.blocks.push(cb);
        }
        cb.complete({
          tokensBefore: ev.tokensBefore,
          tokensAfter: ev.tokensAfter,
          coldMessages: ev.coldMessageCount ?? 0,
          collapsed: ev.collapsedScreenshots,
          preserved: ev.preservedScreenshots ?? 0,
          usedFallback: ev.usedFallback,
          summary: ev.summary,
        });
        this.currentCompaction = null;
        break;
      }
      case 'todo_update': {
        if (!this.todoBlock) {
          this.todoBlock = new TodoBlock();
          this.blocks.push(this.todoBlock);
        }
        this.todoBlock.setItems(ev.items);
        break;
      }
      case 'gui_interrupt': {
        this.blocks.push(new NoticeBlock(`检测到真人操作，Computer Use 已暂停: ${ev.reason}`, 'warn'));
        break;
      }
      case 'gui_state': {
        const info = ev.info ? `（${ev.info}）` : '';
        this.blocks.push(new NoticeBlock(ev.enabled ? `Computer Use 已开启${info}` : 'Computer Use 已关闭', 'info'));
        break;
      }
      case 'mode_change': {
        this.blocks.push(new NoticeBlock(`模式已切换为 ${MODE_LABEL[ev.mode]}`, 'info'));
        break;
      }
      case 'model_change': {
        this.blocks.push(new NoticeBlock(`模型已切换为 ${ev.model}`, 'info'));
        this.tasks?.reattach({ modelAlias: ev.model });
        break;
      }
      case 'notice': {
        if (ev.text.startsWith('Compaction ')) break;
        this.blocks.push(new NoticeBlock(ev.text, ev.level ?? 'info'));
        break;
      }
      case 'error': {
        this.blocks.push(new NoticeBlock(ev.error, 'error'));
        if (this.currentCompaction && this.currentCompaction.phase === 'running') {
          this.currentCompaction.fail(ev.error);
          this.currentCompaction = null;
        }
        break;
      }
      case 'turn_end': {
        this.finalizeAssistant();
        if (ev.aborted) this.blocks.push(new NoticeBlock('已中断当前生成。', 'warn'));
        this.phase = 'idle';
        this.requestStartedAt = 0;
        break;
      }
      case 'session_cleared': {
        this.blocks = [];
        this.todoBlock = null;
        this.currentAssistant = null;
        this.currentCompaction = null;
        this.toolBlocks.clear();
        this.scrollOffset = 0;
        this.tasks?.reattach({ sessionId: this.loop.sessionId });
        break;
      }
      default:
        break;
    }
    this.invalidate();
    this.schedulePaint();
  }

  private ensureAssistant(): AssistantBlock {
    if (!this.currentAssistant) {
      const ab = new AssistantBlock();
      this.currentAssistant = ab;
      this.blocks.push(ab);
    }
    return this.currentAssistant;
  }

  private finalizeAssistant(): void {
    const ab = this.currentAssistant;
    if (!ab) return;
    ab.streaming = false;
    ab.touch();
    if (!ab.text.trim() && !ab.thinking.trim()) {
      const idx = this.blocks.indexOf(ab);
      if (idx >= 0) this.blocks.splice(idx, 1);
    }
    this.currentAssistant = null;
  }

  private askPermission(req: PermissionRequest): Promise<PermissionResponse> {
    return new Promise<PermissionResponse>((resolve) => {
      const prompt = new ApprovalPrompt(req);
      const block = new ApprovalBlock(prompt);
      this.approvals.push({ prompt, block, resolve });
      this.scrollOffset = 0;
      this.blocks.push(block);
      this.invalidate();
      this.schedulePaint();
    });
  }

  private activeApproval(): PendingApproval | null {
    return this.approvals[0] ?? null;
  }

  private resolveApproval(resp: PermissionResponse): void {
    const pa = this.approvals.shift();
    if (!pa) return;
    const idx = this.blocks.indexOf(pa.block);
    if (idx >= 0) this.blocks.splice(idx, 1);
    pa.resolve(resp);
    this.invalidate();
    this.schedulePaint();
  }

  // ───────────────────────────── history rebuild ─────────────────────────────

  private rebuildFromHistory(): void {
    const th = this.theme;
    const blocks: Block[] = [];
    const toolMap = new Map<string, ToolBlock>();
    for (const msg of this.loop.history) {
      const kind = msg.meta?.kind;
      if (kind === 'environment' || kind === 'reminder') continue;
      if (kind === 'compaction') {
        const rawSummary = textOfMessage(msg);
        const m = /<handoff_summary>([\s\S]*?)<\/handoff_summary>/.exec(rawSummary);
        const body = (m ? m[1] : rawSummary).trim();
        const lines = [th.brightMagenta('↻ 上下文压缩摘要（交接单）')];
        for (const l of body.split(/\r?\n/)) lines.push(th.dim(l));
        blocks.push(new RawBlock(lines));
        continue;
      }
      if (kind === 'screenshot') {
        const n = msg.content.filter((b) => b.type === 'image').length;
        if (n > 0) blocks.push(new RawBlock([th.dim(`  [压缩时保留的最近截图 ×${n}]`)]));
        continue;
      }
      if (msg.role === 'user') {
        if (kind === 'tool_result' || msg.content.some((b) => b.type === 'tool_result')) {
          for (const b of msg.content) {
            if (b.type !== 'tool_result') continue;
            const tb = toolMap.get(b.toolUseId);
            if (!tb) continue;
            const { text, images } = toolResultText(b.content);
            tb.finish({ ok: !b.isError, durationMs: 0, resultText: text, images: images.length ? images : undefined });
            tb.restored = true;
          }
          continue;
        }
        const text = textOfMessage(msg);
        if (text.trim()) blocks.push(new UserBlock(text));
        continue;
      }
      // assistant
      let text = '';
      let thinking = '';
      const toolUses: Array<{ id: string; name: string; input: Record<string, unknown> }> = [];
      for (const b of msg.content) {
        if (b.type === 'text') text += (text ? '\n' : '') + b.text;
        else if (b.type === 'thinking') thinking += b.thinking;
        else if (b.type === 'tool_use') toolUses.push({ id: b.id, name: b.name, input: b.input ?? {} });
      }
      if (text.trim() || thinking.trim()) {
        blocks.push(new AssistantBlock(text, thinking, false));
      }
      for (const tu of toolUses) {
        const tb = new ToolBlock({ id: tu.id, name: tu.name, summary: summarizeToolInput(tu.name, tu.input), level: 'L0', input: tu.input });
        tb.done = true;
        tb.ok = true;
        tb.durationMs = 0;
        tb.restored = true;
        blocks.push(tb);
        toolMap.set(tu.id, tb);
      }
    }
    if (this.loop.todo.length > 0) {
      const tb = new TodoBlock();
      tb.setItems(this.loop.todo);
      blocks.push(tb);
      this.todoBlock = tb;
    } else {
      this.todoBlock = null;
    }
    this.blocks = blocks;
  }

  // ───────────────────────────── rendering ─────────────────────────────

  private invalidate(): void {
    // Header/status lines are recomputed every frame; block caches invalidate via touch().
  }

  private schedulePaint(): void {
    if (this.paintScheduled || !this.running) return;
    this.paintScheduled = true;
    setImmediate(() => {
      this.paintScheduled = false;
      if (this.running) this.paint();
    });
  }

  paint(): void {
    if (!this.screen.active) return;
    const { cols, rows } = this.screen.size;
    const { lines, cursor } = this.renderFrame(cols, rows);
    this.screen.paint(lines, cursor);
  }

  private forceRepaint(): void {
    if (!this.screen.active) return;
    this.screen.writeRaw('\x1b[2J\x1b[H');
    this.paint();
  }

  private onTick(): void {
    this.spinnerFrame++;
    if (this.ctrlCArmedAt && Date.now() - this.ctrlCArmedAt > 1200) {
      this.ctrlCArmedAt = 0;
      this.schedulePaint();
      return;
    }
    const busy = this.busy || this.loop?.busy || !!this.activeApproval() || !!this.currentCompaction;
    const taskNeedsTick =
      (this.view?.kind === 'task' && (this.tasks?.counts().running ?? 0) > 0) ||
      this.taskApprovals.length > 0 ||
      !!this.taskApprovalModal ||
      (this.tasks?.pendingApprovals ?? 0) > 0;
    if (busy || taskNeedsTick) this.schedulePaint();
  }

  private modelLabel(): string {
    const alias = this.loop.modelAlias;
    try {
      const r = this.loop.gateway.resolveModel(alias);
      return r.model && r.model !== alias ? `${alias} (${r.model})` : alias;
    } catch {
      return alias;
    }
  }

  private headerLines(inner: number): [string, string] {
    const th = this.theme;
    const loop = this.loop;
    const ctx = loop.getContextInfo();
    const limit = ctx.limit || loop.config.context.hardLimit;
    const cachePct = Math.round(ctx.cacheHitRate * 100);
    const ctxColor = ctx.zone === 'hard' ? th.brightRed : ctx.zone === 'soft' ? th.brightYellow : th.brightCyan;
    const line1 =
      th.bold(`nekocoder v${NEKOCODER_VERSION}`) +
      th.gray('  |  ') +
      th.dim('Model: ') +
      th.brightCyan(this.modelLabel()) +
      th.gray('  |  ') +
      th.dim('Ctx: ') +
      ctxColor(`${formatTokens(ctx.tokens)} / ${formatTokens(limit)}`) +
      th.dim(' (') +
      (cachePct > 0 ? th.green(`Cache ${cachePct}%`) : th.dim(`Cache ${cachePct}%`)) +
      th.dim(')');
    const modeLabel = MODE_LABEL[loop.mode];
    const modeColor = loop.mode === 'plan' ? th.brightMagenta : loop.mode === 'auto-edit' ? th.brightYellow : th.brightCyan;
    const guiText = loop.guiEnabled ? th.brightGreen('[ON]') : th.gray('[OFF]');
    const git = this.gitInfo.branch ? ` (${this.gitInfo.branch}${this.gitInfo.dirty ? '*' : ''})` : '';
    const counts = this.tasks ? this.tasks.counts() : null;
    let tasksPart = '';
    if (counts) {
      const attention = counts.pendingApprovals > 0 || counts.pendingReviews > 0;
      const badge = `Tasks ${counts.running}▶ ${counts.waiting}⏸ ${counts.done}✓`;
      tasksPart = th.gray('  |  ') + (attention ? th.bold(th.brightYellow(badge)) : th.dim(badge));
    }
    const line2 =
      th.dim('Mode: ') +
      th.bold(modeColor(`[${modeLabel}]`)) +
      th.gray('  |  ') +
      th.dim('GUI: ') +
      guiText +
      th.gray('  |  ') +
      th.dim('Workspace: ') +
      th.white(loop.cwd) +
      (git ? th.green(git) : '') +
      tasksPart;
    void inner;
    return [line1, line2];
  }

  private allBodyLines(width: number): string[] {
    const th = this.theme;
    const out: string[] = [];
    for (const b of this.blocks) {
      const lines = b.getLines(width, th);
      if (!lines.length) continue;
      if (out.length > 0) out.push('');
      out.push(...lines);
    }
    return out;
  }

  private slashMatches(): SlashCommand[] {
    const t = this.editor.text;
    if (!t.startsWith('/') || /\s/.test(t)) return [];
    if (this.slashDismissedText === t) return [];
    return matchSlashCommands(t);
  }

  private slashPopupLines(width: number, matches: ReturnType<typeof matchSlashCommands>): string[] {
    const th = this.theme;
    const idx = Math.max(0, Math.min(this.slashIndex, matches.length - 1));
    return matches.map((c, i) => {
      const usage = formatSlashUsage(c);
      const sel = i === idx;
      const label = sel ? th.bold(th.inverse(` ${usage} `)) : usage;
      return truncateToWidth(`  ${sel ? th.brightCyan('▸ ') : '  '}${label} ${th.dim(c.description)}`, width);
    });
  }

  private confirmOverlayLines(width: number, th: Theme): string[] {
    const m = this.confirmModal!;
    const lines: string[] = [];
    lines.push(th.brightYellow('─'.repeat(width)));
    for (const raw of m.lines) {
      for (const l of wrapPlain(raw, Math.max(10, width - 2))) lines.push(` ${truncateToWidth(l, width - 1)}`);
    }
    lines.push(th.brightCyan(` ${m.hint}`));
    lines.push(th.brightYellow('─'.repeat(width)));
    return lines;
  }

  private bodyView(width: number, bodyH: number): string[] {
    const th = this.theme;
    // One blank padding row above and below the content so it never touches the separators.
    const innerH = Math.max(1, bodyH - 2);
    let padded: string[];
    if (this.view) {
      let lines: string[];
      try {
        lines = this.view.render(width, innerH);
      } catch (e) {
        lines = [th.red(`视图渲染失败: ${(e as Error)?.message ?? String(e)}`)];
      }
      const visible = lines.slice(0, innerH);
      while (visible.length < innerH) visible.push('');
      padded = ['', ...visible, ''];
    } else {
      const all = this.allBodyLines(width);
      const maxScroll = Math.max(0, all.length - innerH);
      if (this.scrollOffset > maxScroll) this.scrollOffset = maxScroll;
      if (this.scrollOffset < 0) this.scrollOffset = 0;
      const end = all.length - this.scrollOffset;
      const start = Math.max(0, end - innerH);
      const visible = all.slice(start, Math.min(all.length, start + innerH));
      while (visible.length < innerH) visible.push('');
      padded = ['', ...visible, ''];
    }
    // overlay: task approval modal / confirm modal / main approval in a view / picker / slash popup
    let overlay: string[] | null = null;
    if (this.taskApprovalModal) {
      overlay = this.taskApprovalModal.prompt.render(width, th, Math.max(6, bodyH - 8));
    } else if (this.confirmModal) {
      overlay = this.confirmOverlayLines(width, th);
    } else if (this.activeApproval() && this.view) {
      overlay = this.activeApproval()!.prompt.render(width, th, Math.max(6, bodyH - 8));
    } else if (this.picker) {
      const pk = this.picker.picker;
      const chrome = 3 + (pk.footer ? 1 : 0); // title + filter + index line + footer
      overlay = pk.render(width, Math.max(1, bodyH - chrome), th);
    } else if (!this.activeApproval() && !this.view) {
      const matches = this.slashMatches();
      if (matches.length > 0) overlay = this.slashPopupLines(width, matches);
    }
    if (overlay && overlay.length > 0) {
      const lines = overlay.slice(0, bodyH);
      const startRow = Math.max(0, bodyH - lines.length);
      padded.splice(startRow, lines.length, ...lines);
    }
    return padded;
  }

  private inputLine(inner: number): { line: string; cursorCol: number } {
    const th = this.theme;
    const prompt = th.brightCyan(th.bold('> '));
    const promptW = 2;
    if (this.taskApprovalModal) {
      return { line: `${prompt}${th.dim('任务审批中… 按 y 本次 / t 本任务 / a 本会话 / n 拒绝 / e 意见，Esc 拒绝')}`, cursorCol: promptW };
    }
    if (this.confirmModal) {
      return { line: `${prompt}${th.dim('确认？按 y / Enter 确认，n / Esc 取消')}`, cursorCol: promptW };
    }
    if (this.picker) {
      return { line: `${prompt}${th.dim('在列表中选择…（输入可过滤，Esc 取消）')}`, cursorCol: promptW };
    }
    if (this.activeApproval()) {
      return { line: `${prompt}${th.dim('等待审批… 按 y / a / n / e 或 Esc 拒绝')}`, cursorCol: promptW };
    }
    if (this.view) {
      const inp = this.view.input?.();
      if (inp) {
        const promptText = th.brightCyan(th.bold(inp.prompt));
        const pw = Math.max(1, visibleWidth(inp.prompt));
        const text = inp.editor.text;
        if (!text) {
          const hint = inp.placeholder ?? '';
          return { line: `${promptText}${th.dim(truncateToWidth(hint, Math.max(0, inner - pw), ''))}`, cursorCol: pw };
        }
        const avail = Math.max(4, inner - pw - 1);
        const disp = inp.editor.getDisplay(avail);
        return { line: `${promptText}${disp.text}`, cursorCol: pw + disp.cursorCol };
      }
      return { line: `${prompt}${th.dim(truncateToWidth('当前在任务视图中 · Esc 返回主对话', Math.max(0, inner - promptW), ''))}`, cursorCol: promptW };
    }
    const text = this.editor.text;
    if (!text) {
      const hint = this.busy || this.loop?.busy ? BUSY_HINT : INPUT_HINT;
      return { line: `${prompt}${th.dim(truncateToWidth(hint, Math.max(0, inner - promptW), ''))}`, cursorCol: promptW };
    }
    const avail = Math.max(4, inner - promptW - 1);
    const disp = this.editor.getDisplay(avail);
    return { line: `${prompt}${disp.text}`, cursorCol: promptW + disp.cursorCol };
  }

  private statusLine(inner: number): string {
    const th = this.theme;
    const sep = th.gray(' · ');
    const parts: string[] = [];
    const busy = this.busy || this.loop.busy;
    if (this.activeApproval()) {
      parts.push(th.brightYellow('⏸ 等待审批'));
      parts.push(th.dim('y 允许本次 · a 本会话允许 · n 拒绝 · e 附带修改意见 · Esc 拒绝'));
    } else if (this.currentCompaction && this.currentCompaction.phase === 'running' && !this.busy) {
      const frame = SPINNER[this.spinnerFrame % SPINNER.length];
      parts.push(th.brightMagenta(`${frame} 压缩上下文中…`));
    } else if (busy) {
      const frame = SPINNER[this.spinnerFrame % SPINNER.length];
      let label = '处理中…';
      if (this.busy) {
        if (this.phase === 'generating') label = '生成中…';
        else if (this.phase === 'tool') label = `执行工具 ${this.toolName}…`;
        else if (this.phase === 'compacting') label = '压缩上下文中…';
        else label = '思考中…';
      } else {
        label = '压缩上下文中…';
      }
      const elapsed = this.requestStartedAt ? formatDuration(Date.now() - this.requestStartedAt) : '';
      parts.push(th.brightCyan(`${frame} ${label}`) + (elapsed ? th.dim(` ${elapsed}`) : '') + th.dim(' · Esc 中断'));
    } else if (this.picker) {
      parts.push(th.dim('↑/↓ 选择 · Enter 确认 · Esc 取消 · 直接输入可过滤'));
    } else if (this.view) {
      parts.push(th.brightCyan(`视图: ${this.view.title()}`));
    } else {
      parts.push(th.dim(`会话 ${this.loop.sessionId} · ${this.loop.stats.requests} 次请求 · ${formatUsd(this.loop.stats.costUsd)}`));
    }
    if (this.taskApprovals.length > 0 || this.taskApprovalModal) {
      const req = this.taskApprovalModal?.req ?? this.taskApprovals[0]?.req;
      if (req) {
        const verb = req.toolName === 'run_shell' ? '想运行' : `请求 ${req.toolName}`;
        const summary = req.summary.replace(/\s+/g, ' ').slice(0, 48);
        const queued = this.taskApprovals.length + (this.taskApprovalModal ? 1 : 0);
        const more = queued > 1 ? ` (+${queued - 1})` : '';
        parts.push(th.brightYellow(`⏸ ${req.taskId ?? 'task'} ${verb} ${summary}${more} · Ctrl+Y 处理`));
      }
    }
    if (this.scrollOffset > 0 && !this.view) {
      parts.push(th.yellow(`↕ 上滚 ${this.scrollOffset} 行 · PageDown/滚轮下滚回到底部`));
    }
    if (this.queue.length) parts.push(th.yellow(`↳ 已排队 ${this.queue.length} 条`));
    if (this.ctrlCArmedAt && Date.now() - this.ctrlCArmedAt <= 1200 && !busy) parts.push(th.yellow('再按一次 Ctrl+C 退出'));
    void inner;
    return `  ${parts.join(sep)}`;
  }

  /** Build the full frame for a terminal of `cols` × `rows` (0-based cursor included). */
  renderFrame(cols: number, rows: number): { lines: string[]; cursor: CursorPos | null } {
    const th = this.theme;
    const w = Math.max(40, cols);
    const h = Math.max(12, rows);
    const inner = w - 1;
    const [h1, h2] = this.headerLines(inner);
    const sep = th.gray('─'.repeat(inner));
    const lines: string[] = [truncateToWidth(h1, inner, ''), truncateToWidth(h2, inner, ''), sep];
    const bodyH = h - 6;
    lines.push(...this.bodyView(inner, bodyH));
    lines.push(sep);
    const input = this.inputLine(inner);
    lines.push(truncateToWidth(input.line, inner, ''));
    lines.push(truncateToWidth(this.statusLine(inner), inner, ''));
    const inputRow = 4 + bodyH;
    const viewNoInput = !!this.view && !this.view.input?.();
    const cursor: CursorPos | null =
      this.activeApproval() || this.picker || this.confirmModal || this.taskApprovalModal || viewNoInput
        ? null
        : { row: inputRow, col: input.cursorCol };
    return { lines, cursor };
  }

  /** Convenience for tests: styled frame lines only. */
  compose(cols: number, rows: number): string[] {
    return this.renderFrame(cols, rows).lines;
  }

  // ───────────────────────────── input handling ─────────────────────────────

  private handleData = (chunk: Buffer | string): void => {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    if (!text) return;
    if (this.escTimer) {
      clearTimeout(this.escTimer);
      this.escTimer = null;
    }
    const { keys, rest } = parseKeys(this.inputBuffer + text);
    this.inputBuffer = rest;
    for (const key of keys) {
      this.handleKey(key);
      if (!this.running) return;
    }
    if (this.inputBuffer === '\x1b') {
      this.escTimer = setTimeout(() => {
        this.escTimer = null;
        if (this.inputBuffer === '\x1b') {
          this.inputBuffer = '';
          this.handleKey({ name: 'escape' });
        }
      }, 40);
    }
  };

  private handleResize = (): void => {
    if (!this.running) return;
    this.forceRepaint();
  };

  private isBusy(): boolean {
    return this.busy || this.loop.busy;
  }

  handleKey(key: KeyEvent): void {
    // 1. permission approval prompt captures all keys
    const pa = this.activeApproval();
    if (pa) {
      if (key.name === 'ctrl+l') {
        this.forceRepaint();
        return;
      }
      if (key.name === 'ctrl+c') {
        this.resolveApproval({ decision: 'deny' });
        return;
      }
      if (key.name === 'wheelup' || key.name === 'wheeldown') {
        this.scrollTranscript(key.name === 'wheelup' ? 3 : -3);
        return;
      }
      const resp = pa.prompt.handleKey(key);
      if (resp) this.resolveApproval(resp);
      else {
        pa.block.touch();
        this.invalidate();
        this.schedulePaint();
      }
      return;
    }
    // 2. task approval modal (Ctrl+Y, non-modal until opened)
    if (this.taskApprovalModal) {
      const m = this.taskApprovalModal;
      if (key.name === 'ctrl+l') {
        this.forceRepaint();
        return;
      }
      if (key.name === 'ctrl+c') {
        this.resolveTaskApproval({ decision: 'deny' });
        return;
      }
      const resp = m.prompt.handleKey(key);
      if (resp) this.resolveTaskApproval(resp);
      else {
        this.invalidate();
        this.schedulePaint();
      }
      return;
    }
    // 3. confirm modal (y/Enter confirm · n/Esc cancel)
    if (this.confirmModal) {
      const m = this.confirmModal;
      if (key.name === 'ctrl+l') {
        this.forceRepaint();
        return;
      }
      const ch = key.name === 'char' && key.ch ? key.ch.toLowerCase() : '';
      if (key.name === 'escape' || key.name === 'ctrl+c' || ch === 'n') {
        this.confirmModal = null;
        try {
          m.onNo?.();
        } catch {
          // ignore
        }
        this.invalidate();
        this.schedulePaint();
        return;
      }
      if (key.name === 'enter' || ch === 'y') {
        this.confirmModal = null;
        try {
          m.onYes();
        } catch {
          // ignore
        }
        this.invalidate();
        this.schedulePaint();
        return;
      }
      return;
    }
    // 4. picker overlay
    if (this.picker) {
      const pk = this.picker;
      if (key.name === 'ctrl+l') {
        this.forceRepaint();
        return;
      }
      if (key.name === 'ctrl+c' || key.name === 'ctrl+d') {
        this.picker = null;
        pk.onCancel?.();
        this.invalidate();
        this.schedulePaint();
        return;
      }
      const action = pk.picker.handleKey(key);
      if (action === 'cancel') {
        this.picker = null;
        pk.onCancel?.();
      } else if (action === 'select') {
        const sel = pk.picker.selected();
        this.picker = null;
        if (sel) pk.onSelect(sel.value);
      }
      this.invalidate();
      this.schedulePaint();
      return;
    }
    // 5. active task view captures everything else
    if (this.view) {
      this.handleViewKey(key);
      return;
    }
    // 6. global bindings (main transcript)
    if (key.name === 'wheelup' || key.name === 'shift+up' || key.name === 'ctrl+up' || key.name === 'alt+up') {
      this.scrollTranscript(key.name === 'shift+up' ? 1 : 3);
      return;
    }
    if (key.name === 'wheeldown' || key.name === 'shift+down' || key.name === 'ctrl+down' || key.name === 'alt+down') {
      this.scrollTranscript(key.name === 'shift+down' ? -1 : -3);
      return;
    }
    if (key.name === 'ctrl+l') {
      this.forceRepaint();
      return;
    }
    if (key.name === 'ctrl+c') {
      this.handleMainCtrlC();
      return;
    }
    if (key.name === 'ctrl+d') {
      this.handleCtrlD();
      return;
    }
    if (key.name === 'pageup' || key.name === 'pagedown') {
      const { rows } = this.screen.size;
      const bodyH = Math.max(3, Math.max(12, rows) - 6);
      const step = Math.max(1, bodyH - 3);
      if (key.name === 'pageup') this.scrollTranscript(step);
      else this.scrollTranscript(-step);
      return;
    }
    // task shortcuts
    if (key.name === 'ctrl+t') {
      this.openPanel();
      return;
    }
    if (key.name === 'ctrl+r') {
      this.handleCtrlR();
      return;
    }
    if (key.name === 'ctrl+b') {
      this.openBoard();
      return;
    }
    if (key.name === 'ctrl+y') {
      this.openNextTaskApproval();
      return;
    }
    if (key.name === 'alt' && key.ch && /^[1-9]$/.test(key.ch)) {
      this.openTaskByIndex(Number(key.ch) - 1);
      return;
    }
    // 7. slash completion popup
    const matches = this.slashMatches();
    if (matches.length > 0) {
      const idx = Math.max(0, Math.min(this.slashIndex, matches.length - 1));
      if (key.name === 'up') {
        this.slashIndex = (idx - 1 + matches.length) % matches.length;
        this.invalidate();
        this.schedulePaint();
        return;
      }
      if (key.name === 'down') {
        this.slashIndex = (idx + 1) % matches.length;
        this.invalidate();
        this.schedulePaint();
        return;
      }
      if (key.name === 'tab') {
        const cmd = matches[idx];
        this.editor.setText(`/${cmd.name} `);
        this.slashIndex = 0;
        this.slashDismissedText = null;
        this.invalidate();
        this.schedulePaint();
        return;
      }
      if (key.name === 'enter') {
        const cmd = matches[idx];
        this.editor.clear();
        this.editor.addHistory(`/${cmd.name}`);
        this.slashIndex = 0;
        this.slashDismissedText = null;
        this.dispatchInput(`/${cmd.name}`);
        this.invalidate();
        this.schedulePaint();
        return;
      }
      if (key.name === 'escape') {
        this.slashDismissedText = this.editor.text;
        this.invalidate();
        this.schedulePaint();
        return;
      }
    }
    // 8. editor / mode / abort
    if (key.name === 'shift+tab') {
      this.cycleMode();
      return;
    }
    if (key.name === 'escape') {
      if (this.isBusy()) {
        this.loop.abort();
      }
      return;
    }
    const action = this.editor.handleKey(key);
    if (action === 'submit') {
      this.submitInput();
      return;
    }
    if (action === 'changed' || action === 'history') {
      this.slashDismissedText = null;
      this.slashIndex = 0;
      this.ctrlCArmedAt = 0;
      this.invalidate();
      this.schedulePaint();
    }
  }

  private handleViewKey(key: KeyEvent): void {
    const view = this.view;
    if (!view) return;
    if (key.name === 'ctrl+l') {
      this.forceRepaint();
      return;
    }
    if (key.name === 'wheelup' || key.name === 'shift+up' || key.name === 'ctrl+up' || key.name === 'alt+up') {
      view.scroll?.(key.name === 'shift+up' ? 1 : 3);
      return;
    }
    if (key.name === 'wheeldown' || key.name === 'shift+down' || key.name === 'ctrl+down' || key.name === 'alt+down') {
      view.scroll?.(key.name === 'shift+down' ? -1 : -3);
      return;
    }
    if (key.name === 'pageup' || key.name === 'pagedown') {
      const { rows } = this.screen.size;
      const bodyH = Math.max(3, Math.max(12, rows) - 6);
      const step = Math.max(1, bodyH - 3);
      view.scroll?.(key.name === 'pageup' ? step : -step);
      return;
    }
    if (key.name === 'ctrl+t') {
      if (view.kind === 'tasks') this.closeView();
      else this.openPanel();
      return;
    }
    if (key.name === 'ctrl+r') {
      this.handleCtrlR();
      return;
    }
    if (key.name === 'ctrl+b') {
      if (view.kind === 'board') this.closeView();
      else this.openBoard(this.currentTaskInfo()?.swarmId);
      return;
    }
    if (key.name === 'ctrl+y') {
      this.openNextTaskApproval();
      return;
    }
    if (key.name === 'ctrl+x') {
      const id = view.taskId();
      if (id) this.confirmCancelTask(id);
      return;
    }
    if (key.name === 'alt' && key.ch && /^[1-9]$/.test(key.ch)) {
      this.openTaskByIndex(Number(key.ch) - 1);
      return;
    }
    if (key.name === 'ctrl+c') {
      if (view.clearInput?.()) return;
      this.handleMainCtrlC();
      return;
    }
    if (key.name === 'ctrl+d') {
      this.handleCtrlD();
      return;
    }
    view.handleKey(key, this);
  }

  private handleMainCtrlC(): void {
    if (this.editor.text) {
      this.editor.clear();
      this.ctrlCArmedAt = 0;
    } else if (this.isBusy()) {
      this.loop.abort();
    } else {
      const now = Date.now();
      if (now - this.ctrlCArmedAt <= 1200) {
        this.ctrlCArmedAt = 0;
        this.quit(0);
        return;
      }
      this.ctrlCArmedAt = now;
    }
    this.invalidate();
    this.schedulePaint();
  }

  private handleCtrlD(): void {
    if (this.editor.text) return;
    const viewEditor = this.view?.input?.()?.editor;
    if (viewEditor?.text) return;
    if (this.isBusy()) return;
    const running = this.tasks ? this.tasks.counts().running : 0;
    if (running > 0) {
      this.confirm(
        `有 ${running} 个任务在运行，退出会中断它们，下次启动可以续跑。`,
        () => this.quit(0),
        undefined,
        'y/Enter 确认退出 · n/Esc 取消',
      );
      return;
    }
    this.quit(0);
  }

  private confirmCancelTask(id: string): void {
    let info: TaskInfo | null = null;
    try {
      info = this.tasks.getInfo(id);
    } catch {
      info = null;
    }
    if (!info) {
      this.notice(`任务 ${id} 不存在。`, 'warn');
      return;
    }
    if (info.state === 'merged' || info.state === 'rejected' || info.state === 'cancelled' || info.state === 'failed') {
      this.notice(`任务 ${id} 已结束（${info.state}）。`, 'info');
      return;
    }
    if (info.state === 'review' || info.state === 'conflicted') {
      this.notice(`任务 ${id} 正在等待审阅，请用 /reject ${id} 或在审阅界面里放弃。`, 'info');
      return;
    }
    this.confirm(`取消任务 ${id}「${info.title}」？任务会立即中断。`, () => {
      void this.tasks
        .cancelTask(id)
        .then((msg) => this.notice(msg, 'info'))
        .catch((e) => this.notice(`取消失败: ${(e as Error)?.message ?? String(e)}`, 'error'))
        .finally(() => this.paint());
    });
  }

  /** Scroll the transcript; positive = older lines (up), negative = back toward the live tail. */
  private scrollTranscript(delta: number): void {
    this.scrollOffset = Math.max(0, this.scrollOffset + delta);
    this.invalidate();
    this.schedulePaint();
  }

  private cycleMode(): void {
    const order: Mode[] = ['normal', 'auto-edit', 'plan'];
    const next = order[(order.indexOf(this.loop.mode) + 1) % order.length];
    this.loop.setMode(next);
    this.invalidate();
    this.schedulePaint();
  }

  private pushBlock(block: Block): void {
    this.blocks.push(block);
    this.invalidate();
    this.schedulePaint();
  }

  private submitInput(): void {
    const text = this.editor.text.trim();
    if (!text) return;
    this.editor.clear();
    this.editor.addHistory(text);
    this.slashDismissedText = null;
    this.slashIndex = 0;
    if (this.isBusy()) {
      if (text.startsWith('/')) {
        const parsed = parseSlash(text);
        if (parsed && parsed.known) {
          this.invalidate();
          this.schedulePaint();
          void this.handleSlash(parsed);
          return;
        }
        this.pushBlock(new NoticeBlock(`未知命令 /${parsed?.name ?? ''}。输入 /help 查看可用命令。`, 'warn'));
        return;
      }
      this.queue.push(text);
      this.pushBlock(new NoticeBlock(`已排队（当前生成结束后自动发送）: ${text}`, 'info'));
      return;
    }
    this.dispatchInput(text);
  }

  private dispatchInput(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (trimmed.startsWith('/')) {
      const parsed = parseSlash(trimmed);
      if (!parsed) {
        this.pushBlock(new NoticeBlock(`无法识别的命令: ${trimmed}`, 'warn'));
        return;
      }
      void this.handleSlash(parsed);
      return;
    }
    void this.runTurn(trimmed);
  }

  private async runTurn(text: string): Promise<void> {
    if (this.isBusy()) {
      this.queue.push(text);
      this.invalidate();
      this.schedulePaint();
      return;
    }
    const loop = this.loop;
    this.busy = true;
    this.phase = 'thinking';
    this.requestStartedAt = Date.now();
    this.currentAssistant = null;
    this.scrollOffset = 0;
    this.blocks.push(new UserBlock(text));
    this.invalidate();
    this.schedulePaint();
    try {
      await loop.submit(text);
    } catch (e) {
      this.blocks.push(new NoticeBlock(`回合执行失败: ${(e as Error)?.message ?? String(e)}`, 'error'));
    } finally {
      this.finalizeAssistant();
      this.busy = false;
      this.phase = 'idle';
      this.requestStartedAt = 0;
      this.invalidate();
      this.schedulePaint();
      if (loop === this.loop && this.running) {
        const next = this.queue.shift();
        if (next !== undefined) {
          void this.runTurn(next);
        }
      }
    }
  }

  // ───────────────────────────── slash commands ─────────────────────────────

  private async handleSlash(parsed: ParsedSlash): Promise<void> {
    const th = this.theme;
    try {
      switch (parsed.name) {
        case 'plan': {
          const next: Mode = this.loop.mode === 'plan' ? 'normal' : 'plan';
          this.loop.setMode(next);
          break;
        }
        case 'gui': {
          const arg = parsed.argText.toLowerCase();
          if (arg !== 'on' && arg !== 'off') {
            this.pushBlock(new NoticeBlock(`用法: /gui on | off（当前 GUI: [${this.loop.guiEnabled ? 'ON' : 'OFF'}]）`, 'info'));
            break;
          }
          await this.loop.setGui(arg === 'on');
          break;
        }
        case 'compact': {
          if (this.loop.busy) {
            this.pushBlock(new NoticeBlock('当前正在生成，暂时无法压缩上下文。', 'warn'));
            break;
          }
          const focus = parsed.argText.trim() || undefined;
          this.phase = 'compacting';
          this.invalidate();
          this.schedulePaint();
          try {
            await this.loop.compact(focus);
          } finally {
            this.phase = 'idle';
          }
          break;
        }
        case 'model': {
          const name = parsed.args[0];
          if (!name) {
            this.openModelPicker();
            break;
          }
          if (!this.loop.setModel(name)) {
            // Not a configured alias — look it up in the gateway's live model list.
            void this.switchModelByName(name);
          }
          break;
        }
        case 'resume': {
          if (this.loop.busy || this.busy) {
            this.pushBlock(new NoticeBlock('请先按 Esc 中断当前生成，再恢复历史会话。', 'warn'));
            break;
          }
          const sessions = SessionStore.list(this.loop.config.configDir);
          if (!sessions.length) {
            this.pushBlock(new NoticeBlock('没有可恢复的历史会话。', 'info'));
            break;
          }
          this.openSessionPicker(sessions, (id) => void this.resumeSession(id));
          break;
        }
        case 'cost': {
          const lines = formatCostSummary(this.loop.getCostSummary());
          this.pushBlock(new RawBlock(lines.map((l) => th.dim(l))));
          break;
        }
        case 'tasks': {
          this.openPanel();
          break;
        }
        case 'board': {
          this.openBoard();
          break;
        }
        case 'review': {
          this.openReviewFromSlash(parsed.args[0]);
          break;
        }
        case 'merge': {
          const id = parsed.args[0];
          if (!id) {
            this.pushBlock(new NoticeBlock('用法: /merge <id>', 'info'));
            break;
          }
          const res = await this.tasks.mergeTask(id);
          if (res.ok) {
            this.pushBlock(
              new NoticeBlock(`已合并任务 ${id}${res.files && res.files.length ? `（${res.files.length} 个文件: ${res.files.join(', ')}）` : ''}`, 'info'),
            );
          } else if (res.conflicted) {
            this.pushBlock(
              new NoticeBlock(
                `任务 ${id} 合并冲突（主工作区未改动）：${(res.conflictFiles ?? []).join(', ') || res.error || ''}。用 /review ${id} 查看冲突选项。`,
                'error',
              ),
            );
          } else {
            this.pushBlock(new NoticeBlock(`合并失败: ${res.error ?? res.state}`, 'error'));
          }
          break;
        }
        case 'reject': {
          const id = parsed.args[0];
          if (!id) {
            this.pushBlock(new NoticeBlock('用法: /reject <id>', 'info'));
            break;
          }
          const msg = await this.tasks.rejectTask(id);
          this.pushBlock(new NoticeBlock(msg, 'info'));
          break;
        }
        case 'task': {
          const sub = parsed.args[0];
          if (!sub) {
            this.pushBlock(
              new NoticeBlock('用法: /task <id> | /task new <标题> | /task cancel <id> | /task retry <id> | /task clean', 'info'),
            );
            break;
          }
          if (sub === 'new') {
            const title = parsed.argText.replace(/^new\s*/i, '').trim();
            if (!title) {
              this.pushBlock(new NoticeBlock('用法: /task new <标题>', 'info'));
              break;
            }
            const info = await this.tasks.createTask({ title, brief: { goal: title }, mode: 'edit' });
            this.pushBlock(new NoticeBlock(`已创建任务 ${info.id} · ${info.title}（目标是标题；可在实时视图中发消息补充要求）`, 'info'));
            this.openTask(info.id);
            break;
          }
          if (sub === 'cancel') {
            const id = parsed.args[1];
            if (!id) {
              this.pushBlock(new NoticeBlock('用法: /task cancel <id>', 'info'));
              break;
            }
            const msg = await this.tasks.cancelTask(id);
            this.pushBlock(new NoticeBlock(msg, 'info'));
            break;
          }
          if (sub === 'retry') {
            const id = parsed.args[1];
            if (!id) {
              this.pushBlock(new NoticeBlock('用法: /task retry <id>', 'info'));
              break;
            }
            const info = await this.tasks.retryTask(id);
            this.pushBlock(new NoticeBlock(`已用同一份 brief 重建任务 ${info.id}（原任务 ${id}）`, 'info'));
            this.openTask(info.id);
            break;
          }
          if (sub === 'clean') {
            const msg = await this.tasks.clean();
            this.pushBlock(new NoticeBlock(msg, 'info'));
            break;
          }
          this.tasks.getInfo(sub);
          this.openTask(sub);
          break;
        }
        case 'swarm': {
          const goal = parsed.argText.trim();
          if (!goal) {
            this.pushBlock(new NoticeBlock('用法: /swarm <目标>', 'info'));
            break;
          }
          void this.runTurn(`请调用 swarm_plan 工具，为以下目标制定多角色蜂群计划（先出计划，用户确认后才会创建任务）：\n${goal}`);
          break;
        }
        case 'clear': {
          if (this.loop.busy || this.busy) {
            this.pushBlock(new NoticeBlock('请先按 Esc 中断当前生成，再清空会话。', 'warn'));
            break;
          }
          this.loop.clear();
          break;
        }
        case 'help': {
          this.pushBlock(new RawBlock(helpLines()));
          break;
        }
        default: {
          this.pushBlock(new NoticeBlock(`未知命令 /${parsed.name}。输入 /help 查看可用命令。`, 'warn'));
          break;
        }
      }
    } catch (e) {
      this.pushBlock(new NoticeBlock(`命令 /${parsed.name} 执行失败: ${(e as Error)?.message ?? String(e)}`, 'error'));
    }
    this.invalidate();
    this.schedulePaint();
  }

  private openReviewFromSlash(id?: string): void {
    if (id) {
      try {
        this.tasks.getInfo(id);
      } catch {
        this.pushBlock(new NoticeBlock(`未知任务 ${id}`, 'warn'));
        return;
      }
      this.openReview(id);
      return;
    }
    const cur = this.currentTaskInfo();
    if (cur && (cur.state === 'review' || cur.state === 'conflicted')) {
      this.openReview(cur.id);
      return;
    }
    const target = orderedTaskList(this.tasks).find((t) => t.state === 'review' || t.state === 'conflicted');
    if (!target) {
      this.pushBlock(new NoticeBlock('没有待审阅的任务。', 'info'));
      return;
    }
    this.openReview(target.id);
  }

  private openPicker(opts: { title: string; items: PickerItem<string>[]; footer?: string; onSelect: (value: string) => void; onCancel?: () => void }): void {
    this.picker = {
      picker: new Picker<string>({ title: opts.title, items: opts.items, footer: opts.footer }),
      onSelect: opts.onSelect,
      onCancel: opts.onCancel,
    };
    this.invalidate();
    this.schedulePaint();
  }

  private modelPickerBaseItems(loop: AgentLoop): PickerItem<string>[] {
    return Object.keys(loop.config.models).map((alias) => {
      const m = loop.config.models[alias];
      const current = alias === loop.modelAlias ? ' · 当前' : '';
      return { label: alias, detail: `${m.provider} · ${m.model}${current}`, value: alias };
    });
  }

  /** Merge configured aliases with models discovered on the gateway (deduplicated by provider + upstream id). */
  private buildModelPickerItems(
    loop: AgentLoop,
    remotes: RemoteModel[],
    providerName: string,
    remoteByAlias: Map<string, { providerName: string; remote: RemoteModel }>,
  ): PickerItem<string>[] {
    const items = this.modelPickerBaseItems(loop);
    const taken = new Set<string>(Object.keys(loop.config.models));
    remoteByAlias.clear();
    for (const r of remotes) {
      if (Object.values(loop.config.models).some((m) => m.provider === providerName && m.model === r.id)) continue;
      let alias = r.id;
      let n = 2;
      while (taken.has(alias)) alias = `${r.id}#${n++}`;
      taken.add(alias);
      remoteByAlias.set(alias, { providerName, remote: r });
      const bits = [`${providerName} · 网关模型`];
      if (r.contextWindow) bits.push(`ctx ${formatTokens(r.contextWindow)}`);
      if (r.displayName) bits.push(r.displayName);
      if (r.supportsTools === false) bits.push('不支持工具');
      items.push({ label: alias, detail: bits.join(' · '), value: alias });
    }
    return items;
  }

  private openModelPicker(): void {
    const loop = this.loop;
    const remoteByAlias = new Map<string, { providerName: string; remote: RemoteModel }>();
    const baseFooter = '↑/↓ 选择 · Enter 切换 · Esc 取消';
    this.openPicker({
      title: '/model 选择模型',
      items: this.modelPickerBaseItems(loop),
      footer: `${baseFooter} · 正在从网关获取模型列表…`,
      onSelect: (alias) => this.selectModelFromPicker(alias, remoteByAlias),
    });
    const pk = this.picker?.picker;
    if (!pk) return;
    // Hot-fetch the gateway's current model list; the picker is usable immediately with configured aliases
    // and updates in place when the list arrives.
    void (async () => {
      let remotes: RemoteModel[];
      let providerName: string;
      try {
        const info = resolveProviderForAlias(loop.config, loop.modelAlias);
        providerName = info.providerName;
        remotes = await fetchRemoteModels(loop.config, { alias: loop.modelAlias, timeoutMs: 8000 });
      } catch {
        if (this.running && this.picker?.picker === pk) {
          pk.setFooter(`${baseFooter} · 网关模型列表不可用`);
          this.invalidate();
          this.schedulePaint();
        }
        return;
      }
      if (!this.running || this.picker?.picker !== pk) return;
      pk.setItems(this.buildModelPickerItems(loop, remotes, providerName, remoteByAlias));
      pk.setFooter(`${baseFooter} · 网关返回 ${remotes.length} 个模型`);
      this.invalidate();
      this.schedulePaint();
    })();
  }

  private selectModelFromPicker(alias: string, remoteByAlias: Map<string, { providerName: string; remote: RemoteModel }>): void {
    const loop = this.loop;
    const info = remoteByAlias.get(alias);
    if (info) {
      const cfg = modelConfigForRemote(loop.config, info.providerName, info.remote);
      loop.config.models[alias] = cfg;
      this.persistModelAlias(alias, cfg);
      if (loop.setModel(alias)) {
        this.pushBlock(new NoticeBlock(`已将网关模型 ${info.remote.id} 保存为模型别名 "${alias}"。`, 'info'));
      } else {
        this.pushBlock(new NoticeBlock(`未知模型别名 "${alias}"`, 'warn'));
      }
    } else if (!loop.setModel(alias)) {
      this.pushBlock(new NoticeBlock(`未知模型别名 "${alias}"`, 'warn'));
    }
    this.invalidate();
    this.schedulePaint();
  }

  /** Add a discovered model alias to config.json (merging only `models.<alias>`; other keys are preserved). */
  private persistModelAlias(alias: string, cfg: ModelConfig): void {
    try {
      const file = path.join(this.loop.config.configDir, 'config.json');
      if (!fs.existsSync(file)) return;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const obj = raw as Record<string, unknown>;
      const models =
        obj.models && typeof obj.models === 'object' && !Array.isArray(obj.models) ? (obj.models as Record<string, unknown>) : {};
      if (alias in models) return;
      models[alias] = cfg;
      obj.models = models;
      fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    } catch {
      // non-fatal: the alias still works for this session
    }
  }

  /** `/model <name>` fallback: resolve names (or exact upstream ids) from the gateway's live model list. */
  private async switchModelByName(name: string): Promise<void> {
    const loop = this.loop;
    try {
      const info = resolveProviderForAlias(loop.config, loop.modelAlias);
      const remotes = await fetchRemoteModels(loop.config, { alias: loop.modelAlias, timeoutMs: 8000 });
      const hit = findRemoteModel(remotes, name);
      if (hit && loop === this.loop && this.running) {
        const { alias, existing } = modelAliasForRemote(loop.config, info.providerName, hit);
        if (!existing) {
          const cfg = modelConfigForRemote(loop.config, info.providerName, hit);
          loop.config.models[alias] = cfg;
          this.persistModelAlias(alias, cfg);
        }
        if (loop.setModel(alias)) {
          if (alias !== name) {
            this.pushBlock(new NoticeBlock(`网关模型 ${hit.id} 已保存为别名 "${alias}" 并切换。`, 'info'));
          }
          this.invalidate();
          this.schedulePaint();
          return;
        }
      }
    } catch {
      // gateway unreachable or /models unsupported — fall through to the alias warning
    }
    if (loop !== this.loop || !this.running) return;
    this.pushBlock(new NoticeBlock(`未知模型别名 "${name}"。可用模型: ${Object.keys(loop.config.models).join(', ')}`, 'warn'));
    this.invalidate();
    this.schedulePaint();
  }

  private sessionPickerItems(sessions: SessionSummary[]): PickerItem<string>[] {
    return sessions.map((s) => ({
      label: clip(s.title || s.id, 60),
      detail: `${s.id} · ${s.model || '?'} · ${s.messageCount} msgs · ${formatWhen(s.updatedAt)}`,
      value: s.id,
    }));
  }

  private openSessionPicker(sessions: SessionSummary[], onSelect: (id: string) => void, onCancel?: () => void): void {
    this.openPicker({
      title: '/resume 选择要恢复的会话',
      items: this.sessionPickerItems(sessions),
      footer: '↑/↓ 选择 · Enter 恢复 · Esc 取消',
      onSelect,
      onCancel,
    });
  }

  private startupResumePicker(): void {
    const fresh = this.loop;
    // Exclude the throwaway session created for this picker and any empty leftovers.
    const sessions = SessionStore.list(fresh.config.configDir).filter((s) => s.id !== fresh.sessionId && s.messageCount > 0);
    if (!sessions.length) {
      this.pushBlock(new NoticeBlock('没有可恢复的历史会话，已开始新会话。', 'info'));
      return;
    }
    this.freshSessionCandidate = { id: fresh.sessionId, filePath: fresh.session.filePath, screenshotsDir: fresh.session.screenshotsDir, tempDir: fresh.session.tempDir };
    this.openSessionPicker(
      sessions,
      (id) => void this.resumeSession(id),
      () => {
        this.freshSessionCandidate = null;
        this.pushBlock(new NoticeBlock('已取消恢复，开始新会话。', 'info'));
      },
    );
  }

  /** Delete the empty session created before the startup resume picker, if it was never used. */
  private cleanupFreshSession(old: AgentLoop): void {
    const cand = this.freshSessionCandidate;
    if (!cand || cand.id !== old.sessionId) return;
    this.freshSessionCandidate = null;
    if (old.history.length > 0 || old.stats.requests > 0) return;
    try {
      fs.rmSync(cand.filePath, { force: true });
      fs.rmSync(cand.screenshotsDir, { recursive: true, force: true });
      fs.rmSync(cand.tempDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup only
    }
  }

  private async resumeSession(id: string): Promise<void> {
    if (this.isBusy()) {
      this.pushBlock(new NoticeBlock('当前正在生成，请先按 Esc 中断后再恢复会话。', 'warn'));
      return;
    }
    const old = this.loop;
    try {
      const { loop, resumed } = await this.createLoop({ resume: true, sessionId: id });
      if (!resumed) {
        this.pushBlock(new NoticeBlock(`无法恢复会话 ${id}`, 'error'));
        return;
      }
      this.blocks = [];
      this.todoBlock = null;
      this.toolBlocks.clear();
      this.bindLoop(loop, true);
      try {
        await old.dispose();
      } catch {
        // ignore
      }
      this.cleanupFreshSession(old);
      this.pushWelcome();
      this.pushBlock(new NoticeBlock(`已恢复会话 ${id}（${loop.history.length} 条上下文消息）`, 'info'));
    } catch (e) {
      this.pushBlock(new NoticeBlock(`恢复会话失败: ${(e as Error)?.message ?? String(e)}`, 'error'));
    }
    this.invalidate();
    this.schedulePaint();
  }
}

/** Expose the active session title helper for tests. */
export function describeSession(s: SessionSummary): string {
  return `${s.title || s.id} · ${s.model} · ${s.messageCount} msgs`;
}

export type { TodoItem };
