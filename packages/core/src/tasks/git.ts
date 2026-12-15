/**
 * Small async git helpers used by the task system (no dependencies).
 * All commands run with an argument array (never through a shell).
 */
import { spawn } from 'node:child_process';
import path from 'node:path';

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
  ok: boolean;
}

/** Run `git <args>` and collect output. Never throws for non-zero exit codes. */
export function runGit(
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number } = {},
): Promise<GitResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('git', args, {
        cwd: opts.cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(opts.env ?? {}) },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ code: 127, stdout: '', stderr: `Failed to start git: ${(e as Error).message}`, ok: false });
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          try {
            child.kill();
          } catch {
            // ignore
          }
        }, opts.timeoutMs)
      : null;
    const finish = (code: number | null, extraErr = ''): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8') + extraErr;
      const exit = typeof code === 'number' ? code : 1;
      resolve({ code: exit, stdout, stderr, ok: exit === 0 });
    };
    child.stdout?.on('data', (c: Buffer) => out.push(c));
    child.stderr?.on('data', (c: Buffer) => err.push(c));
    child.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') finish(127, 'git not found (install Git for Windows and make sure `git` is on PATH)');
      else finish(1, `git error: ${e.message}`);
    });
    child.on('close', (code) => finish(code));
    if (opts.input !== undefined) {
      try {
        child.stdin?.end(opts.input);
      } catch {
        // ignore
      }
    } else {
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
    }
  });
}

let gitAvailableCache: boolean | null = null;

/** True when a usable `git` binary is on PATH. */
export async function isGitAvailable(): Promise<boolean> {
  if (gitAvailableCache !== null) return gitAvailableCache;
  const r = await runGit(['--version'], { timeoutMs: 8000 });
  gitAvailableCache = r.ok;
  return gitAvailableCache;
}

/** Reset the cached git availability probe (tests). */
export function resetGitAvailableCache(): void {
  gitAvailableCache = null;
}

export function normDir(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Top level of the git worktree containing `cwd`, or null when not inside a git repo. */
export async function gitTopLevel(cwd: string): Promise<string | null> {
  const r = await runGit(['rev-parse', '--show-toplevel'], { cwd, timeoutMs: 10_000 });
  if (!r.ok) return null;
  const top = r.stdout.trim();
  return top ? path.resolve(top) : null;
}

/** Resolve a git ref to a full commit hash, or null. */
export async function revParse(cwd: string, ref: string): Promise<string | null> {
  const r = await runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd, timeoutMs: 10_000 });
  if (!r.ok) return null;
  const sha = r.stdout.trim();
  return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
}

export async function currentHead(cwd: string): Promise<string | null> {
  return revParse(cwd, 'HEAD');
}

export async function isDirty(cwd: string): Promise<boolean> {
  const r = await runGit(['status', '--porcelain'], { cwd, timeoutMs: 15_000 });
  return r.ok && r.stdout.trim().length > 0;
}

/** Convert a path to the forward-slash form git prefers on Windows. */
export function gitPath(p: string): string {
  return path.resolve(p).replace(/\\/g, '/');
}

/** Small in-process mutex serializing git operations per repository key. */
export class KeyedMutex {
  private chains = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const chained = prev.then(() => gate);
    this.chains.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.chains.get(key) === chained) this.chains.delete(key);
    }
  }
}

/** Serializes git operations on the main workspace (avoid index.lock races between tasks). */
export const repoMutex = new KeyedMutex();

/** Run a git command under the repository mutex. */
export function withRepoLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  return repoMutex.run(normDir(repoRoot), fn);
}
