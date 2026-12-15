/**
 * Swarm board view (Ctrl+B): shared board posts, lead inbox and swarm task list.
 */
import { formatUsd } from '@nekocoder/core';
import { truncateToWidth } from '../theme.ts';
import { stateGlyph, wrapPlain, type TaskView, type TaskViewHost } from './task-views.ts';
import type { KeyEvent } from './keys.ts';

function fmtTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export class BoardView implements TaskView {
  readonly kind = 'board' as const;
  private host: TaskViewHost;
  private scrollOffset = 0;
  private swarmId?: string;

  constructor(host: TaskViewHost, swarmId?: string) {
    this.host = host;
    const tasks = this.host.manager.list();
    if (swarmId) {
      this.swarmId = swarmId;
    } else {
      // latest swarm appearing in the task list
      for (const t of tasks) if (t.swarmId) this.swarmId = t.swarmId;
    }
  }

  title(): string {
    return this.swarmId ? `蜂群看板 ${this.swarmId}` : '蜂群看板';
  }

  taskId(): string | null {
    return null;
  }

  scroll(delta: number): void {
    this.scrollOffset = Math.max(0, this.scrollOffset + delta);
    this.host.paint();
  }

  render(width: number, height: number): string[] {
    const th = this.host.theme;
    const mgr = this.host.manager;
    const lines: string[] = [];
    const sid = this.swarmId;
    lines.push(truncateToWidth(th.bold(sid ? `蜂群看板 · ${sid}` : '蜂群看板'), width));
    lines.push(th.gray('─'.repeat(width)));
    if (!sid) {
      lines.push(th.dim('还没有蜂群任务。用 /swarm <目标> 规划一个蜂群（先出计划，确认后才创建任务）。'));
      lines.push('');
      lines.push(th.dim('Esc 返回'));
      return lines;
    }
    const members = mgr.list().filter((t) => t.swarmId === sid);
    const board = mgr.getBoard(sid);
    const inbox = mgr.getLeadInbox();
    const body: string[] = [];
    body.push(th.cyan(`成员 (${members.length})`));
    if (!members.length) body.push(th.dim('  （无）'));
    for (const t of members) {
      const role = t.role ? ` ${th.cyan(t.role)}` : '';
      body.push(
        truncateToWidth(
          `  ${stateGlyph(t.state)} ${th.bold(t.id)}${role} · ${t.title} · ${t.state} · r${t.round} · +${t.additions}/-${t.deletions} · ${formatUsd(t.costUsd)}${t.stale ? ' · stale' : ''}`,
          width,
        ),
      );
    }
    body.push('');
    body.push(th.cyan(`共享黑板 (${board.length})`));
    if (!board.length) body.push(th.dim('  （暂无帖子）'));
    for (const p of board) {
      body.push(truncateToWidth(`${th.dim(`[${fmtTime(p.ts)}]`)} ${th.bold(p.from)} ${th.cyan(`#${p.topic}`)}`, width));
      for (const l of wrapPlain(p.body, Math.max(10, width - 4))) body.push(`  ${l}`);
    }
    body.push('');
    body.push(th.cyan(`发给 lead 的消息 (${inbox.length})`));
    if (!inbox.length) body.push(th.dim('  （暂无消息）'));
    for (const m of inbox) {
      body.push(truncateToWidth(`${th.dim(`[${fmtTime(m.ts)}]`)} ${th.bold(m.from)}:`, width));
      for (const l of wrapPlain(m.body, Math.max(10, width - 4))) body.push(`  ${l}`);
    }
    const footer = [
      th.gray('─'.repeat(width)),
      th.brightCyan('↑/↓/PgUp/PgDn/滚轮 滚动 · Esc 返回'),
    ];
    const avail = Math.max(1, height - lines.length - footer.length);
    const maxScroll = Math.max(0, body.length - avail);
    if (this.scrollOffset > maxScroll) this.scrollOffset = maxScroll;
    const end = body.length - this.scrollOffset;
    const start = Math.max(0, end - avail);
    const visible = body.slice(start, end);
    while (visible.length < avail) visible.push('');
    lines.push(...visible, ...footer);
    return lines.slice(0, height);
  }

  handleKey(key: KeyEvent): void {
    if (key.name === 'escape') {
      this.host.close();
      return;
    }
    if (key.name === 'char' && key.ch === 'j') this.scroll(-1);
    else if (key.name === 'char' && key.ch === 'k') this.scroll(1);
  }
}
