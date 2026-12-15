/**
 * Task panel view (Ctrl+T): all delegated tasks, grouped by swarm.
 *   ↑/↓ or j/k 选择 · Enter 打开实时视图 · r 审阅 · Esc 返回主对话
 */
import type { TaskInfo } from '@nekocoder/core';
import { formatUsd } from '@nekocoder/core';
import { truncateToWidth } from '../theme.ts';
import { groupTasks, stateGlyph, type TaskView, type TaskViewHost } from './task-views.ts';
import type { KeyEvent } from './keys.ts';

interface Row {
  kind: 'group' | 'task';
  swarmId?: string;
  task?: TaskInfo;
}

export class TaskPanelView implements TaskView {
  readonly kind = 'tasks' as const;
  private host: TaskViewHost;
  private sel = 0;
  private offset = 0;

  constructor(host: TaskViewHost) {
    this.host = host;
  }

  title(): string {
    return '任务面板';
  }

  taskId(): string | null {
    return null;
  }

  private rows(): Row[] {
    const rows: Row[] = [];
    for (const g of groupTasks(this.host.manager)) {
      if (g.swarmId) rows.push({ kind: 'group', swarmId: g.swarmId });
      for (const t of g.tasks) rows.push({ kind: 'task', task: t });
    }
    return rows;
  }

  private selectable(): Row[] {
    return this.rows().filter((r) => r.kind === 'task');
  }

  render(width: number, height: number): string[] {
    const th = this.host.theme;
    const mgr = this.host.manager;
    const counts = mgr.counts();
    const lines: string[] = [];
    lines.push(
      truncateToWidth(
        `${th.bold('任务面板')} · 共 ${counts.total} · ${th.brightCyan(`▶ ${counts.running}`)} · ${th.brightYellow(`⏸ ${counts.waiting}`)} · ${th.green(`✓ ${counts.done}`)}`,
        width,
      ),
    );
    const rows = this.rows();
    const selRows = rows.filter((r) => r.kind === 'task');
    if (!selRows.length) {
      lines.push('');
      lines.push(th.dim('还没有委派任务。主 agent 可以用 task_create 派任务，或输入 /task new <标题> 自己新建。'));
      lines.push(th.dim('用 /swarm <目标> 可以规划一个蜂群。'));
      lines.push('');
      lines.push(th.brightCyan('Esc 返回'));
      return lines;
    }
    if (this.sel >= selRows.length) this.sel = selRows.length - 1;
    if (this.sel < 0) this.sel = 0;
    const selected = selRows[this.sel]?.task;

    const footer = [
      th.brightCyan('↑/↓ 选择 · Enter 实时视图 · r 审阅所选 · Ctrl+R 审阅待审阅 · Ctrl+B 看板 · Esc 返回'),
    ];
    const bodyH = Math.max(1, height - lines.length - footer.length);
    // keep selection visible
    if (this.sel < this.offset) this.offset = this.sel;
    if (this.sel >= this.offset + bodyH) this.offset = this.sel - bodyH + 1;

    const body: string[] = [];
    let taskIdx = -1;
    for (const r of rows) {
      if (r.kind === 'group') {
        body.push(th.cyan(`── 蜂群 ${r.swarmId} ──`));
        continue;
      }
      taskIdx++;
      const t = r.task!;
      if (taskIdx < this.offset || taskIdx >= this.offset + bodyH) continue;
      const isSel = t === selected;
      const cursor = isSel ? th.brightCyan('▸ ') : '  ';
      const glyph = stateGlyph(t.state);
      const stateText = `${glyph} ${t.state}${t.stale ? ' (stale)' : ''}`;
      const extras: string[] = [`r${t.round}`, t.mode];
      if (t.swarmId && t.role) extras.push(`${t.role}`);
      extras.push(`+${t.additions}/-${t.deletions}`);
      extras.push(`${t.files.length}f`);
      extras.push(formatUsd(t.costUsd));
      if (t.verify) extras.push(`verify:${t.verify.result}`);
      const raw = `${cursor}${th.bold(t.id)}  ${stateText}  ${t.title}  ${th.dim(`· ${extras.join(' · ')}`)}`;
      const line = truncateToWidth(raw, width);
      body.push(isSel ? (line.startsWith('\x1b') ? th.inverse(line) : line) : line);
    }
    for (let i = 0; i < bodyH; i++) lines.push(body[i] ?? '');
    lines.push(...footer);
    return lines;
  }

  handleKey(key: KeyEvent): void {
    const host = this.host;
    const selRows = this.selectable();
    if (key.name === 'escape') {
      host.close();
      return;
    }
    if (key.name === 'up' || (key.name === 'char' && key.ch === 'k')) {
      if (selRows.length) this.sel = Math.max(0, this.sel - 1);
      host.paint();
      return;
    }
    if (key.name === 'down' || (key.name === 'char' && key.ch === 'j')) {
      if (selRows.length) this.sel = Math.min(selRows.length - 1, this.sel + 1);
      host.paint();
      return;
    }
    if (key.name === 'enter') {
      const t = selRows[this.sel]?.task;
      if (t) host.openTask(t.id);
      return;
    }
    if (key.name === 'char' && (key.ch === 'r' || key.ch === 'R')) {
      const t = selRows[this.sel]?.task;
      if (!t) return;
      if (t.state === 'review' || t.state === 'conflicted') host.openReview(t.id);
      else host.notice(`任务 ${t.id} 当前状态 ${t.state}，没有可审阅的改动（需要状态为 review 或 conflicted）。`, 'info');
      return;
    }
    if (key.name === 'char' && key.ch === 'b') {
      const t = selRows[this.sel]?.task;
      host.openBoard(t?.swarmId);
      return;
    }
  }

  scroll(delta: number): void {
    const n = this.selectable().length;
    if (!n) return;
    this.sel = Math.max(0, Math.min(n - 1, this.sel - Math.sign(delta) * 3));
    this.host.paint();
  }
}
