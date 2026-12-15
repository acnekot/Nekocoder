/**
 * Entry-point hard truncation (§6.1):
 *  - read_file: <= 800 lines / 40KB per call (tools page with start_line)
 *  - run_shell: output > 200 lines keeps head 60 + tail 100, full log on disk
 *  - shrinkToTokenBudget: last-resort Overflow Guard truncation
 */
import { estimateTextTokens } from './tokens.ts';

export const READ_MAX_LINES = 800;
export const READ_MAX_BYTES = 40 * 1024;
export const SHELL_MAX_LINES = 200;
export const SHELL_HEAD_LINES = 60;
export const SHELL_TAIL_LINES = 100;

function splitContentLines(text: string): string[] {
  if (text === '') return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export interface ReadTruncateResult {
  text: string;
  truncated: boolean;
  totalLines: number;
  returnedLines: number;
}

/** Truncate file content to at most maxLines lines and maxBytes UTF-8 bytes. */
export function truncateReadOutput(
  text: string,
  opts?: { maxLines?: number; maxBytes?: number },
): ReadTruncateResult {
  const maxLines = opts?.maxLines ?? READ_MAX_LINES;
  const maxBytes = opts?.maxBytes ?? READ_MAX_BYTES;
  const lines = splitContentLines(text);
  const totalLines = lines.length;
  const kept: string[] = [];
  let bytes = 0;
  let truncated = false;

  for (let i = 0; i < lines.length; i++) {
    if (i >= maxLines) {
      truncated = true;
      break;
    }
    const lineBytes = Buffer.byteLength(lines[i], 'utf8') + (kept.length > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) {
      if (kept.length === 0) {
        // A single line larger than the budget: cut it mid-line.
        const buf = Buffer.from(lines[i], 'utf8').subarray(0, maxBytes);
        kept.push(buf.toString('utf8'));
      }
      truncated = true;
      break;
    }
    kept.push(lines[i]);
    bytes += lineBytes;
  }

  return { text: kept.join('\n'), truncated, totalLines, returnedLines: kept.length };
}

export interface ShellTruncateResult {
  text: string;
  truncated: boolean;
  totalLines: number;
  keptHead: number;
  keptTail: number;
  omitted: number;
}

/** > maxLines keeps head 60 + notice + tail 100. */
export function truncateShellOutput(
  output: string,
  opts?: { maxLines?: number; headLines?: number; tailLines?: number },
): ShellTruncateResult {
  const maxLines = opts?.maxLines ?? SHELL_MAX_LINES;
  const headLines = opts?.headLines ?? SHELL_HEAD_LINES;
  const tailLines = opts?.tailLines ?? SHELL_TAIL_LINES;
  const normalized = output.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  // Drop a single trailing empty element caused by a final newline.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const totalLines = lines.length;

  if (totalLines <= maxLines) {
    return { text: lines.join('\n'), truncated: false, totalLines, keptHead: totalLines, keptTail: 0, omitted: 0 };
  }
  const head = lines.slice(0, headLines);
  const tail = lines.slice(totalLines - tailLines);
  const omitted = totalLines - headLines - tailLines;
  return {
    text: [...head, `... [${omitted} lines omitted] ...`, ...tail].join('\n'),
    truncated: true,
    totalLines,
    keptHead: headLines,
    keptTail: tailLines,
    omitted,
  };
}

/** Overflow guard: shrink a text to roughly fit within maxTokens (keeps head + tail). */
export function shrinkToTokenBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return '[output omitted: no context budget left]';
  if (estimateTextTokens(text) <= maxTokens) return text;
  const maxChars = Math.max(40, Math.floor(maxTokens * 3.2));
  if (text.length <= maxChars) return text;
  const headLen = Math.floor(maxChars * 0.65);
  const tailLen = Math.max(0, maxChars - headLen);
  const head = text.slice(0, headLen);
  const tail = tailLen > 0 ? text.slice(text.length - tailLen) : '';
  return `${head}\n... [truncated to fit context budget: ${text.length - headLen - tailLen} chars omitted] ...\n${tail}`;
}
