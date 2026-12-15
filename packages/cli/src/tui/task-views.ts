/**
 * Shared interfaces/helpers for the TUI task views (panel, live task, review, board).
 */
import type { TaskInfo, TaskManager, TaskState } from '@nekocoder/core';
import { visibleWidth, type Theme } from '../theme.ts';
import type { LineEditor } from './line-editor.ts';
import type { KeyEvent } from './keys.ts';

export interface ViewInputState {
  prompt: string;
  editor: LineEditor;
  placeholder?: string;
}

/** Host (AppTUI) callbacks a view can use. */
export interface TaskViewHost {
  readonly theme: Theme;
  readonly manager: TaskManager;
  paint(): void;
  notice(text: string, level?: 'info' | 'warn' | 'error'): void;
  open(view: TaskView): void;
  close(): void;
  confirm(lines: string | string[], onYes: () => void, onNo?: () => void, hint?: string): void;
  openTask(id: string): void;
  openReview(id: string): void;
  openPanel(): void;
  openBoard(swarmId?: string): void;
}

export interface TaskView {
  readonly kind: 'tasks' | 'task' | 'review' | 'board';
  title(): string;
  /** task this view is about (for Ctrl+X), or null */
  taskId(): string | null;
  render(width: number, height: number): string[];
  handleKey(key: KeyEvent, host?: TaskViewHost): void;
  input?(): ViewInputState | null;
  clearInput?(): boolean;
  scroll?(delta: number): void;
  /** called when the view is replaced/closed */
  dispose?(): void;
  /** called on task_update / task_event related to tasks */
  onTaskEvent?(taskId: string): void;
}

export function stateGlyph(state: TaskState): string {
  switch (state) {
    case 'running':
    case 'merging':
      return '▶';
    case 'queued':
      return '…';
    case 'blocked':
      return '⏸';
    case 'review':
      return '👀';
    case 'conflicted':
      return '⚡';
    case 'merged':
      return '✓';
    case 'rejected':
      return '✗';
    case 'failed':
      return '✗';
    case 'cancelled':
      return '■';
    case 'interrupted':
      return '↺';
    default:
      return '·';
  }
}

export function stateBadge(state: TaskState, th: Theme): string {
  const label = `${stateGlyph(state)} ${state}`;
  switch (state) {
    case 'running':
    case 'merging':
      return th.brightCyan(label);
    case 'queued':
      return th.gray(label);
    case 'blocked':
    case 'review':
    case 'conflicted':
    case 'interrupted':
      return th.brightYellow(label);
    case 'merged':
      return th.green(label);
    case 'failed':
    case 'rejected':
      return th.red(label);
    case 'cancelled':
      return th.gray(label);
    default:
      return label;
  }
}

export function isTerminalState(state: TaskState): boolean {
  return state === 'merged' || state === 'rejected' || state === 'failed' || state === 'cancelled';
}

/** Tasks grouped by swarm (insertion order preserved). */
export function groupTasks(manager: TaskManager): { swarmId?: string; tasks: TaskInfo[] }[] {
  const groups: { swarmId?: string; tasks: TaskInfo[] }[] = [];
  for (const t of manager.list()) {
    const g = groups.find((x) => x.swarmId === t.swarmId);
    if (g) g.tasks.push(t);
    else groups.push({ swarmId: t.swarmId, tasks: [t] });
  }
  return groups;
}

/** All tasks in display order (same order as the task panel). */
export function orderedTaskList(manager: TaskManager): TaskInfo[] {
  return groupTasks(manager).flatMap((g) => g.tasks);
}

/** Plain-text wrap that respects display width (CJK aware). */
export function wrapPlain(text: string, width: number): string[] {
  const w = Math.max(1, width);
  const out: string[] = [];
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    if (raw === '') {
      out.push('');
      continue;
    }
    let rest = raw;
    while (rest.length > 0) {
      if (visibleWidth(rest) <= w) {
        out.push(rest);
        break;
      }
      let lo = 1;
      let hi = rest.length;
      let best = 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (visibleWidth(rest.slice(0, mid)) <= w) {
          best = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      out.push(rest.slice(0, best));
      rest = rest.slice(best);
    }
  }
  return out;
}

/** Fit a list of lines into exactly `height` rows (pad with blanks / truncate from the end). */
export function fitLines(lines: string[], height: number, width: number, th: Theme): string[] {
  const h = Math.max(1, height);
  const out = lines.slice(0, h);
  while (out.length < h) out.push('');
  void width;
  void th;
  return out;
}
