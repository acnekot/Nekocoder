/**
 * Streaming Markdown → ANSI lines renderer (zero deps).
 * Designed to be re-run on the whole accumulated buffer on every chunk so
 * partially streamed code fences / bold spans render gracefully.
 */
import { plainTheme, truncateToWidth, visibleWidth, wrapText, type Theme } from '../theme.ts';

export interface MarkdownOptions {
  width?: number;
  theme?: Theme;
}

const CJK_RE = /[⺀-鿿豈-﫿＀-￯]/;

export function renderInline(src: string, th: Theme, depth = 0): string {
  if (!src) return '';
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    // inline code
    if (ch === '`') {
      let ticks = 0;
      while (src[i + ticks] === '`') ticks++;
      const fence = '`'.repeat(ticks);
      const end = src.indexOf(fence, i + ticks);
      if (end > i) {
        const code = src.slice(i + ticks, end).replace(/^ | $/g, '');
        out += th.brightYellow(code);
        i = end + ticks;
        continue;
      }
    }
    // images ![alt](url)
    if (ch === '!' && src[i + 1] === '[') {
      const m = /^!\[([^\]]*)\]\(([^)]*)\)/.exec(src.slice(i));
      if (m) {
        out += th.dim(`[image: ${m[1] || m[2]}]`);
        i += m[0].length;
        continue;
      }
    }
    // links [label](url)
    if (ch === '[') {
      const m = /^\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(src.slice(i));
      if (m) {
        out += m[1] === m[2] ? th.underline(m[1]) : `${th.underline(th.brightCyan(m[1]))}${th.dim(` (${m[2]})`)}`;
        i += m[0].length;
        continue;
      }
    }
    // bold **text** / __text__
    if (depth < 2 && (src.startsWith('**', i) || src.startsWith('__', i))) {
      const mark = src.slice(i, i + 2);
      const end = src.indexOf(mark, i + 2);
      if (end > i + 2) {
        out += th.bold(renderInline(src.slice(i + 2, end), th, depth + 1));
        i = end + 2;
        continue;
      }
    }
    // strikethrough ~~text~~
    if (depth < 2 && src.startsWith('~~', i)) {
      const end = src.indexOf('~~', i + 2);
      if (end > i + 2) {
        out += th.dim(renderInline(src.slice(i + 2, end), th, depth + 1));
        i = end + 2;
        continue;
      }
    }
    // italic *text* / _text_
    if (depth < 2 && (ch === '*' || ch === '_') && src[i + 1] !== ch && src[i + 1] !== ' ' && src[i + 1] !== undefined) {
      const ch2 = ch;
      let end = -1;
      for (let k = i + 2; k < src.length; k++) {
        if (src[k] === ch2 && src[k - 1] !== ' ' && src[k - 1] !== '\\') {
          // avoid matching inside a word for underscores (snake_case)
          if (ch2 === '_' && /[A-Za-z0-9]/.test(src[k + 1] ?? '')) continue;
          end = k;
          break;
        }
      }
      if (end > i + 1) {
        out += th.italic(renderInline(src.slice(i + 1, end), th, depth + 1));
        i = end + 1;
        continue;
      }
    }
    // escapes
    if (ch === '\\' && i + 1 < src.length && /[\\`*_{}[\]()#+\-.!~|>]/.test(src[i + 1])) {
      out += src[i + 1];
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function smartJoin(parts: string[]): string {
  let out = '';
  for (const p of parts) {
    if (!out) {
      out = p;
      continue;
    }
    const a = out[out.length - 1];
    const b = p[0];
    if (CJK_RE.test(a) || CJK_RE.test(b)) out += p;
    else out += ' ' + p;
  }
  return out;
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);
}

function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

function renderTable(rows: string[][], th: Theme, width: number): string[] {
  const ncols = Math.max(...rows.map((r) => r.length));
  const norm = rows.map((r) => Array.from({ length: ncols }, (_, i) => r[i] ?? ''));
  const natural: number[] = new Array(ncols).fill(3);
  for (const r of norm) r.forEach((c, i) => (natural[i] = Math.max(natural[i], visibleWidth(renderInline(c, plainTheme)))));
  // separators cost 3 columns (" │ ") or 3 ("─┼─") between columns
  const available = Math.max(ncols * 3, width - (ncols - 1) * 3);
  const widths = natural.slice();
  while (widths.reduce((a, b) => a + b, 0) > available) {
    let idx = 0;
    for (let i = 1; i < ncols; i++) if (widths[i] > widths[idx]) idx = i;
    if (widths[idx] <= 3) break;
    widths[idx]--;
  }
  const out: string[] = [];
  norm.forEach((r, ri) => {
    const cells = r.map((c, ci) => {
      let styled = renderInline(c, th);
      if (ri === 0) styled = th.bold(styled);
      return styled + ' '.repeat(Math.max(0, widths[ci] - visibleWidth(styled)));
    });
    out.push(truncateToWidth(cells.join(th.gray(' │ ')), width));
    if (ri === 0) out.push(th.gray(widths.map((w) => '─'.repeat(w)).join('─┼─')));
  });
  return out;
}

/**
 * Render markdown text into an array of styled lines (no trailing newline).
 */
export function renderMarkdown(text: string, opts: MarkdownOptions = {}): string[] {
  const th = opts.theme ?? plainTheme;
  const width = Math.max(20, opts.width ?? 100);
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  const blank = (): void => {
    if (out.length > 0 && out[out.length - 1] !== '') out.push('');
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // fenced code block
    const fence = /^\s*(`{3,}|~{3,})\s*([^\s`]*)\s*$/.exec(line);
    if (fence) {
      const fenceStr = fence[1];
      const lang = fence[2] || '';
      const start = i;
      let j = i + 1;
      for (; j < lines.length; j++) {
        const close = new RegExp(`^\\s*${fenceStr[0] === '`' ? '`' : '~'}{${fenceStr.length},}\\s*$`);
        if (close.test(lines[j])) break;
      }
      const hasClose = j < lines.length;
      const body = lines.slice(start + 1, hasClose ? j : lines.length);
      blank();
      out.push(`  ${th.gray(`╭─ ${lang || 'code'}`)}`);
      const cw = Math.max(8, width - 4);
      for (const bl of body) {
        const stripped = bl.replace(/\t/g, '  ');
        if (stripped === '') {
          out.push(`  ${th.gray('│')}`);
          continue;
        }
        // soft-wrap long code lines at the box width
        let rest = stripped;
        while (visibleWidth(rest) > cw) {
          let cut = '';
          let w = 0;
          let k = 0;
          while (k < rest.length) {
            const ch = rest[k];
            const cwCh = visibleWidth(ch);
            if (w + cwCh > cw) break;
            cut += ch;
            w += cwCh;
            k++;
          }
          out.push(`  ${th.gray('│')} ${cut}`);
          rest = rest.slice(k);
        }
        out.push(`  ${th.gray('│')} ${rest}`);
      }
      out.push(`  ${th.gray(`╰─${hasClose ? '' : ' …'}`)}`);
      if (hasClose) i = j + 1;
      else i = lines.length;
      continue;
    }

    if (line.trim() === '') {
      blank();
      i++;
      continue;
    }

    // horizontal rule
    if (/^ {0,3}([-*_])\s*(\1\s*){2,}$/.test(line)) {
      blank();
      out.push(th.gray('─'.repeat(Math.min(width, 60))));
      i++;
      continue;
    }

    // heading
    const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      blank();
      const level = h[1].length;
      const content = renderInline(h[2], th);
      const styled = level === 1 ? th.bold(th.brightCyan(content)) : level === 2 ? th.bold(th.brightCyan(content)) : th.bold(content);
      out.push(...wrapText(styled, width, { prefix: level <= 2 ? `${th.brightCyan('▌ ')}` : '  ' }));
      if (level <= 2) out.push('');
      i++;
      continue;
    }

    // table (header row + separator)
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const rows: string[][] = [splitTableRow(line)];
      let j = i + 2;
      while (j < lines.length && lines[j].includes('|') && lines[j].trim() !== '' && !/^\s*(`{3,}|~{3,})/.test(lines[j])) {
        rows.push(splitTableRow(lines[j]));
        j++;
      }
      blank();
      out.push(...renderTable(rows, th, width));
      i = j;
      continue;
    }

    // blockquote
    if (/^\s*>/.test(line)) {
      const quote: string[] = [];
      let j = i;
      while (j < lines.length && /^\s*>/.test(lines[j])) {
        quote.push(lines[j].replace(/^\s*>\s?/, ''));
        j++;
      }
      blank();
      const content = quote.map((q) => renderInline(q, th)).join('\n');
      const styled = th.italic(content);
      out.push(...wrapText(styled, width, { prefix: `${th.gray('│ ')}` }));
      i = j;
      continue;
    }

    // list item
    const li = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/.exec(line);
    if (li) {
      const indent = Math.floor(li[1].replace(/\t/g, '  ').length / 2);
      let marker = li[2];
      let content = li[3];
      const pad = '  '.repeat(Math.min(indent, 6));
      if (/^[-*+]$/.test(marker)) {
        const task = /^\[([ xX])\]\s+(.*)$/.exec(content);
        if (task) {
          marker = task[1].toLowerCase() === 'x' ? '☑' : '☐';
          content = task[2];
        } else {
          marker = indent === 0 ? '•' : indent === 1 ? '◦' : '▪';
        }
      }
      const prefix = `${pad}${marker} `;
      const hanging = `${pad}${' '.repeat(marker.length + 1)}`;
      out.push(...wrapText(renderInline(content, th), width, { firstPrefix: prefix, prefix: hanging }));
      // nested continuation lines directly after a list item are attached; simple handling is enough
      i++;
      continue;
    }

    // paragraph: gather consecutive plain lines
    const para: string[] = [line.trim()];
    let j = i + 1;
    while (j < lines.length) {
      const nxt = lines[j];
      if (nxt.trim() === '') break;
      if (/^\s*(`{3,}|~{3,})/.test(nxt)) break;
      if (/^#{1,6}\s+/.test(nxt)) break;
      if (/^\s*>/.test(nxt)) break;
      if (/^\s*([-*+]|\d{1,3}[.)])\s+/.test(nxt)) break;
      if (/^ {0,3}([-*_])\s*(\1\s*){2,}$/.test(nxt)) break;
      if (nxt.includes('|') && j + 1 < lines.length && isTableSeparator(lines[j + 1])) break;
      para.push(nxt.trim());
      j++;
    }
    out.push(...wrapText(renderInline(smartJoin(para), th), width));
    i = j;
  }

  // trim leading/trailing blank lines
  while (out.length && out[0] === '') out.shift();
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.length ? out : [''];
}

export function renderMarkdownString(text: string, opts: MarkdownOptions = {}): string {
  return renderMarkdown(text, opts).join('\n');
}
