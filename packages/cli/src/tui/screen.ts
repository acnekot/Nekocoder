/**
 * Full-screen alternate-buffer ANSI screen (synchronized output frame painting).
 */
import { truncateToWidth } from '../theme.ts';

export interface TerminalSize {
  cols: number;
  rows: number;
}

export interface CursorPos {
  /** 0-based row */
  row: number;
  /** 0-based column */
  col: number;
}

export function getTerminalSize(out: NodeJS.WriteStream = process.stdout): TerminalSize {
  const cols = Math.max(40, out.columns || 120);
  const rows = Math.max(12, out.rows || 30);
  return { cols, rows };
}

export class Screen {
  private out: NodeJS.WriteStream;
  private input: NodeJS.ReadStream;
  private entered = false;

  constructor(out: NodeJS.WriteStream = process.stdout, input: NodeJS.ReadStream = process.stdin) {
    this.out = out;
    this.input = input;
  }

  get active(): boolean {
    return this.entered;
  }

  get size(): TerminalSize {
    return getTerminalSize(this.out);
  }

  enter(): void {
    if (this.entered) return;
    this.entered = true;
    // alt screen, bracketed paste, SGR mouse reporting (wheel scrolls the transcript)
    this.out.write('\x1b[?1049h\x1b[?2004h\x1b[?1000h\x1b[?1006h\x1b[2J\x1b[H\x1b[?25l');
    try {
      this.input.setRawMode?.(true);
    } catch {
      // not a TTY
    }
    this.input.resume();
  }

  leave(): void {
    if (!this.entered) return;
    this.entered = false;
    try {
      this.input.setRawMode?.(false);
    } catch {
      // ignore
    }
    try {
      this.input.pause();
    } catch {
      // ignore
    }
    this.out.write('\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?2004l\x1b[0m\x1b[?1049l');
  }

  /**
   * Paint one full frame. `lines` should be at most `rows` entries; missing lines are cleared.
   * If `cursor` is given the hardware cursor is shown there and the terminal IME candidate
   * window anchors at it; otherwise the cursor is hidden.
   */
  paint(lines: string[], cursor: CursorPos | null = null): void {
    const { cols, rows } = this.size;
    const buf: string[] = ['\x1b[?2026h\x1b[H'];
    for (let r = 0; r < rows; r++) {
      const raw = (lines[r] ?? '').replace(/\r?\n/g, ' ').replace(/\t/g, '  ');
      const line = truncateToWidth(raw, cols - 1, '');
      buf.push(line, '\x1b[K');
      if (r < rows - 1) buf.push('\r\n');
    }
    if (cursor) {
      const row = Math.min(Math.max(0, cursor.row), rows - 1);
      const col = Math.min(Math.max(0, cursor.col), cols - 2);
      buf.push(`\x1b[${row + 1};${col + 1}H\x1b[?25h`);
    } else {
      buf.push('\x1b[?25l');
    }
    buf.push('\x1b[?2026l');
    this.out.write(buf.join(''));
  }

  writeRaw(data: string): void {
    this.out.write(data);
  }
}
