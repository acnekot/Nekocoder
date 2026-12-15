/**
 * Client for win-gui-driver.exe: spawns the sidecar and speaks
 * JSON-RPC 2.0 over stdio (NDJSON). Handles request/response correlation,
 * timeouts, driver notifications (event.user_interrupt / event.hotkey_kill).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { GuiDriverLike, NekoConfig } from '../types.ts';

export type DriverNotificationHandler = (method: string, params: Record<string, unknown>) => void;

export interface GuiDriverClientOptions {
  driverPath: string;
  /** Human-interrupt mouse move threshold in physical pixels (passed as --human-move-px). */
  humanMoveThresholdPx?: number;
  requestTimeoutMs?: number;
  /** called for every driver notification (event.user_interrupt, event.hotkey_kill, ...) */
  notify?: DriverNotificationHandler;
  onExit?: (code: number | null) => void;
  /** test hook: launch this command instead of driverPath (e.g. a node fake driver script) */
  spawnOverride?: { command: string; args: string[] };
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

export function expandHome(p: string): string {
  const s = p.trim();
  if (!s) return s;
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
  return s;
}

/** Candidate locations for win-gui-driver.exe, in priority order. */
export function driverCandidates(config: NekoConfig, cwd?: string): string[] {
  const out: string[] = [];
  if (config.gui.driverPath) out.push(path.resolve(cwd ?? process.cwd(), expandHome(config.gui.driverPath)));
  out.push(path.join(config.configDir, 'bin', 'win-gui-driver.exe'));
  out.push(path.join(os.homedir(), '.nekocoder', 'bin', 'win-gui-driver.exe'));
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(here, '..', '..', '..', '..');
    for (const cfg of ['Release', 'Debug']) {
      for (const rid of ['net10.0-windows', path.join('net10.0-windows', 'win-x64'), path.join('net10.0-windows', 'win-x64', 'publish')]) {
        out.push(path.join(repoRoot, 'drivers', 'win-gui-driver', 'bin', cfg, rid, 'win-gui-driver.exe'));
      }
    }
  } catch {
    // ignore
  }
  return [...new Set(out)];
}

export function resolveDriverPath(config: NekoConfig, cwd?: string): string | null {
  for (const c of driverCandidates(config, cwd)) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      // ignore
    }
  }
  return null;
}

export class GuiDriverClient implements GuiDriverLike {
  readonly driverPath: string;
  private humanMoveThresholdPx?: number;
  private requestTimeoutMs: number;
  private notify?: DriverNotificationHandler;
  private onExit?: (code: number | null) => void;
  private spawnOverride?: { command: string; args: string[] };
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private handlers = new Set<DriverNotificationHandler>();
  private starting: Promise<void> | null = null;
  private stderrTail = '';
  private pausedFlag = false;

  constructor(opts: GuiDriverClientOptions) {
    this.driverPath = opts.driverPath;
    this.humanMoveThresholdPx = opts.humanMoveThresholdPx;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
    this.notify = opts.notify;
    this.onExit = opts.onExit;
    this.spawnOverride = opts.spawnOverride;
  }

  get paused(): boolean {
    return this.pausedFlag;
  }

  isRunning(): boolean {
    return Boolean(this.proc) && this.proc!.exitCode === null && !this.proc!.killed;
  }

  onNotification(handler: DriverNotificationHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  private clearPaused(): void {
    this.pausedFlag = false;
  }

  async ensureStarted(): Promise<void> {
    if (this.isRunning()) return;
    if (this.starting) return this.starting;
    this.starting = this.startInternal().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async startInternal(): Promise<void> {
    let proc: ChildProcessWithoutNullStreams;
    if (this.spawnOverride) {
      try {
        proc = spawn(this.spawnOverride.command, this.spawnOverride.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      } catch (e) {
        throw new Error(`Failed to start win-gui-driver: ${(e as Error).message}`);
      }
    } else {
      if (process.platform !== 'win32') {
        throw new Error('Computer Use (win-gui-driver) is only available on Windows.');
      }
      if (!fs.existsSync(this.driverPath)) {
        throw new Error(
          `win-gui-driver.exe not found at "${this.driverPath}". Build it with "npm run build:driver" (or install to ~/.nekocoder/bin/win-gui-driver.exe).`,
        );
      }
      const args: string[] = [];
      const px = this.humanMoveThresholdPx;
      if (typeof px === 'number' && Number.isFinite(px) && px > 0) args.push('--human-move-px', String(Math.round(px)));
      try {
        proc = spawn(this.driverPath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      } catch (e) {
        throw new Error(`Failed to start win-gui-driver: ${(e as Error).message}`);
      }
    }
    this.proc = proc;
    this.stderrTail = '';
    this.pausedFlag = false;

    proc.stderr.on('data', (d: Buffer) => {
      this.stderrTail = (this.stderrTail + d.toString('utf8')).slice(-4000);
    });
    proc.stdin.on('error', () => {
      // Broken pipe: handled by the exit handler.
    });

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => this.handleLine(line));

    proc.on('error', (err) => {
      this.stderrTail = `${this.stderrTail}\n${err.message}`.slice(-4000);
    });
    proc.on('exit', (code) => {
      if (this.proc === proc) {
        this.proc = null;
        this.pausedFlag = false;
      }
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`win-gui-driver exited (code ${code}) while waiting for "${p.method}"`));
        this.pending.delete(id);
      }
      try {
        this.onExit?.(code);
      } catch {
        // ignore
      }
    });

    try {
      await this.request('ping', {}, 10_000);
    } catch (e) {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      if (this.proc === proc) this.proc = null;
      const tail = this.stderrTail.trim().slice(-500);
      throw new Error(`win-gui-driver failed to start: ${(e as Error).message}${tail ? ` — ${tail}` : ''}`);
    }
  }

  private handleLine(line: string): void {
    const text = line.trim();
    if (!text) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.id !== null && this.pending.has(Number(msg.id))) {
      const p = this.pending.get(Number(msg.id))!;
      this.pending.delete(Number(msg.id));
      clearTimeout(p.timer);
      const err = msg.error as { message?: string; code?: number } | undefined;
      if (err) p.reject(new Error(`${p.method}: ${err.message ?? JSON.stringify(err)}`));
      else p.resolve(msg.result);
      return;
    }
    if (typeof msg.method === 'string') {
      const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
      if (msg.method === 'event.user_interrupt' || msg.method === 'event.hotkey_kill') this.pausedFlag = true;
      else if (msg.method === 'event.resumed') this.pausedFlag = false;
      try {
        this.notify?.(msg.method, params);
      } catch {
        // ignore handler errors
      }
      for (const h of this.handlers) {
        try {
          h(msg.method, params);
        } catch {
          // ignore
        }
      }
    }
  }

  request<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    const proc = this.proc;
    if (!proc || !proc.stdin || !proc.stdin.writable) {
      return Promise.reject(new Error('win-gui-driver is not running.'));
    }
    const id = this.nextId++;
    const timeout = timeoutMs ?? this.requestTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`win-gui-driver request "${method}" timed out after ${timeout}ms`));
      }, timeout);
      timer.unref?.();
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer, method });
      try {
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`Failed to send "${method}" to win-gui-driver: ${(e as Error).message}`));
      }
    });
  }

  async resume(): Promise<void> {
    this.clearPaused();
    if (this.isRunning()) {
      try {
        await this.request('resume', {}, 5000);
      } catch {
        // local state is cleared even if the driver is unresponsive
      }
    }
  }

  async stop(): Promise<void> {
    const proc = this.proc;
    if (!proc) return;
    try {
      await this.request('shutdown', {}, 2000);
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      if (proc.exitCode !== null) return resolve();
      const t = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // ignore
        }
        resolve();
      }, 1500);
      proc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    if (this.proc === proc) this.proc = null;
    this.clearPaused();
  }
}
