/**
 * Permission gate: risk classification (L0–L3), shell command whitelist,
 * dangerous command detection and sensitive path protection.
 */
import os from 'node:os';
import path from 'node:path';
import type {
  Mode,
  PermissionClassification,
  PermissionLevel,
  PermissionRequest,
  PermissionResponse,
  ToolDefinition,
} from '../types.ts';

/** Commands that are considered read-only / safe enough to run without asking. */
export const DEFAULT_SHELL_WHITELIST: string[] = [
  'git status*',
  'git diff*',
  'git log*',
  'git show*',
  'git branch',
  'git branch --show-current',
  'git branch -a',
  'git rev-parse*',
  'ls*',
  'dir*',
  'pwd',
  'cat *',
  'type *',
  'echo *',
  'node --version',
  'npm --version',
  'npm test*',
  'npm run test*',
  'npm run lint*',
  'npm run build*',
  'npm run typecheck*',
  'npx tsc --noEmit*',
  'python --version',
  'python3 --version',
  'dotnet --version',
];

export interface DangerRule {
  pattern: RegExp;
  label: string;
}

/** Commands that always require explicit confirmation (classified as L3). */
export const DANGEROUS_COMMAND_PATTERNS: DangerRule[] = [
  { pattern: /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\b/i, label: 'recursive force delete' },
  { pattern: /\bRemove-Item\b[^\n]*-Recurse[^\n]*-Force/i, label: 'recursive force delete' },
  { pattern: /\bRemove-Item\b[^\n]*-Force[^\n]*-Recurse/i, label: 'recursive force delete' },
  { pattern: /\b(rd|rmdir)\s+\/s\b/i, label: 'recursive directory delete' },
  { pattern: /\bdel\s+[^\n]*\/[sq]/i, label: 'recursive force delete' },
  { pattern: /\bformat\s+[a-z]:/i, label: 'disk format' },
  { pattern: /\bdiskpart\b/i, label: 'disk partitioning' },
  { pattern: /\b(clear-disk|format-volume|remove-partition|initialize-disk)\b/i, label: 'disk / volume modification' },
  { pattern: /\b(shutdown|restart-computer|stop-computer)\b/i, label: 'system power control' },
  { pattern: /\breg\s+(delete|add|import)\b/i, label: 'registry modification' },
  { pattern: /\bregedit\b/i, label: 'registry editor' },
  { pattern: /\bbcdedit\b/i, label: 'boot configuration modification' },
  { pattern: /\bvssadmin\b/i, label: 'shadow copy management' },
  { pattern: /\bcipher\s+\/w/i, label: 'disk wipe' },
  { pattern: /\btakeown\b/i, label: 'ownership change' },
  { pattern: /\bicacls\b[^\n]*\/(grant|setowner|reset)/i, label: 'ACL modification' },
  { pattern: /\bSet-ExecutionPolicy\b/i, label: 'PowerShell execution policy change' },
  { pattern: /\bSet-MpPreference\b|\bDisable-.*Defender\b|\bAdd-MpPreference\b[^\n]*Exclusion/i, label: 'security software modification' },
  { pattern: /\b(iex|Invoke-Expression)\b/i, label: 'dynamic code execution (iex)' },
  { pattern: /\|\s*(sh|bash|zsh|pwsh|powershell|cmd|iex)\b/i, label: 'piping into a shell' },
  { pattern: /\bgit\s+push\b[^\n]*(--force\b|--force-with-lease\b|-f\b|--mirror\b)/i, label: 'force push' },
  { pattern: /\bgit\s+reset\s+--hard\b/i, label: 'hard reset (discards work)' },
  { pattern: /\bgit\s+clean\s+-[a-z]*f/i, label: 'force clean (deletes untracked files)' },
  { pattern: /\b(mkfs|fdisk|dd\s+if=|wipefs)\b/i, label: 'filesystem / raw disk operation' },
  { pattern: /\bnet\s+user\b[^\n]*\/add\b/i, label: 'user account creation' },
  { pattern: /\bnet\s+localgroup\s+administrators\b/i, label: 'administrator group modification' },
  { pattern: /\b(chmod|chown)\s+-R\b/i, label: 'recursive permission change' },
  { pattern: /\bSet-ItemProperty\b[^\n]*HKLM:/i, label: 'machine-wide registry modification' },
  { pattern: /\b(New-ItemProperty|Set-ItemProperty)\b[^\n]*(Run|RunOnce)\b/i, label: 'autostart registry modification' },
  { pattern: /\b(sc|Set-Service)\b[^\n]*(delete|config|disabled?)\b/i, label: 'service modification' },
];

/** Make a glob-ish command pattern (only `*` is special) into a RegExp. */
function patternToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .trim()
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\s+/g, '\\s+');
  return new RegExp(`^${escaped}$`, 'i');
}

function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, ' ');
}

/** Split a shell command line on chaining operators outside of quotes. */
export function splitCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      segments.push(cur);
      cur = '';
      i++;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '\r') {
      segments.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  segments.push(cur);
  return segments.map((s) => s.trim()).filter(Boolean);
}

/**
 * True when a command segment contains shell syntax that can run additional
 * commands, expand variables or redirect I/O. Such segments must never be
 * auto-approved by the read-only whitelist even if the visible text matches a
 * pattern such as `echo *`.
 */
export function hasUnsafeShellSyntax(segment: string): boolean {
  if (segment.includes('`')) return true; // command substitution (bash) / escape (PowerShell)
  if (/[\r\n]/.test(segment)) return true;
  let quote: string | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      // Inside double quotes: $ expansion still executes in bash/PowerShell; %VAR% expands in cmd.
      if (ch === '"') quote = null;
      else if (ch === '$') return true;
      else if (ch === '%' && /%[A-Za-z_][A-Za-z0-9_]*%/.test(segment.slice(i))) return true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '<' || ch === '>' || ch === '(' || ch === ')' || ch === '$') return true;
    if (ch === '%' && /%[A-Za-z_][A-Za-z0-9_]*%/.test(segment.slice(i))) return true;
  }
  return false;
}

/** Glob-style command pattern match (`*` matches any run of characters). */
export function matchCommandPattern(command: string, pattern: string): boolean {
  const cmd = normalizeCommand(command);
  const pat = pattern.trim();
  if (!pat) return false;
  return patternToRegExp(pat).test(cmd);
}

/**
 * A command is whitelisted only when EVERY chained segment is whitelisted,
 * contains no shell control syntax (redirection, command substitution, ...)
 * and no segment is dangerous.
 */
export function isWhitelistedCommand(command: string, whitelist: string[]): boolean {
  if (detectDangerousCommand(command)) return false;
  const segments = splitCommandSegments(command);
  if (segments.length === 0) return false;
  const regs = whitelist.map((p) => patternToRegExp(p));
  return segments.every((seg) => !hasUnsafeShellSyntax(seg) && regs.some((re) => re.test(normalizeCommand(seg))));
}

export function detectDangerousCommand(command: string): string | null {
  for (const rule of DANGEROUS_COMMAND_PATTERNS) {
    if (rule.pattern.test(command)) return rule.label;
  }
  return null;
}

export function classifyShellCommand(command: string, whitelist: string[]): PermissionClassification {
  const danger = detectDangerousCommand(command);
  if (danger) {
    return {
      level: 'L3',
      autoAllow: false,
      warning: `Dangerous command detected (${danger}). Review carefully before allowing.`,
    };
  }
  if (isWhitelistedCommand(command, whitelist)) {
    return { level: 'L2', autoAllow: true };
  }
  return { level: 'L2', autoAllow: false };
}

const SENSITIVE_PATH_RULES: { pattern: RegExp; label: string }[] = [
  { pattern: /[\\/]\.ssh([\\/]|$)/, label: 'SSH keys directory (~/.ssh)' },
  { pattern: /[\\/]\.aws([\\/]|$)/, label: 'AWS credentials directory (~/.aws)' },
  { pattern: /[\\/]\.gnupg([\\/]|$)/, label: 'GPG directory (~/.gnupg)' },
  { pattern: /[\\/]\.nekocoder[\\/]config\.json$/i, label: 'nekocoder config (holds API keys)' },
  { pattern: /[\\/]\.docker[\\/]config\.json$/i, label: 'Docker credentials' },
  { pattern: /[\\/]\.npmrc$/i, label: 'npm config (may hold tokens)' },
  { pattern: /[\\/]\.git-credentials$/, label: 'git credentials' },
  { pattern: /[\\/]\.pgpass$/, label: 'database password file' },
  { pattern: /[\\/]\.env(\.[^\\/]+)?$/i, label: 'dotenv file (may hold secrets)' },
  { pattern: /^[a-z]:[\\/]windows[\\/]system32([\\/]|$)/i, label: 'Windows system directory' },
  { pattern: /^[a-z]:[\\/]windows[\\/]syswow64([\\/]|$)/i, label: 'Windows system directory' },
  { pattern: /^[a-z]:[\\/]program files([\\/]|$)/i, label: 'Program Files' },
  { pattern: /[\\/]start menu[\\/]programs[\\/]/i, label: 'Windows Start Menu' },
  { pattern: /^[\\/]etc[\\/](shadow|sudoers|passwd)$/i, label: 'system account file' },
  { pattern: /[\\/]\.claude[\\/]settings(\.local)?\.json$/i, label: 'agent settings' },
];

/** Returns a human readable reason when the path is sensitive, else null. */
export function isSensitivePath(targetPath: string): string | null {
  const abs = path.resolve(targetPath);
  for (const rule of SENSITIVE_PATH_RULES) {
    // Test both the resolved absolute path and the raw spelling (handles `~/.ssh/...`,
    // `src/.env`, `/etc/shadow`, ... on every platform).
    if (rule.pattern.test(abs) || rule.pattern.test(targetPath)) return rule.label;
  }
  return null;
}

/**
 * Scan a shell command line for path-like tokens that point at sensitive files
 * (e.g. `cat .env`, `type ~/.ssh/id_rsa`). Returns the sensitivity label of the
 * first match, else null. Used so `cat *`-style whitelisted reads still ask.
 */
export function findSensitivePathInCommand(command: string, cwd: string): string | null {
  const tokens = command.match(/"[^"]*"|'[^']*'|[^\s;|&<>()`]+/g) ?? [];
  for (const rawTok of tokens) {
    const tok = rawTok.replace(/^["']|["']$/g, '').trim();
    if (!tok || tok.startsWith('-')) continue;
    // Strip cmd/bash variable prefixes or common punctuation from globs/redirects.
    const cleaned = tok.replace(/[*?]+$/g, '');
    if (!cleaned) continue;
    for (const candidate of new Set([tok, cleaned])) {
      let expanded = candidate;
      if (expanded === '~') expanded = os.homedir();
      else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) expanded = path.join(os.homedir(), expanded.slice(2));
      const resolved = path.resolve(cwd, expanded);
      const label = isSensitivePath(resolved) ?? isSensitivePath(expanded);
      if (label) return label;
    }
  }
  return null;
}

/** True when `targetPath` is outside the workspace directory `cwd`. */
export function isOutsideWorkspace(targetPath: string, cwd: string): boolean {
  const root = path.resolve(cwd);
  const target = path.resolve(targetPath);
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const r = norm(root);
  const t = norm(target);
  if (t === r) return false;
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return !t.startsWith(prefix);
}

/** Build a session whitelist pattern from an approved command (e.g. `npm install*`). */
export function commandToSessionPattern(command: string): string {
  const tokens = normalizeCommand(command).split(' ');
  const first = tokens[0] ?? command.trim();
  const second = tokens[1];
  let pattern: string;
  if (second && !second.startsWith('-') && !second.includes('=') && tokens.length >= 2) {
    pattern = `${first} ${second}`;
  } else {
    pattern = first;
  }
  // Make sure dangerous shell operators aren't captured by the session pattern.
  if (/[;&|<>`]/.test(pattern)) return pattern.replace(/[;&|<>`]/g, '').trim() + '*';
  return `${pattern}*`;
}

export interface AuthorizeRequest {
  tool: ToolDefinition;
  input: Record<string, unknown>;
  cwd: string;
  summary: string;
  diff?: string;
  warning?: string;
}

export interface AuthorizeResult {
  allowed: boolean;
  auto: boolean;
  level: PermissionLevel;
  reason?: string;
  feedback?: string;
}

export interface PermissionGateOptions {
  mode: Mode;
  autoApproveEdits: boolean;
  shellWhitelist: string[];
  /** hard-confine edit_file/write_file to this directory (delegated task worktree) */
  confineToCwd?: string;
  /** main workspace path that task children must not touch through shell commands */
  mainWorkspace?: string;
  /** directories inside the confined workspace that are read-only (linked dirs such as node_modules) */
  readonlyPaths?: string[];
}

/** True when a shell command mentions git arguments that redirect the repository/worktree. */
export function hasGitRedirectArgs(command: string): boolean {
  if (/\bGIT_DIR\s*=|\bGIT_WORK_TREE\s*=|\bGIT_INDEX_FILE\s*=/i.test(command)) return true;
  return /\bgit\b[^;&|\r\n]*\s(?:-C|--git-dir|--work-tree)(?:\s|=)/i.test(command);
}

/** True when a command line contains the given directory path (in either slash style). */
export function commandReferencesDir(command: string, dir: string): boolean {
  const norm = (s: string) => s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const cmd = norm(command);
  const target = norm(dir);
  if (!target) return false;
  return cmd.includes(target);
}

export class PermissionGate {
  mode: Mode;
  autoApproveEdits: boolean;
  shellWhitelist: string[];
  confineToCwd: string | null = null;
  mainWorkspace: string | null = null;
  readonlyPaths: string[] = [];
  private sessionCommands: string[] = [];

  constructor(opts: PermissionGateOptions) {
    this.mode = opts.mode;
    this.autoApproveEdits = opts.autoApproveEdits;
    this.shellWhitelist = [...opts.shellWhitelist];
    this.confineToCwd = opts.confineToCwd ? path.resolve(opts.confineToCwd) : null;
    this.mainWorkspace = opts.mainWorkspace ? path.resolve(opts.mainWorkspace) : null;
    this.readonlyPaths = (opts.readonlyPaths ?? []).map((p) => path.resolve(p));
  }

  setMode(mode: Mode): void {
    this.mode = mode;
  }

  setAutoApproveEdits(v: boolean): void {
    this.autoApproveEdits = v;
  }

  addSessionCommand(pattern: string): void {
    if (pattern && !this.sessionCommands.includes(pattern)) this.sessionCommands.push(pattern);
  }

  classify(tool: ToolDefinition, input: Record<string, unknown>, ctx: { cwd: string }): PermissionClassification {
    // Special-case: listing windows is read-only.
    if (tool.name === 'computer_window' && String(input?.action ?? '') === 'list') {
      return { level: 'L0', autoAllow: true };
    }

    // Task orchestration tools are coordination-only; plan mode may only create readonly research tasks.
    if (tool.name === 'task_create') {
      const mode = String(input?.mode ?? 'edit');
      if (this.mode === 'plan' && mode !== 'readonly') {
        return {
          level: 'L0',
          autoAllow: false,
          blocked: true,
          reason: 'Plan mode only allows creating readonly research tasks.',
        };
      }
      return { level: 'L0', autoAllow: true };
    }
    if (tool.name === 'task_status' || tool.name === 'task_wait' || tool.name === 'task_message' || tool.name === 'task_cancel' || tool.name === 'task_diff' || tool.name === 'task_comment' || tool.name === 'swarm_plan' || tool.name === 'board_post' || tool.name === 'board_read' || tool.name === 'send_message') {
      return { level: 'L0', autoAllow: true };
    }

    if (tool.name === 'run_shell') {
      const command = String(input?.command ?? '');
      const confine = this.confineToCwd;
      // Hard confinement for task children: shell cwd must stay inside the worktree.
      if (confine) {
        const rawCwd = typeof input?.cwd === 'string' && input.cwd.trim() ? input.cwd : '.';
        const target = path.resolve(ctx.cwd, rawCwd);
        if (isOutsideWorkspace(target, confine)) {
          return {
            level: 'L2',
            autoAllow: false,
            blocked: true,
            warning: 'Shell working directory is outside your task worktree.',
            reason: `run_shell cwd "${rawCwd}" is outside your task worktree (${confine}). Run commands inside your worktree using relative paths.`,
          };
        }
      }
      const danger = detectDangerousCommand(command);
      const whitelistedRaw = isWhitelistedCommand(command, [...this.shellWhitelist, ...this.sessionCommands]);
      const safeContext = confine
        ? !hasGitRedirectArgs(command) && !(this.mainWorkspace && commandReferencesDir(command, this.mainWorkspace))
        : !hasGitRedirectArgs(command);
      const whitelisted = whitelistedRaw && safeContext;
      if (danger) {
        if (this.mode === 'plan') {
          return {
            level: 'L3',
            autoAllow: false,
            blocked: true,
            warning: `Dangerous command detected (${danger}).`,
            reason: 'Plan mode is read-only: dangerous shell commands are blocked.',
          };
        }
        return {
          level: 'L3',
          autoAllow: false,
          warning: `Dangerous command detected (${danger}). Review carefully before allowing.`,
        };
      }
      const warnings: string[] = [];
      if (confine && this.mainWorkspace && commandReferencesDir(command, this.mainWorkspace)) {
        warnings.push('Command references the main workspace path; task children should operate in their own worktree.');
      }
      if (confine && hasGitRedirectArgs(command)) {
        warnings.push('Command redirects the git repository/worktree (git -C / --git-dir / --work-tree); not auto-approved.');
      }
      const sensitive = findSensitivePathInCommand(command, ctx.cwd);
      if (sensitive) {
        if (this.mode === 'plan') {
          return {
            level: 'L2',
            autoAllow: false,
            blocked: true,
            warning: `Sensitive path referenced: ${sensitive}.`,
            reason: 'Plan mode is read-only: commands touching sensitive paths require approval.',
          };
        }
        return { level: 'L2', autoAllow: false, warning: `Sensitive path referenced: ${sensitive}.` };
      }
      if (whitelisted) {
        return warnings.length ? { level: 'L2', autoAllow: false, warning: warnings.join(' ') } : { level: 'L2', autoAllow: true };
      }
      if (this.mode === 'plan') {
        return {
          level: 'L2',
          autoAllow: false,
          blocked: true,
          warning: warnings.length ? warnings.join(' ') : undefined,
          reason: 'Plan mode is read-only: only whitelisted shell commands may run. Present your plan first.',
        };
      }
      return { level: 'L2', autoAllow: false, ...(warnings.length ? { warning: warnings.join(' ') } : {}) };
    }

    if (tool.permission === 'L0' && !tool.mutating) {
      // Even read-only tools must ask before touching sensitive paths (.env, ~/.ssh, ...).
      if (tool.name === 'read_file' || tool.name === 'glob' || tool.name === 'grep') {
        const rawPath = String(input?.path ?? '');
        if (rawPath) {
          const target = path.resolve(ctx.cwd, rawPath);
          const sens = isSensitivePath(target) ?? isSensitivePath(rawPath);
          if (sens) {
            if (this.mode === 'plan') {
              return {
                level: 'L1',
                autoAllow: false,
                blocked: true,
                warning: `Sensitive path: ${sens}.`,
                reason: 'Plan mode is read-only: reading sensitive paths requires approval.',
              };
            }
            return { level: 'L1', autoAllow: false, warning: `Sensitive path: ${sens}.` };
          }
        }
      }
      return { level: 'L0', autoAllow: true };
    }

    // L1+ or mutating tools.
    if (this.mode === 'plan') {
      return {
        level: tool.permission,
        autoAllow: false,
        blocked: true,
        reason: 'Plan mode is read-only: this action is blocked. Present your plan to the user instead.',
      };
    }

    if (tool.permission === 'L1') {
      let warning: string | undefined;
      if (tool.name === 'edit_file' || tool.name === 'write_file') {
        const rawPath = String(input?.path ?? '');
        const target = path.resolve(ctx.cwd, rawPath);
        const warnings: string[] = [];
        if (this.confineToCwd) {
          // Task child agents are HARD-confined to their worktree.
          if (isOutsideWorkspace(target, this.confineToCwd)) {
            return {
              level: 'L1',
              autoAllow: false,
              blocked: true,
              warning: 'Target path is outside your task worktree.',
              reason: `Path "${rawPath}" resolves outside your task worktree (${this.confineToCwd}). You may only modify files inside your worktree — use relative paths; if the main workspace needs a change, report it instead.`,
            };
          }
          const linked = this.readonlyPaths.find((p) => !isOutsideWorkspace(target, p));
          if (linked) {
            return {
              level: 'L1',
              autoAllow: false,
              blocked: true,
              warning: 'Target path is in a linked read-only directory.',
              reason: `Path "${rawPath}" is inside a linked read-only directory (${linked}). Do not modify linked directories; edit files in your worktree instead.`,
            };
          }
          const sens = isSensitivePath(target);
          if (sens) warnings.push(`Sensitive path: ${sens}.`);
          warning = warnings.length ? warnings.join(' ') : undefined;
          // Edits inside the task worktree are auto-approved.
          return { level: 'L1', autoAllow: !warning, warning };
        }
        if (isOutsideWorkspace(target, ctx.cwd)) warnings.push('Target path is outside the workspace.');
        const sens = isSensitivePath(target);
        if (sens) warnings.push(`Sensitive path: ${sens}.`);
        warning = warnings.length ? warnings.join(' ') : undefined;
      }
      const autoAllow = this.autoApproveEdits && !warning;
      return { level: 'L1', autoAllow, warning };
    }

    // Other L2/L3 tools (e.g. GUI actions marked L1 go through L1 above).
    return { level: tool.permission, autoAllow: false };
  }

  async authorize(req: AuthorizeRequest, ask: (r: PermissionRequest) => Promise<PermissionResponse>): Promise<AuthorizeResult> {
    const cls = this.classify(req.tool, req.input, { cwd: req.cwd });
    if (cls.blocked) {
      return { allowed: false, auto: false, level: cls.level, reason: cls.reason ?? 'Blocked by policy.' };
    }
    if (cls.autoAllow) {
      return { allowed: true, auto: true, level: cls.level };
    }

    const warnings = [cls.warning, req.warning].filter((w): w is string => Boolean(w));
    const request: PermissionRequest = {
      toolName: req.tool.name,
      level: cls.level,
      summary: req.summary,
      input: req.input,
      diff: req.diff,
      warning: warnings.length ? warnings.join(' ') : undefined,
    };
    let resp: PermissionResponse;
    try {
      resp = await ask(request);
    } catch {
      resp = { decision: 'deny' };
    }

    switch (resp.decision) {
      case 'allow_once':
        return { allowed: true, auto: false, level: cls.level };
      case 'allow_task':
      case 'allow_session': {
        if (cls.level === 'L1' && (req.tool.name === 'edit_file' || req.tool.name === 'write_file')) {
          this.setAutoApproveEdits(true);
        } else if (req.tool.name === 'run_shell') {
          this.addSessionCommand(commandToSessionPattern(String(req.input?.command ?? '')));
        }
        return { allowed: true, auto: false, level: cls.level };
      }
      case 'edit':
        return {
          allowed: false,
          auto: false,
          level: cls.level,
          reason:
            'User rejected this call and gave feedback. Adjust your approach according to the feedback before retrying.',
          feedback: resp.feedback ?? '',
        };
      case 'deny':
      default:
        return {
          allowed: false,
          auto: false,
          level: cls.level,
          reason: 'User denied this action. Do not retry the same call; adapt your plan or ask the user how to proceed.',
        };
    }
  }
}

/** Home-directory helper used by UI hints. */
export function homeDir(): string {
  return os.homedir();
}
