/**
 * Session Store: append-only JSONL trajectory, resume, screenshots, cost stats.
 *   ~/.nekocoder/sessions/<session_id>.jsonl
 *   ~/.nekocoder/sessions/screenshots/<session_id>/shot-*.png
 *   ~/.nekocoder/sessions/tmp/<session_id>/ (shell full logs etc.)
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  CompactionRecord,
  ContentBlock,
  Message,
  Mode,
  SessionEntry,
  SessionStats,
  SessionSummary,
  TodoItem,
  Usage,
} from '../types.ts';
import { accumulateStats, cacheHitRate, createStats, totalPromptTokens } from './cost.ts';
import { buildPreservedScreenshotMessage } from '../context/compactor.ts';

export interface SessionMeta {
  id: string;
  createdAt: number;
  cwd: string;
  model: string;
  version: string;
  title?: string;
  /** parent session id for child agents (sub-agents and delegated task children) */
  parentSessionId?: string;
  /** task id for delegated task child sessions (hidden from /resume) */
  taskId?: string;
}

export interface LoadedSession {
  meta: SessionMeta | null;
  messages: Message[];
  compactions: CompactionRecord[];
  stats: SessionStats;
  todos: TodoItem[];
  model?: string;
  mode?: Mode;
  guiEnabled?: boolean;
}

export function getSessionsRoot(configDir: string): string {
  return path.join(path.resolve(configDir), 'sessions');
}

export function generateSessionId(now: number = Date.now()): string {
  const d = new Date(now);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `${stamp}-${crypto.randomBytes(2).toString('hex')}`;
}

function isValidSessionId(id: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(id) && !id.includes('..');
}

/** Remove inline base64 from images that are stored on disk (keeps JSONL small). */
function sanitizeMessageForDisk(message: Message): Message {
  let changed = false;
  const content: ContentBlock[] = message.content.map((b) => {
    if (b.type === 'image' && b.path && b.dataBase64) {
      changed = true;
      const copy = { ...b };
      delete copy.dataBase64;
      return copy;
    }
    if (b.type === 'tool_result' && Array.isArray(b.content)) {
      const inner = b.content.map((ib) => {
        if (ib.type === 'image' && ib.path && ib.dataBase64) {
          changed = true;
          const copy = { ...ib };
          delete copy.dataBase64;
          return copy;
        }
        return ib;
      });
      return { ...b, content: inner };
    }
    return b;
  });
  return changed ? { ...message, content } : message;
}

/** Re-read screenshot files referenced by path when resuming a session. */
function hydrateMessage(message: Message): Message {
  let changed = false;
  const hydrateImage = (b: ContentBlock): ContentBlock => {
    if (b.type === 'image' && !b.dataBase64 && b.path) {
      try {
        const data = fs.readFileSync(b.path);
        changed = true;
        return { ...b, dataBase64: data.toString('base64') };
      } catch {
        return b;
      }
    }
    return b;
  };
  const content: ContentBlock[] = message.content.map((b) => {
    if (b.type === 'tool_result' && Array.isArray(b.content)) {
      return { ...b, content: b.content.map(hydrateImage) };
    }
    return hydrateImage(b);
  });
  return changed ? { ...message, content } : message;
}

export class SessionStore {
  readonly id: string;
  readonly configDir: string;
  readonly rootDir: string;
  readonly filePath: string;
  readonly screenshotsDir: string;
  readonly tempDir: string;
  meta: SessionMeta;
  private shotCounter = 0;

  private constructor(configDir: string, id: string, meta: SessionMeta) {
    this.configDir = path.resolve(configDir);
    this.id = id;
    this.rootDir = getSessionsRoot(this.configDir);
    this.filePath = path.join(this.rootDir, `${id}.jsonl`);
    this.screenshotsDir = path.join(this.rootDir, 'screenshots', id);
    this.tempDir = path.join(this.rootDir, 'tmp', id);
    this.meta = meta;
    fs.mkdirSync(this.rootDir, { recursive: true });
    fs.mkdirSync(this.screenshotsDir, { recursive: true });
    fs.mkdirSync(this.tempDir, { recursive: true });
  }

  static create(opts: {
    configDir: string;
    cwd: string;
    model: string;
    version?: string;
    id?: string;
    parentSessionId?: string;
    taskId?: string;
  }): SessionStore {
    const id = opts.id ?? generateSessionId();
    const meta: SessionMeta = {
      id,
      createdAt: Date.now(),
      cwd: path.resolve(opts.cwd),
      model: opts.model,
      version: opts.version ?? '0.1.0',
    };
    if (opts.parentSessionId) meta.parentSessionId = opts.parentSessionId;
    if (opts.taskId) meta.taskId = opts.taskId;
    const store = new SessionStore(opts.configDir, id, meta);
    const entry: SessionEntry = { type: 'session_meta', ...meta };
    store.append(entry);
    return store;
  }

  static open(configDir: string, id: string): SessionStore {
    if (!isValidSessionId(id)) throw new Error(`Invalid session id: ${id}`);
    const root = getSessionsRoot(configDir);
    const filePath = path.join(root, `${id}.jsonl`);
    if (!fs.existsSync(filePath)) throw new Error(`Session not found: ${id}`);
    let meta: SessionMeta | null = null;
    const lines = fs.readFileSync(filePath, 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as SessionEntry;
        if (entry.type === 'session_meta') {
          meta = {
            id: entry.id,
            createdAt: entry.createdAt,
            cwd: entry.cwd,
            model: entry.model,
            version: entry.version,
            title: entry.title,
            ...(entry.parentSessionId ? { parentSessionId: entry.parentSessionId } : {}),
            ...(entry.taskId ? { taskId: entry.taskId } : {}),
          };
          break;
        }
      } catch {
        // ignore malformed lines
      }
    }
    if (!meta) {
      meta = { id, createdAt: Date.now(), cwd: process.cwd(), model: '', version: '0.1.0' };
    }
    return new SessionStore(configDir, id, meta);
  }

  /** True when the JSONL file belongs to a child agent session (delegated task or sub-agent). */
  static isChildSessionFile(filePath: string): boolean {
    try {
      const fd = fs.openSync(filePath, 'r');
      try {
        const buf = Buffer.alloc(4096);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        const firstLine = buf.subarray(0, n).toString('utf8').split('\n')[0] ?? '';
        if (!firstLine.trim()) return false;
        const entry = JSON.parse(firstLine) as Partial<Extract<SessionEntry, { type: 'session_meta' }>>;
        if (entry.type !== 'session_meta') return false;
        return Boolean(entry.taskId || entry.parentSessionId);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return false;
    }
  }

  static list(configDir: string): SessionSummary[] {
    const root = getSessionsRoot(configDir);
    let files: string[];
    try {
      files = fs.readdirSync(root).filter((f) => f.endsWith('.jsonl'));
    } catch {
      return [];
    }
    const summaries: SessionSummary[] = [];
    for (const file of files) {
      const filePath = path.join(root, file);
      // P0: child sessions (delegated task children and sub-agents) never show up in /resume.
      if (SessionStore.isChildSessionFile(filePath)) continue;
      const id = file.slice(0, -'.jsonl'.length);
      let meta: SessionMeta | null = null;
      let title = '';
      let messageCount = 0;
      let costUsd = 0;
      let model = '';
      let updatedAt = 0;
      let createdAt = 0;
      try {
        updatedAt = fs.statSync(filePath).mtimeMs;
        const content = fs.readFileSync(filePath, 'utf8');
        for (const line of content.split('\n')) {
          if (!line.trim()) continue;
          let entry: SessionEntry;
          try {
            entry = JSON.parse(line) as SessionEntry;
          } catch {
            continue;
          }
          if (entry.type === 'session_meta') {
            meta = {
              id: entry.id,
              createdAt: entry.createdAt,
              cwd: entry.cwd,
              model: entry.model,
              version: entry.version,
              title: entry.title,
              ...(entry.parentSessionId ? { parentSessionId: entry.parentSessionId } : {}),
              ...(entry.taskId ? { taskId: entry.taskId } : {}),
            };
            model = entry.model;
            createdAt = entry.createdAt;
            title = entry.title ?? '';
          } else if (entry.type === 'message') {
            messageCount++;
            if (!title && entry.message.role === 'user' && entry.message.meta?.kind !== 'environment' && entry.message.meta?.kind !== 'reminder') {
              const tb = entry.message.content.find((b) => b.type === 'text');
              if (tb && tb.type === 'text') title = tb.text.replace(/\s+/g, ' ').trim().slice(0, 80);
            }
          } else if (entry.type === 'usage') {
            costUsd += entry.costUsd ?? 0;
          } else if (entry.type === 'meta') {
            if (entry.model) model = entry.model;
            if (entry.title) title = entry.title;
          }
        }
      } catch {
        continue;
      }
      summaries.push({
        id,
        filePath,
        createdAt: createdAt || updatedAt,
        updatedAt,
        cwd: meta?.cwd ?? '',
        model,
        title: title || '(no title)',
        messageCount,
        costUsd,
      });
    }
    summaries.sort((a, b) => b.updatedAt - a.updatedAt);
    return summaries;
  }

  append(entry: SessionEntry): void {
    fs.appendFileSync(this.filePath, JSON.stringify(entry) + '\n', 'utf8');
  }

  appendMessage(message: Message): void {
    this.append({ type: 'message', ts: Date.now(), message: sanitizeMessageForDisk(message) });
  }

  appendUsage(usage: Usage, model: string, opts?: { requestTokens?: number; costUsd?: number }): void {
    this.append({
      type: 'usage',
      ts: Date.now(),
      model,
      usage,
      requestTokens: opts?.requestTokens,
      costUsd: opts?.costUsd,
    });
  }

  appendCompaction(record: CompactionRecord): void {
    const { ts, summary, coldMessageCount, hotTailStart, tokensBefore, tokensAfter, reason, focus, collapsedScreenshots, summaryMessage, preservedImages } = record;
    this.append({
      type: 'compaction',
      ts,
      summary,
      coldMessageCount,
      hotTailStart,
      tokensBefore,
      tokensAfter,
      reason,
      focus,
      collapsedScreenshots,
      summaryMessage,
      preservedImages: preservedImages?.length
        ? (sanitizeMessageForDisk(buildPreservedScreenshotMessage(preservedImages)).content.filter(
            (b): b is Extract<ContentBlock, { type: 'image' }> => b.type === 'image',
          ))
        : undefined,
    });
  }

  appendTodo(items: TodoItem[]): void {
    this.append({ type: 'todo', ts: Date.now(), items: items.map((i) => ({ ...i })) });
  }

  appendMeta(meta: { model?: string; mode?: Mode; guiEnabled?: boolean; title?: string }): void {
    this.append({ type: 'meta', ts: Date.now(), ...meta });
    if (meta.model) this.meta.model = meta.model;
    if (meta.title) this.meta.title = meta.title;
  }

  /** Persist a PNG screenshot; returns its path and monotonically increasing index. */
  saveScreenshot(pngBase64: string, ext: 'png' | 'jpg' | 'jpeg' | 'webp' = 'png'): { path: string; index: number } {
    fs.mkdirSync(this.screenshotsDir, { recursive: true });
    const index = ++this.shotCounter;
    const file = path.join(this.screenshotsDir, `shot-${String(index).padStart(3, '0')}-${Date.now()}.${ext}`);
    fs.writeFileSync(file, Buffer.from(pngBase64, 'base64'));
    return { path: file, index };
  }

  /** Replay the JSONL log into the current in-memory state (applies compactions). */
  load(): LoadedSession {
    const result: LoadedSession = {
      meta: null,
      messages: [],
      compactions: [],
      stats: createStats(),
      todos: [],
    };
    let content: string;
    try {
      content = fs.readFileSync(this.filePath, 'utf8');
    } catch {
      return result;
    }
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      let entry: SessionEntry;
      try {
        entry = JSON.parse(line) as SessionEntry;
      } catch {
        continue;
      }
      switch (entry.type) {
        case 'session_meta':
          result.meta = {
            id: entry.id,
            createdAt: entry.createdAt,
            cwd: entry.cwd,
            model: entry.model,
            version: entry.version,
            title: entry.title,
            ...(entry.parentSessionId ? { parentSessionId: entry.parentSessionId } : {}),
            ...(entry.taskId ? { taskId: entry.taskId } : {}),
          };
          result.stats = createStats(entry.createdAt);
          result.model = entry.model;
          break;
        case 'message':
          result.messages.push(hydrateMessage(entry.message));
          break;
        case 'usage':
          result.stats = accumulateStats(result.stats, entry.usage, entry.costUsd ?? 0, entry.ts);
          break;
        case 'compaction': {
          const rec: CompactionRecord = {
            ts: entry.ts,
            summary: entry.summary,
            coldMessageCount: entry.coldMessageCount,
            hotTailStart: entry.hotTailStart,
            tokensBefore: entry.tokensBefore,
            tokensAfter: entry.tokensAfter,
            reason: entry.reason,
            focus: entry.focus,
            collapsedScreenshots: entry.collapsedScreenshots,
            summaryMessage: entry.summaryMessage,
          };
          result.compactions.push(rec);
          const carried = entry.preservedImages?.length
            ? [hydrateMessage(buildPreservedScreenshotMessage(entry.preservedImages))]
            : [];
          result.messages = [entry.summaryMessage, ...carried, ...result.messages.slice(entry.hotTailStart)];
          break;
        }
        case 'todo':
          result.todos = entry.items;
          break;
        case 'meta':
          if (entry.model) {
            result.model = entry.model;
            if (result.meta) result.meta.model = entry.model;
          }
          if (entry.mode) result.mode = entry.mode;
          if (typeof entry.guiEnabled === 'boolean') result.guiEnabled = entry.guiEnabled;
          if (entry.title && result.meta) result.meta.title = entry.title;
          break;
        case 'event':
          if (entry.name === 'child_usage' && entry.data && typeof entry.data === 'object') {
            const d = entry.data as { usage?: Usage; costUsd?: number };
            if (d.usage) {
              const prev = result.stats.tasks ?? { usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0 };
              result.stats.tasks = {
                usage: {
                  inputTokens: prev.usage.inputTokens + (d.usage.inputTokens ?? 0),
                  outputTokens: prev.usage.outputTokens + (d.usage.outputTokens ?? 0),
                  cacheReadTokens: prev.usage.cacheReadTokens + (d.usage.cacheReadTokens ?? 0),
                  cacheWriteTokens: prev.usage.cacheWriteTokens + (d.usage.cacheWriteTokens ?? 0),
                },
                costUsd: prev.costUsd + (d.costUsd ?? 0),
              };
            }
          }
          break;
        default:
          break;
      }
    }
    return result;
  }

  getStats(): SessionStats {
    return this.load().stats;
  }

  close(): void {
    // All writes are synchronous appends; nothing to flush.
  }
}

export function usageRate(usage: Usage): number {
  return cacheHitRate(usage);
}

export function usagePromptTotal(usage: Usage): number {
  return totalPromptTokens(usage);
}
