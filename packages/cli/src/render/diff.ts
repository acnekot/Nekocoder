/**
 * Colored unified diff rendering for tool previews and approval prompts.
 */
import { plainTheme, truncateToWidth, type Theme } from '../theme.ts';

export interface DiffRenderOptions {
  theme?: Theme;
  /** maximum number of diff lines to render (default 80) */
  maxLines?: number;
  /** truncate each line to this many visible columns */
  width?: number;
  /** include the --- / +++ file header lines (default false — callers usually show a summary instead) */
  showFileHeaders?: boolean;
}

/** Render a unified diff string into styled lines. */
export function renderDiffLines(diff: string, opts: DiffRenderOptions = {}): string[] {
  const th = opts.theme ?? plainTheme;
  const maxLines = opts.maxLines ?? 80;
  const raw = diff.replace(/\r\n/g, '\n').split('\n');
  while (raw.length && raw[raw.length - 1] === '') raw.pop();
  const out: string[] = [];
  let shown = 0;
  let skipped = 0;
  let headerLinesSeen = 0;
  for (const line of raw) {
    const isFileHeader = line.startsWith('--- ') || line.startsWith('+++ ');
    if (isFileHeader && !opts.showFileHeaders) {
      headerLinesSeen++;
      continue;
    }
    if (shown >= maxLines) {
      skipped++;
      continue;
    }
    shown++;
    let styled: string;
    if (isFileHeader) styled = th.bold(line);
    else if (line.startsWith('@@')) styled = th.cyan(line);
    else if (line.startsWith('+')) styled = th.green(line);
    else if (line.startsWith('-')) styled = th.red(line);
    else if (line.startsWith('\\')) styled = th.gray(th.italic(line));
    else styled = th.gray(line);
    out.push(opts.width && opts.width > 4 ? truncateToWidth(styled, opts.width) : styled);
  }
  if (out.length === 0 && headerLinesSeen > 0) {
    out.push(th.gray('(empty diff)'));
  }
  if (skipped > 0) out.push(th.gray(`… (${skipped} more diff line${skipped === 1 ? '' : 's'})`));
  return out;
}

export function renderDiff(diff: string, opts: DiffRenderOptions = {}): string {
  return renderDiffLines(diff, opts).join('\n');
}
