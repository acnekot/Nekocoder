/**
 * ANSI styling + display-width helpers (CJK wide characters aware, zero deps).
 */

const ESC = '\x1b[';
export const RESET = `${ESC}0m`;

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '');
}

/** Terminal column width of a single code point. */
export function codePointWidth(cp: number): number {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x1ab0 && cp <= 0x1aff) || (cp >= 0x1dc0 && cp <= 0x1dff) || (cp >= 0x20d0 && cp <= 0x20ff) || (cp >= 0xfe20 && cp <= 0xfe2f)) {
    return 0; // combining marks
  }
  if (cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0xfeff) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Visible column width of a string (ANSI escapes ignored). */
export function visibleWidth(s: string): number {
  let w = 0;
  for (const ch of stripAnsi(s)) w += codePointWidth(ch.codePointAt(0)!);
  return w;
}

/** Truncate a (possibly styled) string to a maximum visible width. */
export function truncateToWidth(s: string, width: number, ellipsis = '…'): string {
  if (width <= 0) return '';
  if (visibleWidth(s) <= width) return s;
  const ellW = visibleWidth(ellipsis);
  const budget = Math.max(0, width - ellW);
  let out = '';
  let w = 0;
  let i = 0;
  while (i < s.length) {
    if (s[i] === '\x1b') {
      ANSI_RE.lastIndex = i;
      const m = ANSI_RE.exec(s);
      if (m && m.index === i) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    const cp = s.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const cw = codePointWidth(cp);
    if (w + cw > budget) break;
    out += ch;
    w += cw;
    i += ch.length;
  }
  return `${out}${ellipsis}${s.includes('\x1b') ? RESET : ''}`;
}

/** Pad a (possibly styled) string with spaces to an exact visible width. */
export function padToWidth(s: string, width: number, align: 'left' | 'right' | 'center' = 'left'): string {
  const w = visibleWidth(s);
  if (w >= width) return s;
  const gap = width - w;
  if (align === 'right') return ' '.repeat(gap) + s;
  if (align === 'center') {
    const left = Math.floor(gap / 2);
    return ' '.repeat(left) + s + ' '.repeat(gap - left);
  }
  return s + ' '.repeat(gap);
}

/** Wrap a single line (may contain SGR color codes) to `width` columns, carrying styles across wraps. */
export function wrapAnsi(line: string, width: number): string[] {
  if (width <= 0) return [line];
  if (visibleWidth(line) <= width) return [line];
  const out: string[] = [];
  let current = '';
  let curW = 0;
  const active: string[] = [];
  let i = 0;
  const pushLine = (): void => {
    out.push(current + (active.length ? RESET : ''));
    current = active.join('');
    curW = 0;
  };
  while (i < line.length) {
    if (line[i] === '\x1b') {
      ANSI_RE.lastIndex = i;
      const m = ANSI_RE.exec(line);
      if (m && m.index === i) {
        const seq = m[0];
        current += seq;
        if (seq.endsWith('m')) {
          if (seq === RESET || seq === '\x1b[m') active.length = 0;
          else active.push(seq);
        }
        i += seq.length;
        continue;
      }
    }
    const cp = line.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const cw = codePointWidth(cp);
    if (curW + cw > width && curW > 0) pushLine();
    current += ch;
    curW += cw;
    i += ch.length;
  }
  out.push(current + (active.length ? RESET : ''));
  return out;
}

/** Word-aware wrapping used for prose (falls back to hard breaks for long tokens / CJK). */
export function wrapText(text: string, width: number, opts: { firstPrefix?: string; prefix?: string } = {}): string[] {
  const width0 = Math.max(4, width);
  const paragraphs = text.split('\n');
  const result: string[] = [];
  for (const para of paragraphs) {
    if (para.trim() === '') {
      result.push('');
      continue;
    }
    const prefixFirst = opts.firstPrefix ?? opts.prefix ?? '';
    const prefixRest = opts.prefix ?? '';
    // Tokenize into words and CJK characters, keeping whitespace runs.
    const tokens: string[] = [];
    let buf = '';
    for (const ch of para) {
      const cp = ch.codePointAt(0)!;
      if (cp >= 0x2e80 || ch === ' ') {
        if (buf) tokens.push(buf);
        buf = '';
        if (ch === ' ') {
          // attach following space to previous word if possible
          if (tokens.length && !tokens[tokens.length - 1].endsWith(' ')) tokens[tokens.length - 1] += ' ';
          else tokens.push(' ');
        } else tokens.push(ch);
      } else {
        buf += ch;
      }
    }
    if (buf) tokens.push(buf);
    let line = '';
    let prefix = prefixFirst;
    let avail = width0 - visibleWidth(prefix);
    const flush = (): void => {
      result.push((prefix + line).trimEnd());
      prefix = prefixRest;
      avail = width0 - visibleWidth(prefix);
      line = '';
    };
    for (const tok of tokens) {
      const tw = visibleWidth(tok);
      if (line === '' && tw > avail) {
        // hard-break an overlong token
        const parts = wrapAnsi(tok, avail);
        for (let k = 0; k < parts.length - 1; k++) {
          line = parts[k];
          flush();
        }
        line = parts[parts.length - 1];
        continue;
      }
      if (visibleWidth(line) + tw > avail && line !== '') flush();
      line += tok;
    }
    const finalLine = (prefix + line).trimEnd();
    result.push(finalLine);
  }
  return carryAnsiAcrossLines(result);
}

const SGR_SCAN = /\x1b\[[0-9;]*m/g;

/** Make wrapped lines self-contained: close open SGR styles at line end and reopen them on the next line. */
export function carryAnsiAcrossLines(lines: string[]): string[] {
  const active: string[] = [];
  const out: string[] = [];
  for (const line of lines) {
    const prefix = active.join('');
    SGR_SCAN.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = SGR_SCAN.exec(line))) {
      const code = m[0].slice(2, -1);
      if (code === '' || code === '0') active.length = 0;
      else active.push(m[0]);
    }
    const open = active.join('');
    if (prefix || open) out.push(`${prefix}${line}${open ? RESET : ''}`);
    else out.push(line);
  }
  return out;
}

export interface Theme {
  enabled: boolean;
  reset: string;
  bold: (s: string) => string;
  dim: (s: string) => string;
  italic: (s: string) => string;
  underline: (s: string) => string;
  red: (s: string) => string;
  green: (s: string) => string;
  yellow: (s: string) => string;
  blue: (s: string) => string;
  magenta: (s: string) => string;
  cyan: (s: string) => string;
  gray: (s: string) => string;
  white: (s: string) => string;
  brightCyan: (s: string) => string;
  brightGreen: (s: string) => string;
  brightRed: (s: string) => string;
  brightYellow: (s: string) => string;
  brightMagenta: (s: string) => string;
  bgRed: (s: string) => string;
  bgGreen: (s: string) => string;
  bgYellow: (s: string) => string;
  bgBlue: (s: string) => string;
  bgGray: (s: string) => string;
  inverse: (s: string) => string;
  /** 256-color foreground */
  fg256: (code: number, s: string) => string;
}

export function createTheme(enabled: boolean): Theme {
  const wrap = (open: string) => (s: string) => (enabled && s !== '' ? `${ESC}${open}m${s}${RESET}` : s);
  return {
    enabled,
    reset: enabled ? RESET : '',
    bold: wrap('1'),
    dim: wrap('2'),
    italic: wrap('3'),
    underline: wrap('4'),
    red: wrap('31'),
    green: wrap('32'),
    yellow: wrap('33'),
    blue: wrap('34'),
    magenta: wrap('35'),
    cyan: wrap('36'),
    gray: wrap('90'),
    white: wrap('97'),
    brightCyan: wrap('96'),
    brightGreen: wrap('92'),
    brightRed: wrap('91'),
    brightYellow: wrap('93'),
    brightMagenta: wrap('95'),
    bgRed: wrap('41'),
    bgGreen: wrap('42'),
    bgYellow: wrap('43'),
    bgBlue: wrap('44'),
    bgGray: wrap('100'),
    inverse: wrap('7'),
    fg256: (code: number, s: string) => (enabled && s !== '' ? `${ESC}38;5;${code}m${s}${RESET}` : s),
  };
}

/** Plain theme (no escape codes) — useful for tests and NO_COLOR. */
export const plainTheme: Theme = createTheme(false);

export function defaultTheme(stream: { isTTY?: boolean } = process.stdout): Theme {
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') return plainTheme;
  if (process.env.TERM === 'dumb') return plainTheme;
  return createTheme(Boolean(stream.isTTY));
}
