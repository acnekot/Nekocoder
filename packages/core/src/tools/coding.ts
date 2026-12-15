/**
 * Core coding primitives (the 8 canonical tools):
 *   read_file, glob, grep, edit_file, write_file, run_shell,
 *   spawn_subagent, todo_write
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { TodoItem, ToolContext, ToolDefinition, ToolResult } from '../types.ts';
import { READ_MAX_BYTES, READ_MAX_LINES, truncateReadOutput, truncateShellOutput } from '../context/truncate.ts';
import { createUnifiedDiff, diffStats } from '../utils/diff.ts';

// ───────────────────────────── helpers ─────────────────────────────

export function makeError(message: string): ToolResult {
  return { content: message, isError: true };
}

export function toDisplayPath(cwd: string, abs: string): string {
  const rel = path.relative(cwd, abs);
  if (!rel) return '.';
  if (rel.startsWith('..') || path.isAbsolute(rel)) return abs;
  return rel.split(path.sep).join('/');
}

export function resolveToolPath(cwd: string, p: string): string {
  let s = (p ?? '').trim();
  if (!s) return path.resolve(cwd);
  if (s === '~') s = os.homedir();
  else if (s.startsWith('~/') || s.startsWith('~\\')) s = path.join(os.homedir(), s.slice(2));
  return path.isAbsolute(s) ? path.resolve(s) : path.resolve(cwd, s);
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function num(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

/** Convert a glob pattern to a RegExp (`**`, `*`, `?`, `{a,b}`, `[abc]`). */
export function globToRegExp(glob: string): RegExp {
  const g = glob.replace(/\\/g, '/').trim();
  let re = '';
  let i = 0;
  while (i < g.length) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
      } else {
        re += '[^/]*';
        i++;
      }
    } else if (c === '?') {
      re += '[^/]';
      i++;
    } else if (c === '[') {
      const close = g.indexOf(']', i + 1);
      if (close === -1) {
        re += '\\[';
        i++;
      } else {
        let cls = g.slice(i + 1, close);
        if (cls.startsWith('!')) cls = '^' + cls.slice(1);
        re += `[${cls}]`;
        i = close + 1;
      }
    } else if (c === '{') {
      const close = g.indexOf('}', i + 1);
      if (close === -1) {
        re += '\\{';
        i++;
      } else {
        const alts = g
          .slice(i + 1, close)
          .split(',')
          .map((a) => a.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*'));
        re += `(?:${alts.join('|')})`;
        i = close + 1;
      }
    } else if ('\\^$+?.()|{}[]'.includes(c)) {
      re += '\\' + c;
      i++;
    } else {
      re += c;
      i++;
    }
  }
  return new RegExp(`^${re}$`, process.platform === 'win32' ? 'i' : '');
}

const DEFAULT_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'coverage',
  'target',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  '.turbo',
  '.cache',
]);

export interface WalkedFile {
  abs: string;
  rel: string;
}

/** Recursively list files under `base` (skips ignored dirs, symlinks and extra ignore globs). */
export function walkFiles(base: string, ctx: Pick<ToolContext, 'config'>): WalkedFile[] {
  const out: WalkedFile[] = [];
  const extraIgnore = (ctx.config.ignore ?? []).map((g) => globToRegExp(g));
  const MAX_FILES = 25_000;
  const stack: string[] = [base];
  while (stack.length && out.length < MAX_FILES) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (out.length >= MAX_FILES) break;
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
        const rel = path.relative(base, abs).split(path.sep).join('/');
        if (extraIgnore.some((re) => re.test(rel) || re.test(entry.name))) continue;
        stack.push(abs);
      } else if (entry.isFile()) {
        const rel = path.relative(base, abs).split(path.sep).join('/');
        if (extraIgnore.some((re) => re.test(rel))) continue;
        out.push({ abs, rel });
      }
    }
  }
  out.sort((a, b) => a.rel.localeCompare(b.rel));
  return out;
}

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function lineCount(text: string): number {
  if (text === '') return 0;
  const n = text.replace(/\r\n/g, '\n').split('\n');
  if (n[n.length - 1] === '') n.pop();
  return n.length;
}

// ───────────────────────────── read_file ─────────────────────────────

function readFileTool(): ToolDefinition {
  return {
    name: 'read_file',
    description:
      'Read a UTF-8 text file with 1-based line numbers. Output is capped at 800 lines / 40KB per call; when truncated, call again with start_line set to the next line. Always read a file before editing it.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path (absolute or relative to the workspace cwd)' },
        start_line: { type: 'integer', description: 'First line to return (1-based, inclusive)', minimum: 1 },
        end_line: { type: 'integer', description: 'Last line to return (1-based, inclusive)', minimum: 1 },
      },
      required: ['path'],
      additionalProperties: false,
    },
    permission: 'L0',
    concurrency: 'parallel',
    category: 'coding',
    summarize: (input, ctx) => {
      const p = str(input.path);
      const s = num(input.start_line);
      const e = num(input.end_line);
      const shown = ctx ? toDisplayPath(ctx.cwd, resolveToolPath(ctx.cwd, p)) : p;
      if (s !== undefined || e !== undefined) return `${shown} (L${s ?? 1}-${e ?? '…'})`;
      return shown;
    },
    async execute(input, ctx): Promise<ToolResult> {
      const p = str(input.path);
      if (!p) return makeError('path is required');
      const abs = resolveToolPath(ctx.cwd, p);
      const shown = toDisplayPath(ctx.cwd, abs);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(abs);
      } catch {
        return makeError(`File not found: ${p}`);
      }
      if (stat.isDirectory()) return makeError(`Path is a directory: ${p}. Use the glob tool to list files.`);
      const buf = fs.readFileSync(abs);
      if (looksBinary(buf)) return makeError(`File appears to be binary and cannot be read as text: ${p}`);
      const raw = buf.toString('utf8').replace(/\r\n/g, '\n');
      const allLines = raw.split('\n');
      if (allLines.length > 0 && allLines[allLines.length - 1] === '') allLines.pop();
      const totalLines = allLines.length;
      if (totalLines === 0) {
        return { content: `(empty file) ${shown} has 0 lines.`, meta: { path: abs, totalLines: 0, returnedLines: 0, truncated: false } };
      }

      let startLine = num(input.start_line) !== undefined ? Math.floor(num(input.start_line)!) : 1;
      if (startLine < 1) startLine = 1;
      if (startLine > totalLines) startLine = totalLines;
      const reqEndRaw = num(input.end_line) !== undefined ? Math.floor(num(input.end_line)!) : totalLines;
      if (reqEndRaw < startLine) return makeError(`end_line (${reqEndRaw}) must be greater than or equal to start_line (${startLine}).`);

      const requestedEnd = Math.min(reqEndRaw, totalLines);
      const capEnd = Math.min(requestedEnd, startLine + READ_MAX_LINES - 1);
      const slice = allLines.slice(startLine - 1, capEnd);
      const trunc = truncateReadOutput(slice.join('\n'), { maxLines: READ_MAX_LINES, maxBytes: READ_MAX_BYTES });
      const keptLines = trunc.text === '' ? [] : trunc.text.split('\n');
      const lastShown = startLine + keptLines.length - 1;
      const moreAvailable = lastShown < requestedEnd || trunc.truncated;

      const numbered = keptLines.map((l, i) => `${String(startLine + i).padStart(6)}\t${l}`).join('\n');
      let out = numbered;
      if (moreAvailable) {
        out += `\n\n[Output truncated: showing lines ${startLine}-${lastShown} of ${totalLines}. Call read_file again with start_line=${lastShown + 1} to continue.]`;
      }
      if (ctx.confineToCwd && (function outside() {
        const root = path.resolve(ctx.confineToCwd!);
        const target = path.resolve(abs);
        const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
        const r = norm(root);
        const t = norm(target);
        return !(t === r || t.startsWith(r.endsWith(path.sep) ? r : r + path.sep));
      })()) {
        const rel = path.relative(ctx.confineToCwd!, abs).split(path.sep).join('/');
        const same = path.join(ctx.confineToCwd!, rel);
        out += `\n\n[Note: this file is outside your task worktree (you read the main workspace path). Changes you make elsewhere are not part of your task — read the same-named file in your own worktree instead: ${same || ctx.confineToCwd}]`;
      }
      return {
        content: out,
        meta: {
          path: abs,
          startLine,
          endLine: lastShown,
          returnedLines: keptLines.length,
          totalLines,
          truncated: moreAvailable,
        },
      };
    },
  };
}

// ───────────────────────────── glob ─────────────────────────────

function globTool(): ToolDefinition {
  return {
    name: 'glob',
    description:
      'Find files matching a glob pattern (supports **, *, ?, {a,b}, [abc]) relative to `path` (default: workspace cwd). node_modules/.git/dist etc. are skipped. Returns up to 200 workspace-relative paths.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern, e.g. "src/**/*.ts" or "**/*.test.*"' },
        path: { type: 'string', description: 'Directory to search in (default: workspace cwd)' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    permission: 'L0',
    concurrency: 'parallel',
    category: 'coding',
    summarize: (input) => `${str(input.pattern)}${input.path ? ` in ${str(input.path)}` : ''}`,
    async execute(input, ctx): Promise<ToolResult> {
      const pattern = str(input.pattern);
      if (!pattern) return makeError('pattern is required');
      const base = resolveToolPath(ctx.cwd, str(input.path) || '.');
      let stat: fs.Stats;
      try {
        stat = fs.statSync(base);
      } catch {
        return makeError(`Path not found: ${input.path}`);
      }
      const re = globToRegExp(pattern);
      const matchBase = !pattern.replace(/\\/g, '/').includes('/');
      const MAX = 200;
      let matched: WalkedFile[];
      if (stat.isFile()) {
        const rel = path.basename(base);
        matched = re.test(rel) ? [{ abs: base, rel }] : [];
      } else {
        const files = walkFiles(base, ctx);
        matched = files.filter((f) => re.test(f.rel) || (matchBase && re.test(path.posix.basename(f.rel))));
      }
      const truncated = matched.length > MAX;
      const list = matched.slice(0, MAX);
      const display = list.map((f) => toDisplayPath(ctx.cwd, f.abs));
      if (display.length === 0) {
        return { content: `No files matched pattern "${pattern}".`, meta: { count: 0, truncated: false } };
      }
      let out = display.join('\n');
      if (truncated) out += `\n\n[Showing first ${MAX} of ${matched.length} matches. Narrow the pattern or path.]`;
      return { content: out, meta: { count: matched.length, shown: display.length, truncated } };
    },
  };
}

// ───────────────────────────── grep ─────────────────────────────

function grepTool(): ToolDefinition {
  return {
    name: 'grep',
    description:
      'Search file contents with a JavaScript regular expression. Returns "path:line: text" matches (default max 100). Use `include` (glob on file name, e.g. "*.ts" or "*.{ts,tsx}") to filter files.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression (JavaScript syntax)' },
        path: { type: 'string', description: 'File or directory to search (default: workspace cwd)' },
        include: { type: 'string', description: 'Glob filter applied to file names, e.g. "*.ts"' },
        max_results: { type: 'integer', description: 'Maximum number of matching lines to return (default 100, max 500)' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    permission: 'L0',
    concurrency: 'parallel',
    category: 'coding',
    summarize: (input) => `"${str(input.pattern)}"${input.include ? ` (${str(input.include)})` : ''}`,
    async execute(input, ctx): Promise<ToolResult> {
      const pattern = str(input.pattern);
      if (!pattern) return makeError('pattern is required');
      let re: RegExp;
      try {
        re = new RegExp(pattern);
      } catch (e) {
        return makeError(`Invalid regular expression: ${(e as Error).message}`);
      }
      const base = resolveToolPath(ctx.cwd, str(input.path) || '.');
      let stat: fs.Stats;
      try {
        stat = fs.statSync(base);
      } catch {
        return makeError(`Path not found: ${input.path}`);
      }
      const include = str(input.include).trim();
      const includeRe = include ? globToRegExp(include) : null;
      const maxResults = Math.min(500, Math.max(1, Math.floor(num(input.max_results) ?? 100)));

      let targets: WalkedFile[];
      if (stat.isFile()) {
        targets = [{ abs: base, rel: toDisplayPath(ctx.cwd, base) }];
      } else {
        targets = walkFiles(base, ctx)
          .filter((f) => !includeRe || includeRe.test(path.basename(f.abs)) || includeRe.test(f.rel))
          .slice(0, 8000);
      }

      const matches: string[] = [];
      let filesMatched = 0;
      let truncated = false;
      for (const t of targets) {
        if (matches.length >= maxResults) {
          truncated = true;
          break;
        }
        let buf: Buffer;
        try {
          const st = fs.statSync(t.abs);
          if (st.size > 2 * 1024 * 1024) continue;
          buf = fs.readFileSync(t.abs);
        } catch {
          continue;
        }
        if (looksBinary(buf)) continue;
        const lines = buf.toString('utf8').split(/\r?\n/);
        const rel = toDisplayPath(ctx.cwd, t.abs);
        let fileHit = false;
        for (let i = 0; i < lines.length; i++) {
          if (re.test(lines[i])) {
            fileHit = true;
            const line = lines[i].length > 320 ? lines[i].slice(0, 320) + '…' : lines[i];
            matches.push(`${rel}:${i + 1}: ${line.trimEnd()}`);
            if (matches.length >= maxResults) {
              truncated = true;
              break;
            }
          }
        }
        if (fileHit) filesMatched++;
        if (truncated) break;
      }

      if (matches.length === 0) {
        return { content: `No matches found for /${pattern}/${include ? ` in ${include}` : ''}.`, meta: { matches: 0, files: 0, truncated: false } };
      }
      let out = matches.join('\n');
      if (truncated) out += `\n\n[Results truncated at ${maxResults} matches. Narrow the pattern, include filter or path.]`;
      return { content: out, meta: { matches: matches.length, files: filesMatched, truncated } };
    },
  };
}

// ───────────────────────────── edit_file / write_file ─────────────────────────────

interface EditComputation {
  ok: boolean;
  error?: string;
  abs?: string;
  rel?: string;
  oldText?: string;
  newText?: string;
  diff?: string;
  additions?: number;
  deletions?: number;
  replaceAll?: boolean;
}

function computeEdit(input: Record<string, unknown>, ctx: ToolContext): EditComputation {
  const p = str(input.path);
  if (!p) return { ok: false, error: 'path is required' };
  const oldString = typeof input.old_string === 'string' ? input.old_string : '';
  const newString = typeof input.new_string === 'string' ? input.new_string : '';
  if (oldString === '') return { ok: false, error: 'old_string must not be empty. Use write_file to create a new file.' };
  if (oldString === newString) return { ok: false, error: 'old_string and new_string are identical; nothing to change.' };
  const abs = resolveToolPath(ctx.cwd, p);
  const rel = toDisplayPath(ctx.cwd, abs);
  let oldText: string;
  try {
    oldText = fs.readFileSync(abs, 'utf8');
  } catch {
    return { ok: false, error: `File not found: ${p}. Use write_file to create a new file.` };
  }
  const parts = oldText.split(oldString);
  const occurrences = parts.length - 1;
  const replaceAll = input.replace_all === true;
  if (occurrences === 0) {
    return { ok: false, error: `old_string not found in ${rel}. Read the file again to confirm the exact text (including whitespace and indentation).` };
  }
  if (occurrences > 1 && !replaceAll) {
    return {
      ok: false,
      error: `Found ${occurrences} occurrences of old_string in ${rel}. Provide more surrounding context so it matches exactly once, or set replace_all=true.`,
    };
  }
  const newText = replaceAll ? parts.join(newString) : oldText.replace(oldString, () => newString);
  const diff = createUnifiedDiff(oldText, newText, { fileName: rel });
  const stats = diffStats(diff);
  return { ok: true, abs, rel, oldText, newText, diff, additions: stats.additions, deletions: stats.deletions, replaceAll };
}

function editFileTool(): ToolDefinition {
  return {
    name: 'edit_file',
    description:
      'Replace an exact string in an existing file. old_string must match exactly once (include enough surrounding lines for uniqueness) unless replace_all=true. Returns a unified diff of the applied change.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path (absolute or relative to workspace cwd)' },
        old_string: { type: 'string', description: 'Exact text to replace' },
        new_string: { type: 'string', description: 'Replacement text' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence (default false)' },
      },
      required: ['path', 'old_string', 'new_string'],
      additionalProperties: false,
    },
    permission: 'L1',
    concurrency: 'serial',
    mutating: true,
    category: 'coding',
    summarize: (input, ctx) => {
      const p = str(input.path);
      return `edit ${ctx ? toDisplayPath(ctx.cwd, resolveToolPath(ctx.cwd, p)) : p}`;
    },
    preview(input, ctx) {
      const c = computeEdit(input, ctx);
      if (!c.ok) return { summary: `edit ${toDisplayPath(ctx.cwd, resolveToolPath(ctx.cwd, str(input.path)))}`, warning: c.error };
      return { summary: `edit ${c.rel} (+${c.additions} / -${c.deletions})`, diff: c.diff };
    },
    async execute(input, ctx): Promise<ToolResult> {
      const c = computeEdit(input, ctx);
      if (!c.ok) return makeError(c.error!);
      if (!c.diff) return { content: `No changes applied to ${c.rel}.`, meta: { path: c.abs, additions: 0, deletions: 0 } };
      fs.writeFileSync(c.abs!, c.newText!, 'utf8');
      const diffLines = c.diff.split('\n');
      const shownDiff = diffLines.slice(0, 400).join('\n') + (diffLines.length > 400 ? `\n... [diff truncated: ${diffLines.length - 400} more lines]` : '');
      return {
        content: `Edited ${c.rel} (+${c.additions} / -${c.deletions})${c.replaceAll ? ' [replace_all]' : ''}\n\n${shownDiff}`,
        meta: { path: c.abs, diff: c.diff, additions: c.additions, deletions: c.deletions },
      };
    },
  };
}

interface WriteComputation {
  ok: boolean;
  error?: string;
  abs?: string;
  rel?: string;
  oldText?: string | null;
  content?: string;
  diff?: string;
  additions?: number;
  deletions?: number;
  created?: boolean;
}

function computeWrite(input: Record<string, unknown>, ctx: ToolContext): WriteComputation {
  const p = str(input.path);
  if (!p) return { ok: false, error: 'path is required' };
  if (typeof input.content !== 'string') return { ok: false, error: 'content must be a string' };
  const content = input.content;
  const abs = resolveToolPath(ctx.cwd, p);
  const rel = toDisplayPath(ctx.cwd, abs);
  let oldText: string | null = null;
  try {
    const st = fs.statSync(abs);
    if (st.isDirectory()) return { ok: false, error: `Path is a directory: ${p}` };
    oldText = fs.readFileSync(abs, 'utf8');
  } catch {
    oldText = null;
  }
  if (oldText === content) {
    return { ok: true, abs, rel, oldText, content, diff: '', additions: 0, deletions: 0, created: false };
  }
  const diff = createUnifiedDiff(oldText, content, { fileName: rel });
  const stats = diffStats(diff);
  return { ok: true, abs, rel, oldText, content, diff, additions: stats.additions, deletions: stats.deletions, created: oldText === null };
}

function writeFileTool(): ToolDefinition {
  return {
    name: 'write_file',
    description:
      'Create a new file or overwrite an existing one with the given full content. Parent directories are created automatically. For small changes to existing files prefer edit_file.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path (absolute or relative to workspace cwd)' },
        content: { type: 'string', description: 'Full file content to write' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    permission: 'L1',
    concurrency: 'serial',
    mutating: true,
    category: 'coding',
    summarize: (input, ctx) => {
      const p = str(input.path);
      return `write ${ctx ? toDisplayPath(ctx.cwd, resolveToolPath(ctx.cwd, p)) : p}`;
    },
    preview(input, ctx) {
      const c = computeWrite(input, ctx);
      if (!c.ok) return { summary: `write ${toDisplayPath(ctx.cwd, resolveToolPath(ctx.cwd, str(input.path)))}`, warning: c.error };
      return {
        summary: `write ${c.rel} (+${c.additions} / -${c.deletions}${c.created ? ', new file' : ''})`,
        diff: c.diff,
      };
    },
    async execute(input, ctx): Promise<ToolResult> {
      const c = computeWrite(input, ctx);
      if (!c.ok) return makeError(c.error!);
      fs.mkdirSync(path.dirname(c.abs!), { recursive: true });
      fs.writeFileSync(c.abs!, c.content!, 'utf8');
      const lines = lineCount(c.content!);
      if (!c.diff) return { content: `${c.rel} is unchanged (${lines} lines).`, meta: { path: c.abs, additions: 0, deletions: 0, created: false } };
      const meta: Record<string, unknown> = { path: c.abs, diff: c.diff, additions: c.additions, deletions: c.deletions, created: c.created };
      if (c.created) return { content: `Created ${c.rel} (${lines} lines, +${c.additions}).`, meta };
      const diffLines = c.diff.split('\n');
      const shownDiff = diffLines.slice(0, 400).join('\n') + (diffLines.length > 400 ? `\n... [diff truncated: ${diffLines.length - 400} more lines]` : '');
      return { content: `Overwrote ${c.rel} (+${c.additions} / -${c.deletions})\n\n${shownDiff}`, meta };
    },
  };
}

// ───────────────────────────── run_shell ─────────────────────────────

export interface ShellRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

function killTree(childPid: number | undefined, child: { kill: (signal?: NodeJS.Signals | number) => boolean }): void {
  if (childPid) {
    if (process.platform === 'win32') {
      try {
        spawn('taskkill', ['/pid', String(childPid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } catch {
        // ignore
      }
    }
  }
  try {
    child.kill();
  } catch {
    // ignore
  }
}

/** Deterministic 10-port block base for a task id (exposed as NEKO_PORT_BASE to task shells). */
export function taskPortBase(taskId: string): number {
  let h = 0;
  for (let i = 0; i < taskId.length; i++) h = (h * 31 + taskId.charCodeAt(i)) >>> 0;
  return 20_000 + (h % 2_000) * 10;
}

export function runShellCommand(
  command: string,
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal; env?: Record<string, string> },
): Promise<ShellRunResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    let shellBin: string;
    let shellArgs: string[];
    if (process.platform === 'win32') {
      const pref = "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); $ProgressPreference = 'SilentlyContinue'; ";
      const forced = process.env.NEKOCODER_SHELL?.toLowerCase();
      if (forced === 'cmd') {
        shellBin = process.env.ComSpec || 'cmd.exe';
        shellArgs = ['/d', '/s', '/c', `chcp 65001>nul & ${command}`];
      } else if (forced === 'pwsh') {
        shellBin = 'pwsh';
        shellArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', pref + command];
      } else if (forced === 'bash' || forced === 'gitbash') {
        shellBin = process.env.NEKOCODER_BASH || 'bash';
        shellArgs = ['-c', command];
      } else {
        shellBin = 'powershell.exe';
        shellArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', pref + command];
      }
    } else {
      shellBin = process.env.SHELL || '/bin/bash';
      shellArgs = ['-lc', command];
    }

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(shellBin, shellArgs, {
        cwd: opts.cwd,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', ...(opts.env ?? {}) },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ stdout: '', stderr: `Failed to start shell: ${(e as Error).message}`, exitCode: 1, timedOut: false, aborted: false, durationMs: 0 });
      return;
    }

    const MAX_CAPTURE = 5 * 1024 * 1024;
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid, child);
    }, opts.timeoutMs);

    const onAbort = () => {
      aborted = true;
      killTree(child.pid, child);
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (outLen < MAX_CAPTURE) {
        outChunks.push(chunk);
        outLen += chunk.length;
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errLen < MAX_CAPTURE) {
        errChunks.push(chunk);
        errLen += chunk.length;
      }
    });

    const finish = (code: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      let stdout = Buffer.concat(outChunks).toString('utf8');
      let stderr = Buffer.concat(errChunks).toString('utf8');
      if (outLen >= MAX_CAPTURE) stdout += '\n... [stdout capture limit 5MB reached; output cut off] ...';
      if (errLen >= MAX_CAPTURE) stderr += '\n... [stderr capture limit 5MB reached; output cut off] ...';
      const exitCode = typeof code === 'number' ? code : timedOut || aborted ? 124 : signal ? 1 : 0;
      resolve({ stdout, stderr, exitCode, timedOut, aborted, durationMs: Date.now() - started });
    };

    child.on('error', (err) => {
      errChunks.push(Buffer.from(`Shell error: ${err.message}`));
      finish(1, null);
    });
    child.on('close', (code, signal) => finish(code, signal));
  });
}

let shellLogCounter = 0;

function runShellTool(): ToolDefinition {
  return {
    name: 'run_shell',
    description:
      'Run a shell command (Windows PowerShell by default) in the workspace and return exit code + combined output (stdout then stderr). Long output (>200 lines) keeps the first 60 and last 100 lines; the full log is saved to disk. Default timeout 120s, max 600s.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute' },
        cwd: { type: 'string', description: 'Working directory (default: workspace cwd)' },
        timeout_ms: { type: 'integer', description: 'Timeout in milliseconds (1000–600000, default 120000)' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    permission: 'L2',
    concurrency: 'serial',
    category: 'coding',
    summarize: (input) => {
      const c = str(input.command).replace(/\s+/g, ' ').trim();
      return c.length > 80 ? `${c.slice(0, 77)}...` : c;
    },
    async execute(input, ctx): Promise<ToolResult> {
      const command = str(input.command);
      if (!command.trim()) return makeError('command is required');
      const cwd = resolveToolPath(ctx.cwd, str(input.cwd) || '.');
      try {
        if (!fs.statSync(cwd).isDirectory()) return makeError(`cwd is not a directory: ${input.cwd}`);
      } catch {
        return makeError(`cwd not found: ${input.cwd}`);
      }
      const timeoutMs = Math.min(600_000, Math.max(1000, Math.floor(num(input.timeout_ms) ?? 120_000)));

      const taskEnv: Record<string, string> | undefined = ctx.taskId
        ? { NEKO_TASK_ID: ctx.taskId, NEKO_PORT_BASE: String(taskPortBase(ctx.taskId)) }
        : undefined;
      const res = await runShellCommand(command, { cwd, timeoutMs, signal: ctx.signal, env: taskEnv });
      if (res.aborted) return makeError('Command aborted by user.');

      const combinedRaw = [res.stdout, res.stderr].filter((s) => s.length > 0).join(res.stdout && !res.stdout.endsWith('\n') ? '\n' : '');
      let logPath = '';
      try {
        fs.mkdirSync(ctx.tempDir, { recursive: true });
        logPath = path.join(ctx.tempDir, `shell-${Date.now()}-${++shellLogCounter}.log`);
        fs.writeFileSync(logPath, `$ ${command}\n\n${combinedRaw}\n\n[exit_code=${res.exitCode}${res.timedOut ? ' timed_out' : ''} duration_ms=${res.durationMs}]\n`, 'utf8');
      } catch {
        logPath = '';
      }

      const trunc = truncateShellOutput(combinedRaw);
      let body = trunc.text;
      if (trunc.truncated) {
        body = body.replace(`[${trunc.omitted} lines omitted]`, `[${trunc.omitted} lines omitted — full log: ${logPath || 'unavailable'}]`);
      }
      if (res.timedOut) body = `[Command timed out after ${timeoutMs}ms and was terminated]\n${body}`;
      if (!body.trim()) body = '(no output)';

      const header = `exit_code: ${res.exitCode}${res.timedOut ? ' (timed out)' : ''} · ${res.durationMs}ms`;
      return {
        content: `${header}\n${body}`,
        isError: res.exitCode !== 0 || res.timedOut,
        meta: {
          exitCode: res.exitCode,
          timedOut: res.timedOut,
          truncated: trunc.truncated,
          totalLines: trunc.totalLines,
          fullLogPath: logPath,
          durationMs: res.durationMs,
        },
      };
    },
  };
}

// ───────────────────────────── spawn_subagent ─────────────────────────────

function spawnSubagentTool(): ToolDefinition {
  return {
    name: 'spawn_subagent',
    description:
      'Delegate an isolated READ-ONLY research sub-task to a fresh-context sub-agent restricted to read-only tools (read_file, glob, grep, todo_write, load_skill). Returns the sub-agent\'s final report. Use it to keep the main context clean. To delegate edits, use task_create instead (isolated worktree + user review/merge).',
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string', description: 'Short role label, e.g. "explorer" or "test-runner"' },
        prompt: { type: 'string', description: 'Complete, self-contained task for the sub-agent' },
        readonly: { type: 'boolean', description: 'Restrict the sub-agent to read-only tools (default true)' },
      },
      required: ['role', 'prompt'],
      additionalProperties: false,
    },
    permission: 'L0',
    concurrency: 'parallel',
    category: 'orchestration',
    summarize: (input) => `${str(input.role, 'subagent')}${input.readonly === false ? '' : ' (readonly)'}: ${str(input.prompt).slice(0, 60)}`,
    async execute(input, ctx): Promise<ToolResult> {
      const role = str(input.role).trim() || 'subagent';
      const prompt = str(input.prompt).trim();
      if (!prompt) return makeError('prompt is required');
      const readonly = input.readonly !== false;
      if (!readonly) {
        return makeError(
          'Writable sub-agents are not supported. Use task_create to delegate edits: the task child works in an isolated git worktree and the user reviews and merges its changes.',
        );
      }
      if (!ctx.spawnSubagent) return makeError('Sub-agents are not available in this context.');
      try {
        const res = await ctx.spawnSubagent({ role, prompt, readonly });
        return { content: res.text || '(sub-agent returned no output)', isError: !res.ok, meta: { role, readonly, usage: res.usage } };
      } catch (e) {
        return makeError(`Sub-agent failed: ${(e as Error).message}`);
      }
    },
  };
}

// ───────────────────────────── todo_write ─────────────────────────────

function todoWriteTool(): ToolDefinition {
  return {
    name: 'todo_write',
    description:
      'Create or update the structured task list for the current work. Send the full list every time. Status values: pending | in_progress | completed. Keep exactly one item in_progress while working.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: 'The full todo list',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Stable item id, e.g. "1"' },
              title: { type: 'string', description: 'Short task description' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
            },
            required: ['id', 'title', 'status'],
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    permission: 'L0',
    concurrency: 'serial',
    category: 'orchestration',
    summarize: (input) => {
      const items = Array.isArray(input.items) ? input.items : [];
      const done = items.filter((i) => (i as { status?: string })?.status === 'completed').length;
      return `${done}/${items.length} done`;
    },
    async execute(input, ctx): Promise<ToolResult> {
      if (!Array.isArray(input.items)) return makeError('items must be an array');
      const items: TodoItem[] = [];
      for (const raw of input.items as unknown[]) {
        if (!raw || typeof raw !== 'object') continue;
        const r = raw as Record<string, unknown>;
        const id = r.id !== undefined ? String(r.id) : String(items.length + 1);
        const title = str(r.title).trim();
        if (!title) continue;
        const status = r.status === 'completed' || r.status === 'in_progress' || r.status === 'pending' ? r.status : 'pending';
        items.push({ id, title, status });
      }
      ctx.todo.length = 0;
      ctx.todo.push(...items);
      ctx.emit({ type: 'todo_update', items: items.map((i) => ({ ...i })) });
      if (items.length === 0) return { content: 'Todo list cleared.', meta: { items: [] } };
      const lines = items.map((i, idx) => `${i.status === 'completed' ? '[x]' : i.status === 'in_progress' ? '[~]' : '[ ]'} ${i.id}. ${i.title}`).join('\n');
      const done = items.filter((i) => i.status === 'completed').length;
      return { content: `Todo list updated (${done}/${items.length} completed):\n${lines}`, meta: { items } };
    },
  };
}

/** The 8 canonical coding/orchestration tools in fixed L2 order. */
export function createCodingTools(): ToolDefinition[] {
  return [
    readFileTool(),
    globTool(),
    grepTool(),
    editFileTool(),
    writeFileTool(),
    runShellTool(),
    spawnSubagentTool(),
    todoWriteTool(),
  ];
}
