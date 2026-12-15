/**
 * Task workspace isolation:
 *   - git repositories: a real `git worktree` on branch `neko/t/<taskId>` under ~/.nekocoder/wt/<repoKey>/<taskId>
 *   - non-git directories: a shadow git repository under ~/.nekocoder/shadow/<repoKey>
 *   - copyIgnored / linkDirs (Windows junction) / setup commands
 *   - commit / diff / apply helpers
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { TaskFileStat } from '../types.ts';
import { runGit, isGitAvailable, gitTopLevel, revParse, gitPath, withRepoLock, isDirty, type GitResult } from './git.ts';
import { parsePatch } from './patch.ts';
import { runShellCommand, globToRegExp } from '../tools/coding.ts';

export interface WorkspaceInfo {
  /** directory the task child agent works in */
  worktree: string;
  branch: string;
  baseCommit: string;
  shadow: boolean;
  /** absolute paths inside the worktree that are linked directories (read-only for the child) */
  linkedDirs: string[];
  /** git top level of the main workspace (null for shadow repos) */
  repoRoot: string | null;
}

export type PrepareResult = { ok: true; info: WorkspaceInfo } | { ok: false; error: string };

export function worktreesRoot(configDir: string, repoKey: string): string {
  return path.join(path.resolve(configDir), 'wt', repoKey);
}

export function shadowRepoDir(configDir: string, repoKey: string): string {
  return path.join(path.resolve(configDir), 'shadow', repoKey);
}

export function worktreePathFor(configDir: string, repoKey: string, taskId: string): string {
  return path.join(worktreesRoot(configDir, repoKey), taskId);
}

const NO_SIGN_ARGS = ['-c', 'commit.gpgsign=false'];
const FALLBACK_IDENTITY_ARGS = ['-c', 'user.name=nekocoder', '-c', 'user.email=nekocoder@local', ...NO_SIGN_ARGS];

async function hasGitIdentity(cwd: string): Promise<boolean> {
  const r = await runGit(['config', 'user.email'], { cwd, timeoutMs: 8000 });
  return r.ok && r.stdout.trim().length > 0;
}

/** Args prefix for a shadow repository (`--git-dir`). */
export function shadowArgs(shadowDir: string, workTree?: string): string[] {
  const args = ['--git-dir', gitPath(shadowDir)];
  if (workTree) args.push('--work-tree', gitPath(workTree));
  return args;
}

async function countFiles(root: string, limit: number, skipNames: Set<string>): Promise<number> {
  let count = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (skipNames.has(e.name)) continue;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) stack.push(path.join(dir, e.name));
      else if (e.isFile()) {
        count++;
        if (count > limit) return count;
      }
    }
  }
  return count;
}

function listRelativeFiles(root: string, limit = 2000): string[] {
  const out: string[] = [];
  const stack: string[] = [root];
  while (stack.length && out.length < limit) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      const abs = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) stack.push(abs);
      else if (e.isFile()) out.push(path.relative(root, abs).split(path.sep).join('/'));
    }
  }
  return out;
}

function copyIgnoredFiles(mainCwd: string, worktree: string, patterns: string[]): void {
  if (!patterns.length) return;
  const regexes = patterns.map((p) => ({ re: globToRegExp(p), basenameOnly: !p.includes('/') }));
  const files = listRelativeFiles(mainCwd);
  let copied = 0;
  for (const rel of files) {
    if (copied >= 500) break;
    const base = path.posix.basename(rel);
    const match = regexes.some((g) => g.re.test(rel) || (g.basenameOnly && g.re.test(base)));
    if (!match) continue;
    const src = path.join(mainCwd, rel);
    const dst = path.join(worktree, rel);
    try {
      const st = fs.statSync(src);
      if (!st.isFile() || st.size > 10 * 1024 * 1024) continue;
      if (fs.existsSync(dst)) continue;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      copied++;
    } catch {
      // best-effort
    }
  }
}

function createJunction(linkPath: string, targetPath: string): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      try {
        const child = spawn('cmd', ['/d', '/c', 'mklink', '/J', linkPath, targetPath], { windowsHide: true, stdio: 'ignore' });
        child.on('error', () => resolve());
        child.on('close', () => resolve());
      } catch {
        resolve();
      }
    } else {
      try {
        fs.symlinkSync(targetPath, linkPath, 'dir');
      } catch {
        // ignore
      }
      resolve();
    }
  });
}

async function linkDirectories(mainCwd: string, worktree: string, linkDirs: string[]): Promise<string[]> {
  const linked: string[] = [];
  for (const rel of linkDirs) {
    if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) continue;
    const src = path.join(mainCwd, rel);
    const dst = path.join(worktree, rel);
    try {
      if (!fs.statSync(src).isDirectory()) continue;
      if (fs.existsSync(dst)) continue;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      await createJunction(dst, src);
      if (fs.existsSync(dst)) linked.push(path.resolve(dst));
    } catch {
      // best-effort
    }
  }
  return linked;
}

export interface PrepareWorkspaceOptions {
  configDir: string;
  repoKey: string;
  taskId: string;
  mainCwd: string;
  baseRefMode: 'head' | 'snapshot';
  copyIgnored: string[];
  linkDirs: string[];
  setup: string[];
  shadowMaxFiles: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

/**
 * Create the isolated workspace for an edit task: a git worktree (or shadow-git
 * worktree for non-git directories), then copy ignored files, link directories
 * and run setup commands.
 */
export async function prepareWorkspace(opts: PrepareWorkspaceOptions): Promise<PrepareResult> {
  const mainCwd = path.resolve(opts.mainCwd);
  if (!(await isGitAvailable())) {
    return { ok: false, error: 'Git is required for edit tasks. Install Git and make sure `git` is on PATH (readonly tasks still work).' };
  }
  const branch = `neko/t/${opts.taskId}`;
  const worktree = worktreePathFor(opts.configDir, opts.repoKey, opts.taskId);
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  if (fs.existsSync(worktree)) {
    // Leftover from a crashed run with the same id (should not happen with unique ids).
    try {
      fs.rmSync(worktree, { recursive: true, force: true });
    } catch {
      return { ok: false, error: `Worktree path already exists and could not be removed: ${worktree}` };
    }
  }

  const top = await gitTopLevel(mainCwd);
  let shadow = false;
  let shadowDir = '';
  let baseCommit: string | null = null;
  let repoRoot: string | null = null;
  let lockKey: string;

  if (top) {
    repoRoot = top;
    lockKey = top;
    const head = await revParse(top, 'HEAD');
    if (!head) return { ok: false, error: 'Repository has no commits yet — create an initial commit before delegating edit tasks.' };
    baseCommit = head;
    if (opts.baseRefMode === 'snapshot' && (await isDirty(top))) {
      const snap = await runGit(['stash', 'create'], { cwd: top, timeoutMs: 30_000 });
      const sha = snap.stdout.trim().split('\n')[0]?.trim();
      if (snap.ok && /^[0-9a-f]{7,64}$/i.test(sha)) baseCommit = sha;
    }
  } else {
    shadow = true;
    shadowDir = shadowRepoDir(opts.configDir, opts.repoKey);
    lockKey = path.join(opts.configDir, 'shadow', opts.repoKey);
    const count = await countFiles(mainCwd, opts.shadowMaxFiles, new Set(['.nekocoder']));
    if (count > opts.shadowMaxFiles) {
      return {
        ok: false,
        error: `Workspace has more than ${opts.shadowMaxFiles} files — edit tasks need git (or raise tasks.shadowMaxFiles). Only readonly tasks are allowed.`,
      };
    }
    const fresh = !fs.existsSync(path.join(shadowDir, 'HEAD'));
    if (fresh) {
      fs.mkdirSync(path.dirname(shadowDir), { recursive: true });
      const init = await runGit(['init', '--quiet', '--bare', gitPath(shadowDir)]);
      if (!init.ok) return { ok: false, error: `Failed to initialize shadow repository: ${init.stderr.trim()}` };
      await runGit([...shadowArgs(shadowDir), 'config', 'user.name', 'nekocoder']);
      await runGit([...shadowArgs(shadowDir), 'config', 'user.email', 'nekocoder@local']);
      // Keep blob contents identical to the working files (no CRLF normalization surprises).
      await runGit([...shadowArgs(shadowDir), 'config', 'core.autocrlf', 'false']);
    }
    const add = await runGit([...shadowArgs(shadowDir, mainCwd), 'add', '-A'], { cwd: mainCwd, timeoutMs: 60_000 });
    if (!add.ok) return { ok: false, error: `Shadow git add failed: ${add.stderr.trim()}` };
    const commit = await runGit(
      [...shadowArgs(shadowDir, mainCwd), ...FALLBACK_IDENTITY_ARGS, 'commit', '--quiet', '--allow-empty', '-m', `shadow snapshot ${new Date().toISOString()}`],
      { cwd: mainCwd, timeoutMs: 60_000 },
    );
    if (!commit.ok) return { ok: false, error: `Shadow git commit failed: ${commit.stderr.trim()}` };
    const headR = await runGit([...shadowArgs(shadowDir), 'rev-parse', 'HEAD'], { cwd: mainCwd });
    baseCommit = headR.ok ? headR.stdout.trim() : null;
    if (!baseCommit) return { ok: false, error: 'Could not resolve shadow repository HEAD.' };
  }

  // Create the worktree & branch under the repository mutex.
  const wtResult = await withRepoLock(lockKey, async () => {
    const args = shadow
      ? [...shadowArgs(shadowDir), 'worktree', 'add', '-b', branch, gitPath(worktree), baseCommit!]
      : ['-C', gitPath(repoRoot!), 'worktree', 'add', '-b', branch, gitPath(worktree), baseCommit!];
    const r = await runGit(args, { cwd: shadow ? mainCwd : repoRoot!, timeoutMs: 60_000 });
    if (!r.ok) return r;
    const lockArgs = shadow
      ? [...shadowArgs(shadowDir), 'worktree', 'lock', '--reason', `nekocoder task ${opts.taskId}`, gitPath(worktree)]
      : ['-C', gitPath(repoRoot!), 'worktree', 'lock', '--reason', `nekocoder task ${opts.taskId}`, gitPath(worktree)];
    await runGit(lockArgs, { cwd: shadow ? mainCwd : repoRoot! });
    // Make sure the worktree has a usable identity for the child's commits.
    if (!(await hasGitIdentity(worktree))) {
      await runGit(['config', 'user.name', 'nekocoder'], { cwd: worktree });
      await runGit(['config', 'user.email', 'nekocoder@local'], { cwd: worktree });
    }
    return r;
  });
  if (!wtResult.ok) {
    try {
      fs.rmSync(worktree, { recursive: true, force: true });
    } catch {
      // ignore
    }
    return { ok: false, error: `git worktree add failed: ${wtResult.stderr.trim() || wtResult.stdout.trim()}` };
  }

  let linkedDirs: string[] = [];
  try {
    copyIgnoredFiles(mainCwd, worktree, opts.copyIgnored);
    linkedDirs = await linkDirectories(mainCwd, worktree, opts.linkDirs);
  } catch {
    // best-effort
  }

  for (const cmd of opts.setup) {
    if (!cmd.trim()) continue;
    const res = await runShellCommand(cmd, { cwd: worktree, timeoutMs: 600_000, env: opts.env, ...(opts.signal ? { signal: opts.signal } : {}) });
    if (res.exitCode !== 0 || res.timedOut) {
      const tail = [res.stderr, res.stdout].filter(Boolean).join('\n').trim().split('\n').slice(-12).join('\n');
      return {
        ok: false,
        error: `Setup command failed in the task worktree: \`${cmd}\` (exit ${res.exitCode}${res.timedOut ? ', timed out' : ''})${tail ? `\n${tail}` : ''}`,
      };
    }
  }

  return { ok: true, info: { worktree, branch, baseCommit, shadow, linkedDirs, repoRoot } };
}

/** Stage everything in the worktree and commit (no-op commit returns current HEAD). */
export async function commitWorktree(worktree: string, message: string): Promise<{ ok: boolean; commit: string; changed: boolean; error?: string }> {
  const add = await runGit(['add', '-A'], { cwd: worktree, timeoutMs: 30_000 });
  if (!add.ok) return { ok: false, commit: '', changed: false, error: add.stderr.trim() || 'git add failed' };
  const diff = await runGit(['diff', '--cached', '--quiet'], { cwd: worktree });
  const headR = await runGit(['rev-parse', 'HEAD'], { cwd: worktree });
  const head = headR.ok ? headR.stdout.trim() : '';
  if (diff.code === 0) return { ok: true, commit: head, changed: false };
  const identity = (await hasGitIdentity(worktree)) ? NO_SIGN_ARGS : FALLBACK_IDENTITY_ARGS;
  const commit = await runGit([...identity, 'commit', '--quiet', '-m', message], { cwd: worktree, timeoutMs: 30_000 });
  if (!commit.ok) return { ok: false, commit: head, changed: false, error: commit.stderr.trim() || commit.stdout.trim() || 'git commit failed' };
  const newHead = await runGit(['rev-parse', 'HEAD'], { cwd: worktree });
  return { ok: true, commit: newHead.ok ? newHead.stdout.trim() : head, changed: true };
}

/** Unified diff between two commits (or a commit and the worktree when `to` is omitted). */
export async function diffCommits(worktree: string, from: string, to?: string): Promise<string> {
  const args = ['diff', '--no-color', '--no-ext-diff', from, ...(to ? [to] : [])];
  const r = await runGit(args, { cwd: worktree, timeoutMs: 30_000 });
  return r.ok ? r.stdout : '';
}

/** Merge the mainline commit into the task worktree so the child can resolve conflicts. */
export async function mergeMainIntoWorktree(worktree: string, mainCommit: string): Promise<{ ok: boolean; conflicts: string[]; output: string }> {
  const identity = (await hasGitIdentity(worktree)) ? NO_SIGN_ARGS : FALLBACK_IDENTITY_ARGS;
  const r = await runGit([...identity, 'merge', '--no-edit', mainCommit], { cwd: worktree, timeoutMs: 60_000 });
  const conflictR = await runGit(['diff', '--name-only', '--diff-filter=U'], { cwd: worktree });
  const conflicts = conflictR.ok
    ? conflictR.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const mergedHead = await runGit(['rev-parse', 'HEAD'], { cwd: worktree });
  const ok = r.ok || (conflicts.length === 0 && mergedHead.ok);
  return { ok, conflicts, output: `${r.stdout}\n${r.stderr}`.trim() };
}

export interface RemoveWorktreeOptions {
  mainCwd: string;
  repoRoot: string | null;
  shadowDir?: string | null;
  branch: string;
  worktree: string;
  keepBranch?: boolean;
}

/** Remove a task worktree and (unless keepBranch) its branch. Best effort. */
export async function removeTaskWorktree(opts: RemoveWorktreeOptions): Promise<void> {
  const { worktree, branch } = opts;
  const runInRepo = async (args: string[]): Promise<GitResult> => {
    if (opts.shadowDir) return runGit([...shadowArgs(opts.shadowDir), ...args], { cwd: opts.mainCwd, timeoutMs: 30_000 });
    if (opts.repoRoot) return runGit(['-C', gitPath(opts.repoRoot), ...args], { cwd: opts.repoRoot, timeoutMs: 30_000 });
    return runGit(args, { cwd: opts.mainCwd, timeoutMs: 30_000 });
  };
  if (!fs.existsSync(worktree)) {
    await runInRepo(['worktree', 'prune']);
    return;
  }
  await runInRepo(['worktree', 'unlock', gitPath(worktree)]);
  const removed = await runInRepo(['worktree', 'remove', '--force', gitPath(worktree)]);
  if (!removed.ok && fs.existsSync(worktree)) {
    try {
      fs.rmSync(worktree, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  await runInRepo(['worktree', 'prune']);
  if (!opts.keepBranch && branch) {
    // A branch checked out in a deleted worktree can still be deleted with -D.
    await runInRepo(['branch', '-D', branch]);
  }
}

export async function pruneMainWorktrees(repoRoot: string | null, mainCwd: string): Promise<void> {
  if (repoRoot) await runGit(['-C', gitPath(repoRoot), 'worktree', 'prune'], { cwd: repoRoot, timeoutMs: 15_000 });
  else if (await gitTopLevel(mainCwd)) await runGit(['worktree', 'prune'], { cwd: mainCwd, timeoutMs: 15_000 });
}

export interface ApplyResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

function applyArgs(shadow: boolean, patchFile: string, mode: 'check' | 'apply'): string[] {
  if (shadow) {
    // Shadow workspaces are not git repos: plain context-based apply, raw line endings.
    return ['-c', 'core.autocrlf=false', 'apply', ...(mode === 'check' ? ['--check'] : []), gitPath(patchFile)];
  }
  return ['apply', '--3way', mode === 'check' ? '--check' : '--index', gitPath(patchFile)];
}

/** Dry-run / apply a patch file in the main workspace. Repo-level ops are serialized by a mutex. */
export async function applyPatchToMain(
  mainCwd: string,
  patchFile: string,
  opts: { checkOnly: boolean; shadow: boolean; repoRoot: string | null },
): Promise<ApplyResult> {
  const run = async (): Promise<ApplyResult> => {
    const r = await runGit(applyArgs(opts.shadow, patchFile, opts.checkOnly ? 'check' : 'apply'), { cwd: mainCwd, timeoutMs: 60_000 });
    // `git apply --3way --check` exits 0 even when the 3-way fallback would leave conflicts
    // ("Applied patch to '...' with conflicts."). Treat that as a dry-run failure so the
    // main workspace is never touched on conflict.
    const combined = `${r.stdout}\n${r.stderr}`;
    const conflicts = /Applied patch to '.+?' with conflicts|with conflicts/i.test(combined);
    return { ok: r.ok && !conflicts, code: conflicts ? 1 : r.code, stdout: r.stdout, stderr: r.stderr };
  };
  if (opts.shadow) return run();
  return withRepoLock(opts.repoRoot ?? mainCwd, run);
}

/** Merge a completed task branch into the main workspace with a real git merge / squash. */
export async function mergeBranch(
  mainCwd: string,
  branch: string,
  strategy: 'merge' | 'squash',
  repoRoot: string | null,
): Promise<ApplyResult> {
  const identity = (await hasGitIdentity(mainCwd)) ? NO_SIGN_ARGS : FALLBACK_IDENTITY_ARGS;
  const run = async (): Promise<ApplyResult> => {
    const args = strategy === 'merge' ? [...identity, 'merge', '--no-ff', '--no-edit', branch] : [...identity, 'merge', '--squash', branch];
    const r = await runGit(args, { cwd: mainCwd, timeoutMs: 60_000 });
    return { ok: r.ok, code: r.code, stdout: r.stdout, stderr: r.stderr };
  };
  return withRepoLock(repoRoot ?? mainCwd, run);
}

/** Commit staged changes in the main workspace (apply-commit strategy). */
export async function commitMain(mainCwd: string, message: string): Promise<{ ok: boolean; error?: string }> {
  const identity = (await hasGitIdentity(mainCwd)) ? NO_SIGN_ARGS : FALLBACK_IDENTITY_ARGS;
  const r = await runGit([...identity, 'commit', '--quiet', '-m', message], { cwd: mainCwd, timeoutMs: 30_000 });
  return r.ok ? { ok: true } : { ok: false, error: r.stderr.trim() || r.stdout.trim() };
}

/** Files changed in the main workspace index (staged), relative to HEAD. */
export async function stagedFiles(mainCwd: string): Promise<string[]> {
  const r = await runGit(['diff', '--cached', '--name-only'], { cwd: mainCwd, timeoutMs: 15_000 });
  return r.ok
    ? r.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
}

/** Remove stale/orphan worktree directories for tasks that no longer exist. */
export function cleanOrphanWorktrees(configDir: string, repoKey: string, knownTaskIds: Set<string>): void {
  const root = worktreesRoot(configDir, repoKey);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (knownTaskIds.has(e.name)) continue;
    try {
      fs.rmSync(path.join(root, e.name), { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export { parsePatch, type TaskFileStat };
