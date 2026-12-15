/**
 * L1/L2 permission approval prompt: colored diff preview + [y]/[a]/[n]/[e] choices.
 */
import { plainTheme, truncateToWidth, type Theme } from '../theme.ts';
import type { PermissionRequest, PermissionResponse } from '@nekocoder/core';
import { renderDiffLines } from '../render/diff.ts';
import type { KeyEvent } from './keys.ts';
import { LineEditor } from './line-editor.ts';

export function approvalChoices(toolName: string, opts: { task?: boolean } = {}): string {
  let base: string;
  if (toolName === 'edit_file' || toolName === 'write_file') base = '[y] 允许本次  [a] 本会话自动允许编辑  [n] 拒绝  [e] 附带修改意见';
  else if (toolName === 'run_shell') base = '[y] 允许本次  [a] 本会话允许此类命令  [n] 拒绝  [e] 附带修改意见';
  else base = '[y] 允许本次  [a] 本会话允许  [n] 拒绝  [e] 附带修改意见';
  if (opts.task) base = base.replace('[a]', '[t] 本任务内允许  [a]');
  return base;
}

export function approvalTitle(req: PermissionRequest): string {
  const prefix = req.taskId ? `[任务 ${req.taskId}${req.taskTitle ? ` · ${req.taskTitle}` : ''}] ` : '';
  if (req.toolName === 'edit_file' || req.toolName === 'write_file') return `${prefix}✎ 提议修改 ${req.summary.replace(/^edit /, '').replace(/^write /, '写入 ')}`;
  if (req.toolName === 'run_shell') return `${prefix}⚡ 运行命令 ${req.summary}`;
  return `${prefix}⚙ ${req.toolName} ${req.summary}`;
}

export class ApprovalPrompt {
  readonly request: PermissionRequest;
  /** true for delegated-task approvals: adds the [t] allow-for-this-task choice */
  readonly allowTask: boolean;
  mode: 'choice' | 'feedback' = 'choice';
  feedback = new LineEditor();

  constructor(request: PermissionRequest, opts: { task?: boolean } = {}) {
    this.request = request;
    this.allowTask = opts.task ?? Boolean(request.taskId);
  }

  get isFeedbackMode(): boolean {
    return this.mode === 'feedback';
  }

  /** Feed a key. Returns a PermissionResponse once the user decides, otherwise null. */
  handleKey(key: KeyEvent): PermissionResponse | null {
    if (this.mode === 'feedback') {
      if (key.name === 'escape') {
        this.mode = 'choice';
        return null;
      }
      if (key.name === 'enter') {
        const text = this.feedback.text.trim();
        if (!text) {
          this.mode = 'choice';
          return null;
        }
        return { decision: 'edit', feedback: text };
      }
      const act = this.feedback.handleKey(key);
      if (act === 'submit') {
        const text = this.feedback.text.trim();
        return text ? { decision: 'edit', feedback: text } : { decision: 'deny' };
      }
      return null;
    }
    if (key.name === 'escape') return { decision: 'deny' };
    if (key.name === 'char' && key.ch) {
      const c = key.ch.trim().toLowerCase();
      if (c === 'y') return { decision: 'allow_once' };
      if (c === 't' && this.allowTask) return { decision: 'allow_task' };
      if (c === 'a' || c === 's') return { decision: 'allow_session' };
      if (c === 'n') return { decision: 'deny' };
      if (c === 'e') {
        this.mode = 'feedback';
        this.feedback.setText('');
        return null;
      }
    }
    return null;
  }

  /** Render the approval block as styled lines. */
  render(width: number, th: Theme = plainTheme, diffMaxLines = 48): string[] {
    const w = Math.max(30, width);
    const req = this.request;
    const lines: string[] = [];
    lines.push('');
    lines.push(truncateToWidth(`  ${th.bold(th.brightYellow(approvalTitle(req)))} ${th.gray(`[${req.level}]`)}`, w));
    if (req.warning) {
      for (const wl of String(req.warning).split('\n')) {
        lines.push(truncateToWidth(`  ${th.yellow('⚠ ' + wl)}`, w));
      }
    }
    if (req.diff) {
      const diffLines = renderDiffLines(req.diff, { theme: th, maxLines: diffMaxLines, width: w - 4 });
      for (const dl of diffLines) lines.push(`  ${dl}`);
    } else if (req.toolName === 'run_shell') {
      lines.push(`  ${th.gray('$')} ${th.cyan(req.summary)}`);
    }
    lines.push('');
    if (this.mode === 'feedback') {
      const avail = Math.max(10, w - 16);
      const disp = this.feedback.getDisplay(avail);
      const chars = Array.from(disp.text);
      const ci = Math.max(0, Math.min(disp.cursorIndex, chars.length));
      const before = chars.slice(0, ci).join('');
      const at = chars[ci] ?? ' ';
      const after = chars.slice(ci + 1).join('');
      lines.push(truncateToWidth(`  ${th.brightCyan('修改意见 ›')} ${before}${th.inverse(at)}${after}`, w));
      lines.push(th.dim(truncateToWidth('  Enter 提交反馈给模型 · Esc 返回选项 · 模型会按你的意见调整后再试', w)));
    } else {
      lines.push(truncateToWidth(`  ${th.brightCyan(approvalChoices(req.toolName, { task: this.allowTask }))}  ${th.dim('(Esc 拒绝)')}`, w));
    }
    return lines;
  }
}
