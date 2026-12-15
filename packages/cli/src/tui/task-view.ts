/**
 * Live task view: a delegated task's own record (tool calls, assistant output,
 * thinking summaries). Typing here sends a message to the child (task_message).
 */
import type { AgentEvent, TaskInfo } from '@nekocoder/core';
import { formatUsd } from '@nekocoder/core';
import { truncateToWidth } from '../theme.ts';
import { LineEditor } from './line-editor.ts';
import { stateBadge, wrapPlain, type TaskView, type TaskViewHost, type ViewInputState } from './task-views.ts';
import type { KeyEvent } from './keys.ts';

function fmtDur(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0ms';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return `${m}m${String(Math.floor(s % 60)).padStart(2, '0')}s`;
}

function messageText(message: unknown): string {
  const content = (message as { content?: unknown })?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const b of content) {
    if (b && typeof b === 'object' && (b as { type?: string }).type === 'text') {
      parts.push(String((b as { text?: unknown }).text ?? ''));
    }
  }
  return parts.join('');
}

function renderChildEvents(events: AgentEvent[], width: number, th: TaskViewHost['theme']): string[] {
  const out: string[] = [];
  const toolIdx = new Map<string, number>();
  let text = '';
  let thinking = '';
  const flushThinking = (): void => {
    const t = thinking.replace(/\s+/g, ' ').trim();
    thinking = '';
    if (!t) return;
    out.push(truncateToWidth(`${th.dim('✻ 思考: ' + th.italic(t.slice(0, 180)) + (t.length > 180 ? '…' : ''))}`, width));
  };
  const flushText = (): void => {
    if (!text.trim()) {
      text = '';
      return;
    }
    for (const l of wrapPlain(text.replace(/\s+$/, ''), width)) out.push(l);
    text = '';
  };
  const toolLine = (name: string, summary: string, dur?: number, ok?: boolean): string => {
    const mark = ok === undefined ? th.gray('…') : ok ? th.green('✓') : th.red('✗');
    const d = dur !== undefined ? ` ${th.gray('···')} ${th.dim(fmtDur(dur))}` : '';
    return truncateToWidth(`${th.cyan('▸')} ${th.bold(`[${name}]`)} ${summary}${d} ${mark}`, width);
  };
  for (const ev of events) {
    switch (ev.type) {
      case 'thinking_delta':
        thinking += ev.text;
        if (thinking.length > 1200) thinking = thinking.slice(0, 1200);
        break;
      case 'text_delta':
        text += ev.text;
        break;
      case 'assistant_message': {
        flushThinking();
        if (!text.trim()) {
          const full = messageText(ev.message);
          if (full.trim()) text = full;
        }
        flushText();
        break;
      }
      case 'tool_start': {
        flushThinking();
        flushText();
        toolIdx.set(ev.id, out.length);
        out.push(toolLine(ev.name, ev.summary));
        break;
      }
      case 'tool_end': {
        flushThinking();
        flushText();
        const idx = toolIdx.get(ev.id);
        const line = toolLine(ev.name, ev.summary, ev.durationMs, ev.ok);
        if (idx !== undefined && idx < out.length) out[idx] = line;
        else out.push(line);
        if (!ev.ok && ev.resultText) {
          const first = ev.resultText.split(/\r?\n/).find((l) => l.trim() !== '') ?? '';
          if (first) out.push(truncateToWidth(th.red(`  ⎿ ${first.slice(0, 200)}`), width));
        }
        break;
      }
      case 'notice': {
        // thinking/text may still be mid-stream; keep order simple
        flushThinking();
        flushText();
        if (!ev.text.startsWith('Compaction ')) out.push(truncateToWidth(th.dim(`· ${ev.text}`), width));
        break;
      }
      case 'error': {
        flushThinking();
        flushText();
        out.push(truncateToWidth(th.red(`✗ ${ev.error}`), width));
        break;
      }
      case 'compaction_start':
        out.push(truncateToWidth(th.brightMagenta(`↻ 子任务压缩上下文 (${ev.reason})…`), width));
        break;
      case 'compaction_end':
        out.push(truncateToWidth(th.brightMagenta('↻ 子任务上下文压缩完成'), width));
        break;
      case 'turn_end': {
        flushThinking();
        flushText();
        const aborted = ev.aborted ? ' · 已中断' : '';
        out.push(th.gray(`── 回合结束 (${ev.stopReason}${aborted}) ──`));
        break;
      }
      default:
        break;
    }
  }
  flushThinking();
  flushText();
  return out;
}

export class TaskLiveView implements TaskView {
  readonly kind = 'task' as const;
  private host: TaskViewHost;
  private id: string;
  private editor = new LineEditor();
  private scrollOffset = 0;
  private flash = '';
  private flashLevel: 'info' | 'warn' | 'error' = 'info';

  constructor(host: TaskViewHost, id: string) {
    this.host = host;
    this.id = id;
  }

  title(): string {
    try {
      return `任务 ${this.id} · ${this.host.manager.getInfo(this.id).title}`;
    } catch {
      return `任务 ${this.id}`;
    }
  }

  taskId(): string | null {
    return this.id;
  }

  input(): ViewInputState {
    return {
      prompt: `↪ ${this.id} › `,
      editor: this.editor,
      placeholder: `给任务发消息（推进/纠偏/回答问题），Enter 发送`,
    };
  }

  clearInput(): boolean {
    if (this.editor.text) {
      this.editor.clear();
      this.host.paint();
      return true;
    }
    return false;
  }

  scroll(delta: number): void {
    this.scrollOffset = Math.max(0, this.scrollOffset + delta);
    this.host.paint();
  }

  private info(): TaskInfo | null {
    try {
      return this.host.manager.getInfo(this.id);
    } catch {
      return null;
    }
  }

  private submit(): void {
    const text = this.editor.text.trim();
    if (!text) return;
    this.editor.clear();
    this.editor.addHistory(text);
    this.flash = '正在发送…';
    this.flashLevel = 'info';
    this.host.paint();
    void this.host.manager
      .messageTask(this.id, text)
      .then((msg) => {
        this.flash = msg;
        this.flashLevel = 'info';
        this.host.paint();
      })
      .catch((e) => {
        this.flash = `发送失败: ${(e as Error)?.message ?? String(e)}`;
        this.flashLevel = 'error';
        this.host.paint();
      });
  }

  render(width: number, height: number): string[] {
    const th = this.host.theme;
    const info = this.info();
    if (!info) {
      return [th.red(`任务 ${this.id} 不存在或已被清理。`), '', th.dim('Esc 返回')];
    }
    const lines: string[] = [];
    const badges: string[] = [stateBadge(info.state, th), `round ${info.round}`, th.dim(info.mode)];
    if (info.stale) badges.push(th.yellow('stale'));
    if (info.verify) {
      const v = info.verify.result === 'pass' ? th.green(`verify:pass`) : th.red(`verify:fail`);
      badges.push(v);
    }
    if (info.swarmId) badges.push(th.cyan(`蜂群 ${info.swarmId}${info.role ? `/${info.role}` : ''}`));
    if (info.conflictFiles && info.conflictFiles.length) badges.push(th.red(`冲突: ${info.conflictFiles.join(', ')}`));
    lines.push(truncateToWidth(`${th.bold(`任务 ${info.id}`)} · ${info.title}`, width));
    lines.push(
      truncateToWidth(
        `${badges.join(th.gray(' · '))} · +${info.additions}/-${info.deletions} · ${info.files.length} 文件 · ${formatUsd(info.costUsd)}${info.dependsOn?.length ? ` · 依赖 ${info.dependsOn.join(',')}` : ''}`,
        width,
      ),
    );
    if (info.scope && info.scope.length) lines.push(truncateToWidth(th.dim(`范围: ${info.scope.join(', ')}`), width));
    if (info.lastMessage && (info.state === 'failed' || info.state === 'conflicted' || info.state === 'interrupted')) {
      lines.push(truncateToWidth(th.yellow(`最近信息: ${info.lastMessage.replace(/\s+/g, ' ').slice(0, 160)}`), width));
    }
    lines.push(th.gray('─'.repeat(width)));

    const events = this.host.manager.getTaskEvents(this.id);
    const body = renderChildEvents(events, width, th);
    if (!body.length) {
      body.push(th.dim(info.state === 'queued' ? '（排队中，等待并发槽位或依赖任务完成）' : '（尚无事件）'));
    }
    const footLines = [
      th.gray('─'.repeat(width)),
      truncateToWidth(
        `${th.brightCyan('Enter 发送消息 · Esc 返回 · Ctrl+X 取消任务 · PgUp/PgDn/滚轮 滚动')}${this.flash ? ' · ' + (this.flashLevel === 'error' ? th.red(this.flash) : th.dim(this.flash)) : ''}`,
        width,
      ),
    ];
    if (info.state === 'review' || info.state === 'conflicted') {
      footLines[1] = truncateToWidth(`${th.brightCyan('Ctrl+R 审阅 · Enter 发消息 · Esc 返回 · Ctrl+X 取消')}`, width);
    }
    const avail = Math.max(1, height - lines.length - footLines.length);
    const maxScroll = Math.max(0, body.length - avail);
    if (this.scrollOffset > maxScroll) this.scrollOffset = maxScroll;
    const end = body.length - this.scrollOffset;
    const start = Math.max(0, end - avail);
    const visible = body.slice(start, end);
    while (visible.length < avail) visible.push('');
    lines.push(...visible, ...footLines);
    return lines.slice(0, height);
  }

  handleKey(key: KeyEvent): void {
    if (key.name === 'escape') {
      this.host.close();
      return;
    }
    if (key.name === 'up' && !this.editor.text) {
      this.scroll(1);
      return;
    }
    if (key.name === 'down' && !this.editor.text) {
      this.scroll(-1);
      return;
    }
    const action = this.editor.handleKey(key);
    if (action === 'submit') {
      this.submit();
      return;
    }
    if (action === 'changed' || action === 'history') {
      this.scrollOffset = Math.min(this.scrollOffset, 0);
      this.host.paint();
    }
  }
}
