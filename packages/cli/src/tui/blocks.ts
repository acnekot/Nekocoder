/**
 * Transcript blocks rendered into the TUI body: user prompts, streaming
 * markdown, collapsible tool cards, compaction cards, notices, todos.
 */
import { formatTokens } from '@nekocoder/core';
import type { ImageBlock, TodoItem } from '@nekocoder/core';
import { type Theme, stripAnsi, visibleWidth, wrapAnsi, wrapText } from '../theme.ts';
import { renderMarkdown } from '../render/markdown.ts';
import { renderDiffLines } from '../render/diff.ts';

export abstract class Block {
  version = 0;
  private cache: { width: number; version: number; theme: Theme; lines: string[] } | null = null;

  touch(): void {
    this.version++;
  }

  getLines(width: number, th: Theme): string[] {
    if (this.cache && this.cache.width === width && this.cache.version === this.version && this.cache.theme === th) return this.cache.lines;
    const lines = this.render(width, th);
    this.cache = { width, version: this.version, theme: th, lines };
    return lines;
  }

  abstract render(width: number, th: Theme): string[];
}

export class UserBlock extends Block {
  text: string;
  constructor(text: string) {
    super();
    this.text = text;
  }

  render(width: number, th: Theme): string[] {
    const prefix = `${th.brightCyan(th.bold('> '))}`;
    return wrapText(this.text, width, { firstPrefix: prefix, prefix: '  ' });
  }
}

export class AssistantBlock extends Block {
  text = '';
  thinking = '';
  streaming = true;

  constructor(text = '', thinking = '', streaming = true) {
    super();
    this.text = text;
    this.thinking = thinking;
    this.streaming = streaming;
  }

  appendText(delta: string): void {
    this.text += delta;
    this.touch();
  }

  appendThinking(delta: string): void {
    this.thinking += delta;
    this.touch();
  }

  /** Upper bound on wrapped thinking lines kept on screen (older lines are folded away). */
  static readonly MAX_THINKING_LINES = 400;

  private wrapThinking(width: number, th: Theme): string[] {
    const raw = this.thinking.replace(/\r\n/g, '\n').trim();
    if (!raw) return [];
    const w = Math.max(10, width - 2);
    const wrapped = wrapText(raw, w);
    let omitted = 0;
    let tail = wrapped;
    if (wrapped.length > AssistantBlock.MAX_THINKING_LINES) {
      omitted = wrapped.length - AssistantBlock.MAX_THINKING_LINES;
      tail = wrapped.slice(-AssistantBlock.MAX_THINKING_LINES);
    }
    const style = (s: string): string => th.dim(th.italic(s));
    const out: string[] = [];
    if (omitted > 0) out.push(style(`  … 之前 ${omitted} 行思考已折叠`));
    for (let i = 0; i < tail.length; i++) {
      const l = tail[i]!;
      if (!l) {
        out.push('');
        continue;
      }
      out.push(style(`${i === 0 && omitted === 0 ? '✻ ' : '  '}${l}`));
    }
    return out;
  }

  render(width: number, th: Theme): string[] {
    const out: string[] = [];
    let answer: string[] = [];
    if (this.text.trim()) {
      const md = renderMarkdown(this.text, { width, theme: th });
      // Drop trailing blank markdown lines so the streaming cursor always sits on real content.
      let end = md.length - 1;
      while (end >= 0 && stripAnsi(md[end]!).trim() === '') end--;
      if (end >= 0) answer = md.slice(0, end + 1);
    }
    const liveThinking = this.streaming && answer.length === 0;
    if (this.thinking.trim()) {
      const tl = this.wrapThinking(width, th);
      if (liveThinking && tl.length) {
        // streaming cursor on the last line of the live thinking trace
        let li = tl.length - 1;
        while (li >= 0 && stripAnsi(tl[li]!).trim() === '') li--;
        if (li >= 0) tl[li] = `${tl[li]}${th.brightCyan(' ▍')}`;
      }
      out.push(...tl);
    } else if (liveThinking && this.streaming) {
      out.push(th.dim(th.italic('✻ 思考中…')));
    }
    if (answer.length) {
      if (out.length) out.push('');
      if (this.streaming) answer[answer.length - 1] = `${answer[answer.length - 1]}${th.brightCyan(' ▍')}`;
      out.push(...answer);
    }
    return out;
  }
}

export class ToolBlock extends Block {
  id: string;
  name: string;
  summary: string;
  level: string;
  input: Record<string, unknown>;
  previewDiff?: string;
  warning?: string;
  done = false;
  ok = false;
  durationMs = 0;
  resultText = '';
  diff?: string;
  images?: ImageBlock[];
  meta?: Record<string, unknown>;
  restored = false;

  constructor(init: { id: string; name: string; summary: string; level?: string; input?: Record<string, unknown>; diff?: string; warning?: string }) {
    super();
    this.id = init.id;
    this.name = init.name;
    this.summary = init.summary;
    this.level = init.level ?? 'L0';
    this.input = init.input ?? {};
    this.previewDiff = init.diff;
    this.warning = init.warning;
  }

  finish(info: { ok: boolean; durationMs: number; resultText: string; diff?: string; images?: ImageBlock[]; meta?: Record<string, unknown> }): void {
    this.done = true;
    this.ok = info.ok;
    this.durationMs = info.durationMs;
    this.resultText = info.resultText;
    this.diff = info.diff;
    this.images = info.images;
    this.meta = info.meta;
    this.touch();
  }

  render(width: number, th: Theme): string[] {
    const lines: string[] = [];
    const arrow = this.done ? (this.ok ? th.green('▸') : th.red('▸')) : th.cyan('▸');
    const name = th.bold(`[${this.name}]`);
    const dots = th.gray('···');
    if (this.done) {
      const mark = this.ok ? th.green('✓') : th.red('✗');
      const dur = this.restored ? th.gray('已归档') : `${this.durationMs}ms`;
      lines.push(`${arrow} ${name} ${this.summary} ${dots} ${dur} ${mark}`);
    } else {
      lines.push(`${arrow} ${name} ${this.summary} ${dots} ${th.cyan('运行中…')}`);
    }
    if (this.warning) {
      for (const wl of wrapText(this.warning, width - 2)) lines.push(th.yellow(`  ⚠ ${wl}`));
    }
    if (this.done && this.ok && this.diff) {
      const dl = renderDiffLines(this.diff, { theme: th, maxLines: 16, width: width - 4 });
      for (const d of dl) lines.push(`  ${d}`);
    }
    if (this.done && !this.ok && this.resultText) {
      const rawLines = this.resultText.replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim() !== '');
      let shown = 0;
      for (const rl of rawLines) {
        if (shown >= 6) {
          lines.push(th.red(`  … (${rawLines.length - shown} more lines)`));
          break;
        }
        for (const wl of wrapText(rl, width - 2)) {
          lines.push(th.red(`  ⎿ ${wl}`));
          shown++;
          if (shown >= 6) break;
        }
      }
    }
    if (this.done && this.images && this.images.length) {
      for (const img of this.images) {
        lines.push(th.gray(`  [截图 ${img.width ?? '?'}x${img.height ?? '?'} · ${img.path ?? 'in-memory'}]`));
      }
    }
    return lines;
  }
}

export class NoticeBlock extends Block {
  text: string;
  level: 'info' | 'warn' | 'error';

  constructor(text: string, level: 'info' | 'warn' | 'error' = 'info') {
    super();
    this.text = text;
    this.level = level;
  }

  render(width: number, th: Theme): string[] {
    const raw = this.text.replace(/\r\n/g, '\n');
    if (this.level === 'error') {
      return wrapText(raw, width, { firstPrefix: `${th.red('✗ ')}`, prefix: '  ' }).map((l) => th.red(l));
    }
    if (this.level === 'warn') {
      return wrapText(raw, width, { firstPrefix: '⚠ ', prefix: '  ' }).map((l) => th.yellow(l));
    }
    const lines = wrapText(raw, width, { firstPrefix: '· ', prefix: '  ' });
    return lines.map((l) => th.dim(l));
  }
}

export class RawBlock extends Block {
  lines: string[];

  constructor(lines: string[]) {
    super();
    this.lines = lines;
  }

  setLines(lines: string[]): void {
    this.lines = lines;
    this.touch();
  }

  render(width: number, th: Theme): string[] {
    void th;
    const out: string[] = [];
    for (const l of this.lines) {
      if (visibleWidth(l) > width) out.push(...wrapAnsi(l, width));
      else out.push(l);
    }
    return out;
  }
}

export class CompactionBlock extends Block {
  reason: 'auto' | 'manual';
  phase: 'running' | 'done' = 'running';
  estimatedTokens?: number;
  tokensBefore = 0;
  tokensAfter = 0;
  coldMessages = 0;
  collapsed = 0;
  preserved = 0;
  usedFallback = false;
  summary = '';
  failedMessage: string | null = null;

  constructor(reason: 'auto' | 'manual', estimatedTokens?: number) {
    super();
    this.reason = reason;
    this.estimatedTokens = estimatedTokens;
  }

  complete(info: { tokensBefore: number; tokensAfter: number; coldMessages: number; collapsed: number; preserved: number; usedFallback: boolean; summary: string }): void {
    this.phase = 'done';
    this.tokensBefore = info.tokensBefore;
    this.tokensAfter = info.tokensAfter;
    this.coldMessages = info.coldMessages;
    this.collapsed = info.collapsed;
    this.preserved = info.preserved;
    this.usedFallback = info.usedFallback;
    this.summary = info.summary;
    this.failedMessage = null;
    this.touch();
  }

  fail(message: string): void {
    this.phase = 'done';
    this.failedMessage = message;
    this.touch();
  }

  render(width: number, th: Theme): string[] {
    if (this.phase === 'running') {
      const est = this.estimatedTokens !== undefined ? ` · 当前约 ${formatTokens(this.estimatedTokens)} tokens` : '';
      return [th.brightMagenta(`↻ 正在压缩上下文 (${this.reason})…${est}`)];
    }
    if (this.failedMessage) {
      return wrapText(`↻ 上下文压缩失败 (${this.reason}): ${this.failedMessage}`, width).map((l) => th.red(l));
    }
    const parts = [
      `↻ 上下文压缩完成 (${this.reason}): ${formatTokens(this.tokensBefore)} → ${formatTokens(this.tokensAfter)} tokens`,
      `${this.coldMessages} 条消息 → 交接单`,
    ];
    if (this.collapsed > 0) parts.push(`${this.collapsed} 张旧截图折叠`);
    if (this.preserved > 0) parts.push(`保留 ${this.preserved} 张截图`);
    if (this.usedFallback) parts.push('摘要模型调用失败，已使用确定性回退摘要');
    const lines = [th.brightMagenta(parts.join(' · '))];
    if (this.summary) {
      const preview = this.summary
        .replace(/\r\n/g, '\n')
        .split('\n')
        .filter((l) => l.trim() !== '')
        .slice(0, 3);
      for (const p of preview) {
        for (const wl of wrapText(p, width - 2)) lines.push(th.dim(`  ${wl}`));
      }
    }
    return lines;
  }
}

export class TodoBlock extends Block {
  items: TodoItem[] = [];

  setItems(items: TodoItem[]): void {
    this.items = items.map((i) => ({ ...i }));
    this.touch();
  }

  render(width: number, th: Theme): string[] {
    if (!this.items.length) return [th.dim('· 待办列表已清空')];
    const out: string[] = [th.dim(`待办 (${this.items.filter((i) => i.status === 'completed').length}/${this.items.length})`)];
    for (const item of this.items) {
      const box = item.status === 'completed' ? th.green('☑') : item.status === 'in_progress' ? th.yellow('◐') : th.gray('☐');
      const label = item.status === 'completed' ? th.dim(item.title) : item.title;
      const wrapped = wrapText(label, width - 4, { firstPrefix: `  ${box} `, prefix: '    ' });
      out.push(...wrapped);
    }
    return out;
  }
}

export class WelcomeBlock extends Block {
  lines: string[];

  constructor(lines: string[]) {
    super();
    this.lines = lines;
  }

  render(width: number, th: Theme): string[] {
    return this.lines.map((l) => (visibleWidth(l) > width ? th.dim(wrapAnsi(l, width).join('')) : l));
  }
}

/** Render a compaction handoff summary restored from a session history. */
export function compactionSummaryBlock(summaryText: string): RawBlock {
  const lines: string[] = [];
  return new RawBlock(lines.length ? lines : [summaryText]);
}
