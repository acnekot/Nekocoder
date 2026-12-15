/**
 * Task storage: append-only JSONL per task plus per-round patches.
 *
 *   ~/.nekocoder/tasks/<repoKey>/<taskId>/task.jsonl
 *   ~/.nekocoder/tasks/<repoKey>/<taskId>/patches/round-1.patch
 *   ~/.nekocoder/tasks/<repoKey>/swarm-<swarmId>/board.jsonl
 *   ~/.nekocoder/tasks/<repoKey>/inbox/<taskId>.jsonl
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  HunkRef,
  MergeStrategy,
  TaskBrief,
  TaskEntry,
  TaskMeta,
  TaskReport,
  TaskState,
  Usage,
} from '../types.ts';

/** Stable short key for a repository/workspace path. */
export function repoKeyFor(dir: string): string {
  const norm = path.resolve(dir).replace(/\\/g, '/').toLowerCase();
  return crypto.createHash('sha1').update(norm).digest('hex').slice(0, 12);
}

export function generateTaskId(existing: Set<string> = new Set()): string {
  for (let i = 0; i < 50; i++) {
    const id = 't' + crypto.randomBytes(3).toString('hex').slice(0, 4);
    if (!existing.has(id)) return id;
  }
  return 't' + crypto.randomBytes(5).toString('hex').slice(0, 8);
}

export interface ReviewComment {
  id: string;
  round: number;
  file: string;
  hunk?: string;
  line?: number;
  body: string;
  outdated?: boolean;
  by: 'user' | 'ai';
}

export interface TaskRecord {
  meta: TaskMeta;
  state: TaskState;
  stateHistory: { ts: string; from: TaskState; to: TaskState; reason?: string }[];
  round: number;
  briefs: { round: number; brief: TaskBrief }[];
  reports: { round: number; report: TaskReport; commit: string }[];
  comments: ReviewComment[];
  decisions: { round: number; accepted: HunkRef[]; rejected: HunkRef[] }[];
  usage: Usage;
  costUsd: number;
  requests: number;
  merges: { strategy: MergeStrategy; result: 'applied' | 'conflict'; files: string[] }[];
  questions: { round: number; question: string }[];
  stale: boolean;
  staleFiles: string[];
  lastMessage?: string;
  updatedAt?: string;
  entries: TaskEntry[];
}

function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

/** Fold JSONL entries into an aggregated TaskRecord. */
export function foldTaskEntries(entries: TaskEntry[], id: string): TaskRecord | null {
  const metaEntry = entries.find((e): e is Extract<TaskEntry, { type: 'task_meta' }> => e.type === 'task_meta');
  if (!metaEntry) return null;
  const rec: TaskRecord = {
    meta: metaEntry.meta,
    state: 'queued',
    stateHistory: [],
    round: 1,
    briefs: [],
    reports: [],
    comments: [],
    decisions: [],
    usage: emptyUsage(),
    costUsd: 0,
    requests: 0,
    merges: [],
    questions: [],
    stale: false,
    staleFiles: [],
    entries,
  };
  for (const e of entries) {
    switch (e.type) {
      case 'task_meta':
        rec.meta = e.meta;
        break;
      case 'state':
        rec.state = e.to;
        rec.stateHistory.push({ ts: e.ts, from: e.from, to: e.to, ...(e.reason ? { reason: e.reason } : {}) });
        rec.updatedAt = e.ts;
        break;
      case 'brief':
        rec.briefs.push({ round: e.round, brief: e.brief });
        rec.round = Math.max(rec.round, e.round);
        if (e.round === 1) rec.lastMessage = e.brief.goal;
        break;
      case 'report': {
        rec.reports = rec.reports.filter((r) => r.round !== e.round);
        rec.reports.push({ round: e.round, report: e.report, commit: e.commit });
        rec.reports.sort((a, b) => a.round - b.round);
        rec.round = Math.max(rec.round, e.round);
        rec.lastMessage = e.report.summary;
        rec.updatedAt = e.ts;
        break;
      }
      case 'review_comment': {
        const existing = rec.comments.find((c) => c.id === e.id);
        const merged: ReviewComment = {
          id: e.id,
          round: e.round,
          file: e.file,
          ...(e.hunk ? { hunk: e.hunk } : {}),
          ...(e.line !== undefined ? { line: e.line } : {}),
          body: e.body,
          by: e.by ?? 'user',
          ...(e.outdated !== undefined || existing?.outdated ? { outdated: e.outdated ?? existing?.outdated } : {}),
        };
        if (existing) Object.assign(existing, merged);
        else rec.comments.push(merged);
        break;
      }
      case 'decision':
        rec.decisions = rec.decisions.filter((d) => d.round !== e.round);
        rec.decisions.push({ round: e.round, accepted: e.accepted, rejected: e.rejected });
        rec.decisions.sort((a, b) => a.round - b.round);
        rec.updatedAt = e.ts;
        break;
      case 'usage':
        rec.usage = {
          inputTokens: rec.usage.inputTokens + (e.usage.inputTokens ?? 0),
          outputTokens: rec.usage.outputTokens + (e.usage.outputTokens ?? 0),
          cacheReadTokens: rec.usage.cacheReadTokens + (e.usage.cacheReadTokens ?? 0),
          cacheWriteTokens: rec.usage.cacheWriteTokens + (e.usage.cacheWriteTokens ?? 0),
        };
        rec.costUsd += e.costUsd ?? 0;
        rec.requests += 1;
        break;
      case 'merge':
        rec.merges.push({ strategy: e.strategy, result: e.result, files: e.files });
        rec.updatedAt = e.ts;
        break;
      case 'question':
        rec.questions.push({ round: e.round, question: e.question });
        break;
      case 'stale':
        rec.stale = true;
        rec.staleFiles = e.files;
        rec.updatedAt = e.ts;
        break;
      default:
        break;
    }
  }
  rec.state = rec.stateHistory.length ? rec.stateHistory[rec.stateHistory.length - 1].to : 'queued';
  void id;
  return rec;
}

export class TaskStore {
  readonly configDir: string;
  readonly repoKey: string;
  readonly rootDir: string;

  constructor(configDir: string, repoKey: string) {
    this.configDir = path.resolve(configDir);
    this.repoKey = repoKey;
    this.rootDir = path.join(this.configDir, 'tasks', repoKey);
  }

  static forRepo(configDir: string, repoKey: string): TaskStore {
    return new TaskStore(configDir, repoKey);
  }

  /** All repo keys that have task directories under `configDir`. */
  static listRepoKeys(configDir: string): string[] {
    const root = path.join(path.resolve(configDir), 'tasks');
    try {
      return fs
        .readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
    } catch {
      return [];
    }
  }

  /** Find a task by id across every repo key. */
  static find(configDir: string, id: string): { store: TaskStore; record: TaskRecord } | null {
    for (const key of TaskStore.listRepoKeys(configDir)) {
      const store = new TaskStore(configDir, key);
      if (store.exists(id)) {
        const record = store.loadRecord(id);
        if (record) return { store, record };
      }
    }
    return null;
  }

  taskDir(id: string): string {
    return path.join(this.rootDir, id);
  }

  taskFile(id: string): string {
    return path.join(this.taskDir(id), 'task.jsonl');
  }

  patchesDir(id: string): string {
    return path.join(this.taskDir(id), 'patches');
  }

  patchFile(id: string, round: number): string {
    return path.join(this.patchesDir(id), `round-${round}.patch`);
  }

  swarmDir(swarmId: string): string {
    return path.join(this.rootDir, `swarm-${swarmId}`);
  }

  boardFile(swarmId: string): string {
    return path.join(this.swarmDir(swarmId), 'board.jsonl');
  }

  inboxFile(to: string): string {
    return path.join(this.rootDir, 'inbox', `${to}.jsonl`);
  }

  exists(id: string): boolean {
    return /^t[A-Za-z0-9]+$/.test(id) && fs.existsSync(this.taskFile(id));
  }

  /** Task ids present on disk (including swarm/inbox dirs are excluded by the t-prefix + jsonl check). */
  ids(): string[] {
    try {
      return fs
        .readdirSync(this.rootDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && /^t[A-Za-z0-9]+$/.test(d.name) && fs.existsSync(this.taskFile(d.name)))
        .map((d) => d.name)
        .sort();
    } catch {
      return [];
    }
  }

  create(meta: TaskMeta, brief: TaskBrief): void {
    fs.mkdirSync(this.patchesDir(meta.id), { recursive: true });
    const ts = meta.createdAt;
    this.append(meta.id, { type: 'task_meta', ts, meta });
    this.append(meta.id, { type: 'brief', ts, round: 1, brief });
  }

  append(id: string, entry: TaskEntry): void {
    fs.mkdirSync(this.taskDir(id), { recursive: true });
    fs.appendFileSync(this.taskFile(id), JSON.stringify(entry) + '\n', 'utf8');
  }

  readEntries(id: string): TaskEntry[] {
    const out: TaskEntry[] = [];
    let text: string;
    try {
      text = fs.readFileSync(this.taskFile(id), 'utf8');
    } catch {
      return out;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as TaskEntry);
      } catch {
        // ignore malformed line (e.g. crash mid-write)
      }
    }
    return out;
  }

  loadRecord(id: string): TaskRecord | null {
    return foldTaskEntries(this.readEntries(id), id);
  }

  writePatch(id: string, round: number, patchText: string): string {
    const file = this.patchFile(id, round);
    fs.mkdirSync(this.patchesDir(id), { recursive: true });
    fs.writeFileSync(file, patchText.endsWith('\n') || patchText === '' ? patchText : patchText + '\n', 'utf8');
    return file;
  }

  readPatch(id: string, round: number): string {
    try {
      return fs.readFileSync(this.patchFile(id, round), 'utf8');
    } catch {
      return '';
    }
  }

  cumulativePatchFile(id: string): string {
    return path.join(this.patchesDir(id), 'cumulative.patch');
  }

  writeCumulativePatch(id: string, patchText: string): string {
    const file = this.cumulativePatchFile(id);
    fs.mkdirSync(this.patchesDir(id), { recursive: true });
    fs.writeFileSync(file, patchText.endsWith('\n') || patchText === '' ? patchText : patchText + '\n', 'utf8');
    return file;
  }

  readCumulativePatch(id: string): string {
    try {
      return fs.readFileSync(this.cumulativePatchFile(id), 'utf8');
    } catch {
      return '';
    }
  }

  appendBoard(swarmId: string, entry: { ts: number; from: string; topic: string; body: string }): void {
    fs.mkdirSync(this.swarmDir(swarmId), { recursive: true });
    fs.appendFileSync(this.boardFile(swarmId), JSON.stringify(entry) + '\n', 'utf8');
  }

  readBoard(swarmId: string): { ts: number; from: string; topic: string; body: string }[] {
    let text: string;
    try {
      text = fs.readFileSync(this.boardFile(swarmId), 'utf8');
    } catch {
      return [];
    }
    const out: { ts: number; from: string; topic: string; body: string }[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as { ts: number; from: string; topic: string; body: string });
      } catch {
        // skip
      }
    }
    return out;
  }

  appendInbox(to: string, msg: { ts: number; from: string; body: string }): void {
    const file = this.inboxFile(to);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(msg) + '\n', 'utf8');
  }

  readInbox(to: string, since = 0): { ts: number; from: string; body: string }[] {
    let text: string;
    try {
      text = fs.readFileSync(this.inboxFile(to), 'utf8');
    } catch {
      return [];
    }
    const out: { ts: number; from: string; body: string }[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const m = JSON.parse(line) as { ts: number; from: string; body: string };
        if ((m.ts ?? 0) >= since) out.push(m);
      } catch {
        // skip
      }
    }
    return out;
  }

  /** Remove the on-disk task directory (patches included). */
  removeTask(id: string): void {
    try {
      fs.rmSync(this.taskDir(id), { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}
