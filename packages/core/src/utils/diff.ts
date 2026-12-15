/**
 * Minimal unified-diff generator (no dependencies).
 */

export interface DiffOptions {
  fileName?: string;
  context?: number;
}

export interface DiffStats {
  additions: number;
  deletions: number;
}

interface Op {
  type: 'equal' | 'delete' | 'insert';
  line: string;
}

function splitLines(text: string): string[] {
  if (text === '') return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Compute an edit script between two arrays of lines. */
function diffLines(a: string[], b: string[]): Op[] {
  // Trim common prefix / suffix first.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const ops: Op[] = [];
  for (let i = 0; i < start; i++) ops.push({ type: 'equal', line: a[i] });

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  if (midA.length === 0) {
    for (const line of midB) ops.push({ type: 'insert', line });
  } else if (midB.length === 0) {
    for (const line of midA) ops.push({ type: 'delete', line });
  } else if (midA.length * midB.length <= 4_000_000) {
    // Classic LCS dynamic programming.
    const n = midA.length;
    const m = midB.length;
    const dp = new Uint32Array((n + 1) * (m + 1));
    const w = m + 1;
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) dp[i * w + j] = dp[(i + 1) * w + j + 1] + 1;
        else dp[i * w + j] = Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ type: 'equal', line: midA[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
        ops.push({ type: 'delete', line: midA[i] });
        i++;
      } else {
        ops.push({ type: 'insert', line: midB[j] });
        j++;
      }
    }
    while (i < n) ops.push({ type: 'delete', line: midA[i++] });
    while (j < m) ops.push({ type: 'insert', line: midB[j++] });
  } else {
    // Too large for the DP table: emit a single replace block.
    for (const line of midA) ops.push({ type: 'delete', line });
    for (const line of midB) ops.push({ type: 'insert', line });
  }

  for (let i = endA; i < a.length; i++) ops.push({ type: 'equal', line: a[i] });
  return ops;
}

/**
 * Create a unified diff between `oldText` (null for a brand new file) and
 * `newText` (null for a deleted file). Returns '' when there is no change.
 */
export function createUnifiedDiff(oldText: string | null, newText: string | null, opts: DiffOptions = {}): string {
  const fileName = opts.fileName ?? 'file';
  const context = opts.context ?? 3;
  const a = oldText === null ? [] : splitLines(oldText);
  const b = newText === null ? [] : splitLines(newText);
  const ops = diffLines(a, b);
  if (!ops.some((o) => o.type !== 'equal')) return '';

  // Locate change positions.
  const changed: number[] = [];
  for (let i = 0; i < ops.length; i++) if (ops[i].type !== 'equal') changed.push(i);

  // Build hunk ranges.
  interface Hunk { start: number; end: number }
  const hunks: Hunk[] = [];
  for (const idx of changed) {
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length, idx + context + 1);
    const last = hunks[hunks.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else hunks.push({ start, end });
  }

  // Line numbers before each op.
  const oldBefore = new Array<number>(ops.length + 1);
  const newBefore = new Array<number>(ops.length + 1);
  oldBefore[0] = 1;
  newBefore[0] = 1;
  for (let i = 0; i < ops.length; i++) {
    oldBefore[i + 1] = oldBefore[i] + (ops[i].type !== 'insert' ? 1 : 0);
    newBefore[i + 1] = newBefore[i] + (ops[i].type !== 'delete' ? 1 : 0);
  }

  const out: string[] = [];
  out.push(oldText === null ? '--- /dev/null' : `--- a/${fileName}`);
  out.push(newText === null ? '+++ /dev/null' : `+++ b/${fileName}`);

  for (const h of hunks) {
    const slice = ops.slice(h.start, h.end);
    const oldCount = slice.filter((o) => o.type !== 'insert').length;
    const newCount = slice.filter((o) => o.type !== 'delete').length;
    const oldStart = oldCount === 0 ? oldBefore[h.start] - 1 : oldBefore[h.start];
    const newStart = newCount === 0 ? newBefore[h.start] - 1 : newBefore[h.start];
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const o of slice) {
      if (o.type === 'equal') out.push(` ${o.line}`);
      else if (o.type === 'delete') out.push(`-${o.line}`);
      else out.push(`+${o.line}`);
    }
  }
  return out.join('\n');
}

/** Count added / removed lines in a unified diff produced by createUnifiedDiff. */
export function diffStats(diff: string): DiffStats {
  let additions = 0;
  let deletions = 0;
  if (!diff) return { additions, deletions };
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue;
    if (line.startsWith('+')) additions++;
    else if (line.startsWith('-')) deletions++;
  }
  return { additions, deletions };
}
