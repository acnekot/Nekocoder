/**
 * List picker overlay used by /resume and /model.
 */
import { plainTheme, truncateToWidth, type Theme } from '../theme.ts';
import type { KeyEvent } from './keys.ts';

export interface PickerItem<T = string> {
  label: string;
  detail?: string;
  value: T;
}

export interface PickerOptions<T> {
  title: string;
  items: PickerItem<T>[];
  footer?: string;
  /** optional custom filter predicate (default: case-insensitive substring on label + detail) */
  match?: (item: PickerItem<T>, query: string) => boolean;
}

export type PickerAction = 'select' | 'cancel' | 'changed' | 'none';

export class Picker<T = string> {
  readonly title: string;
  items: PickerItem<T>[];
  footer?: string;
  filtered: PickerItem<T>[];
  index = 0;
  filter = '';
  private readonly match: (item: PickerItem<T>, query: string) => boolean;

  constructor(opts: PickerOptions<T>) {
    this.title = opts.title;
    this.items = opts.items.slice();
    this.filtered = this.items.slice();
    this.footer = opts.footer;
    this.match = opts.match ?? ((item, q) => `${item.label} ${item.detail ?? ''}`.toLowerCase().includes(q.toLowerCase()));
  }

  /** Replace the item list in place (hot update while the picker is open), keeping the selection when possible. */
  setItems(items: PickerItem<T>[]): void {
    const prev = this.selected()?.value;
    this.items = items.slice();
    const q = this.filter.trim();
    this.filtered = q ? this.items.filter((it) => this.match(it, q)) : this.items.slice();
    const last = Math.max(0, this.filtered.length - 1);
    if (prev !== undefined) {
      const idx = this.filtered.findIndex((it) => it.value === prev);
      this.index = idx >= 0 ? idx : Math.min(this.index, last);
    } else {
      this.index = Math.min(this.index, last);
    }
  }

  setFooter(footer: string | undefined): void {
    this.footer = footer;
  }

  get isEmpty(): boolean {
    return this.items.length === 0;
  }

  selected(): PickerItem<T> | null {
    return this.filtered[this.index] ?? null;
  }

  private applyFilter(): void {
    const q = this.filter.trim();
    this.filtered = q ? this.items.filter((it) => this.match(it, q)) : this.items.slice();
    this.index = 0;
  }

  handleKey(key: KeyEvent): PickerAction {
    if (key.name === 'escape') return 'cancel';
    if (key.name === 'enter') return this.selected() ? 'select' : 'none';
    if (key.name === 'up' || key.name === 'ctrl+p' || key.name === 'wheelup') {
      if (!this.filtered.length) return 'none';
      this.index = (this.index - 1 + this.filtered.length) % this.filtered.length;
      return 'changed';
    }
    if (key.name === 'down' || key.name === 'ctrl+n' || key.name === 'wheeldown') {
      if (!this.filtered.length) return 'none';
      this.index = (this.index + 1) % this.filtered.length;
      return 'changed';
    }
    if (key.name === 'pageup') {
      this.index = Math.max(0, this.index - 6);
      return 'changed';
    }
    if (key.name === 'pagedown') {
      this.index = Math.min(Math.max(0, this.filtered.length - 1), this.index + 6);
      return 'changed';
    }
    if (key.name === 'backspace') {
      if (!this.filter) return 'none';
      const chars = Array.from(this.filter);
      chars.pop();
      this.filter = chars.join('');
      this.applyFilter();
      return 'changed';
    }
    if ((key.name === 'char' || key.name === 'paste') && key.ch !== undefined) {
      const added = key.ch.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '');
      if (!added) return 'none';
      this.filter += added;
      this.applyFilter();
      return 'changed';
    }
    return 'none';
  }

  /** Render the overlay box; `maxRows` limits the number of visible items. */
  render(width: number, maxRows: number, th: Theme = plainTheme): string[] {
    const w = Math.max(30, width);
    const inner = w - 4;
    const lines: string[] = [];
    lines.push(th.bold(th.brightCyan(truncateToWidth(`  ${this.title}`, w))));
    const filterShown = this.filter ? this.filter : th.dim('type to filter…');
    lines.push(truncateToWidth(`  ${th.gray('›')} ${filterShown}`, w));
    const rows = Math.max(1, maxRows);
    if (this.filtered.length === 0) {
      lines.push(th.dim('  (no matches)'));
    } else {
      // window the selection into view
      let start = 0;
      if (this.index >= rows) start = this.index - rows + 1;
      const end = Math.min(this.filtered.length, start + rows);
      for (let i = start; i < end; i++) {
        const item = this.filtered[i];
        const sel = i === this.index;
        const pointer = sel ? th.brightCyan('▸ ') : '  ';
        const label = sel ? th.bold(th.inverse(` ${item.label} `)) : item.label;
        const detail = item.detail ? th.dim(` — ${item.detail}`) : '';
        lines.push(truncateToWidth(`  ${pointer}${label}${detail}`, w));
      }
      if (this.filtered.length > rows) {
        lines.push(th.dim(`  (${this.index + 1}/${this.filtered.length})`));
      }
    }
    if (this.footer) lines.push(th.dim(truncateToWidth(`  ${this.footer}`, w)));
    void inner;
    return lines;
  }
}
