/**
 * Single-line terminal editor with history, cursor movement and kill bindings.
 * Works on code points so CJK / emoji edit correctly.
 */
import { codePointWidth, visibleWidth } from '../theme.ts';
import type { KeyEvent } from './keys.ts';

export type EditorAction = 'changed' | 'submit' | 'none' | 'history';

export class LineEditor {
  chars: string[] = [];
  cursor = 0;
  history: string[];
  private histIndex: number;
  private draft = '';
  private readonly maxHistory: number;

  constructor(history: string[] = [], maxHistory = 200) {
    this.history = history.slice();
    this.maxHistory = maxHistory;
    this.histIndex = this.history.length;
  }

  get text(): string {
    return this.chars.join('');
  }

  setText(text: string): void {
    this.chars = Array.from(text.replace(/\r\n?/g, '\n').replace(/\n/g, ' '));
    this.cursor = this.chars.length;
    this.histIndex = this.history.length;
  }

  clear(): void {
    this.chars = [];
    this.cursor = 0;
    this.histIndex = this.history.length;
    this.draft = '';
  }

  insert(text: string): boolean {
    if (!text) return false;
    const clean = Array.from(text.replace(/\r\n?/g, '\n').replace(/\n/g, ' '));
    this.chars.splice(this.cursor, 0, ...clean);
    this.cursor += clean.length;
    this.resetHistoryNav();
    return true;
  }

  private resetHistoryNav(): void {
    this.histIndex = this.history.length;
    this.draft = '';
  }

  addHistory(text: string): void {
    const t = text.trim();
    if (!t) return;
    if (this.history[this.history.length - 1] !== t) {
      this.history.push(t);
      if (this.history.length > this.maxHistory) this.history.splice(0, this.history.length - this.maxHistory);
    }
    this.histIndex = this.history.length;
    this.draft = '';
  }

  backspace(): boolean {
    if (this.cursor === 0) return false;
    this.chars.splice(this.cursor - 1, 1);
    this.cursor--;
    return true;
  }

  del(): boolean {
    if (this.cursor >= this.chars.length) return false;
    this.chars.splice(this.cursor, 1);
    return true;
  }

  left(): boolean {
    if (this.cursor === 0) return false;
    this.cursor--;
    return true;
  }

  right(): boolean {
    if (this.cursor >= this.chars.length) return false;
    this.cursor++;
    return true;
  }

  home(): boolean {
    if (this.cursor === 0) return false;
    this.cursor = 0;
    return true;
  }

  end(): boolean {
    if (this.cursor === this.chars.length) return false;
    this.cursor = this.chars.length;
    return true;
  }

  killToStart(): boolean {
    if (this.cursor === 0) return false;
    this.chars.splice(0, this.cursor);
    this.cursor = 0;
    return true;
  }

  killToEnd(): boolean {
    if (this.cursor >= this.chars.length) return false;
    this.chars.splice(this.cursor);
    return true;
  }

  deleteWordBack(): boolean {
    if (this.cursor === 0) return false;
    let i = this.cursor;
    while (i > 0 && this.chars[i - 1] === ' ') i--;
    while (i > 0 && this.chars[i - 1] !== ' ') i--;
    const removed = this.cursor - i;
    this.chars.splice(i, removed);
    this.cursor = i;
    return true;
  }

  prevHistory(): boolean {
    if (this.history.length === 0) return false;
    if (this.histIndex === 0) return false;
    if (this.histIndex === this.history.length) this.draft = this.text;
    this.histIndex--;
    this.chars = Array.from(this.history[this.histIndex]);
    this.cursor = this.chars.length;
    return true;
  }

  nextHistory(): boolean {
    if (this.histIndex >= this.history.length) return false;
    this.histIndex++;
    const next = this.histIndex === this.history.length ? this.draft : this.history[this.histIndex];
    this.chars = Array.from(next);
    this.cursor = this.chars.length;
    return true;
  }

  /** Handle a key event. Keys the editor does not own return 'none'. */
  handleKey(key: KeyEvent): EditorAction {
    if (key.name === 'enter') return 'submit';
    if ((key.name === 'char' || key.name === 'paste') && key.ch !== undefined) {
      this.insert(key.ch);
      return 'changed';
    }
    switch (key.name) {
      case 'backspace':
        return this.backspace() ? 'changed' : 'none';
      case 'delete':
        return this.del() ? 'changed' : 'none';
      case 'left':
        return this.left() ? 'changed' : 'none';
      case 'right':
        return this.right() ? 'changed' : 'none';
      case 'home':
      case 'ctrl+a':
        return this.home() ? 'changed' : 'none';
      case 'end':
      case 'ctrl+e':
        return this.end() ? 'changed' : 'none';
      case 'ctrl+u':
        return this.killToStart() ? 'changed' : 'none';
      case 'ctrl+k':
        return this.killToEnd() ? 'changed' : 'none';
      case 'ctrl+w':
        return this.deleteWordBack() ? 'changed' : 'none';
      case 'up':
      case 'ctrl+p':
        return this.prevHistory() ? 'history' : 'none';
      case 'down':
      case 'ctrl+n':
        return this.nextHistory() ? 'history' : 'none';
      default:
        return 'none';
    }
  }

  /**
   * Visible slice for a single-line input field of `width` columns.
   * Scrolls horizontally so the cursor stays visible.
   */
  getDisplay(width: number): { text: string; cursorCol: number; cursorIndex: number } {
    const avail = Math.max(4, width);
    const widths = this.chars.map((c) => codePointWidth(c.codePointAt(0)!));
    const cursorW = widths.slice(0, this.cursor).reduce((a, b) => a + b, 0);
    // choose window start index
    let start = 0;
    let w = 0;
    // ensure cursor fits: shift start until cursorW - widthBefore(start) < avail
    let widthBeforeStart = 0;
    while (cursorW - widthBeforeStart >= avail && start < this.cursor) {
      widthBeforeStart += widths[start];
      start++;
    }
    w = 0;
    let end = start;
    while (end < this.chars.length && w + widths[end] <= avail) {
      w += widths[end];
      end++;
    }
    const text = this.chars.slice(start, end).join('');
    return { text, cursorCol: cursorW - widthBeforeStart, cursorIndex: this.cursor - start };
  }
}

/** Renders the input line with cursor styling: styled(text, cursorBlock?) helper for callers. */
export function describeEditorState(ed: LineEditor): { text: string; cursor: number; width: number } {
  return { text: ed.text, cursor: ed.cursor, width: visibleWidth(ed.text) };
}
