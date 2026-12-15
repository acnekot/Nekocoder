/**
 * Unified-diff parsing and hunk-level filtering for task review / partial merge.
 *
 * Hunk identity: file path + original start line + hash of the hunk body, so a
 * hunk keeps the same key even when earlier hunks in the same file are rejected.
 */
import crypto from 'node:crypto';
import type { HunkRef, TaskFileStat } from '../types.ts';

export interface PatchHunk {
  /** raw hunk header line, e.g. "@@ -12,6 +12,7 @@ function foo()" */
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** raw hunk body lines (each still carries its ' ', '+', '-' or '\\' prefix) */
  lines: string[];
  key: string;
  additions: number;
  deletions: number;
}

export interface PatchFile {
  oldPath: string;
  newPath: string;
  /** path used for display / matching (newPath unless the file was deleted) */
  path: string;
  /** raw header lines (diff --git, index, mode, ---, +++) */
  header: string[];
  hunks: PatchHunk[];
  additions: number;
  deletions: number;
  newFile: boolean;
  deletedFile: boolean;
  binary: boolean;
}

export interface ParsedPatch {
  files: PatchFile[];
  additions: number;
  deletions: number;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

function stripDiffPrefix(p: string): string {
  const s = p.trim().replace(/^"|"$/g, '');
  if (s === '/dev/null') return s;
  return s.replace(/^[ab]\//, '');
}

function hunkKey(filePath: string, oldStart: number, lines: string[]): string {
  const hash = crypto.createHash('sha1').update(`${filePath}\0${oldStart}\0${lines.join('\n')}`).digest('hex').slice(0, 10);
  return `${filePath}#${oldStart}#${hash}`;
}

/** Parse a git / unified diff into files and hunks. Returns an empty result for empty / non-diff input. */
export function parsePatch(patchText: string): ParsedPatch {
  const files: PatchFile[] = [];
  if (!patchText || !patchText.trim()) return { files, additions: 0, deletions: 0 };
  const rawLines = patchText.replace(/\r\n/g, '\n').split('\n');
  while (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop();

  let cur: PatchFile | null = null;
  let curHunk: PatchHunk | null = null;
  let sawHunkInFile = false;

  const finishHunk = (): void => {
    if (cur && curHunk) {
      curHunk.key = hunkKey(cur.path, curHunk.oldStart, curHunk.lines);
      cur.hunks.push(curHunk);
      cur.additions += curHunk.additions;
      cur.deletions += curHunk.deletions;
    }
    curHunk = null;
  };
  const finishFile = (): void => {
    finishHunk();
    if (cur) {
      if (!cur.path) cur.path = cur.newPath && cur.newPath !== '/dev/null' ? cur.newPath : cur.oldPath;
      if (cur.deletedFile) cur.path = cur.oldPath;
      files.push(cur);
    }
    cur = null;
    sawHunkInFile = false;
  };
  const newFile = (): PatchFile => ({
    oldPath: '',
    newPath: '',
    path: '',
    header: [],
    hunks: [],
    additions: 0,
    deletions: 0,
    newFile: false,
    deletedFile: false,
    binary: false,
  });

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (line.startsWith('diff --git ')) {
      finishFile();
      cur = newFile();
      cur.header.push(line);
      const m = /^diff --git (?:"?([ab]\/[^"]+)"?) (?:"?([ab]\/[^"]+)"?)$/.exec(line);
      if (m) {
        cur.oldPath = stripDiffPrefix(m[1]);
        cur.newPath = stripDiffPrefix(m[2]);
        cur.path = cur.newPath;
      }
      continue;
    }
    if (curHunk) {
      const isHunkBody = line.startsWith(' ') || line.startsWith('+') || line.startsWith('-') || line.startsWith('\\') || line === '';
      if (!isHunkBody) {
        finishHunk();
      } else {
        // An empty line inside a hunk body is a context line whose trailing space was stripped.
        const bodyLine = line === '' ? ' ' : line;
        if (curHunk.header) {
          curHunk.lines.push(bodyLine);
          if (bodyLine.startsWith('+')) curHunk.additions++;
          else if (bodyLine.startsWith('-')) curHunk.deletions++;
        }
        continue;
      }
    }
    if (line.startsWith('@@')) {
      const m = HUNK_RE.exec(line);
      if (!m) {
        // Not a valid hunk header — treat as header noise.
        if (cur) cur.header.push(line);
        continue;
      }
      if (!cur) {
        cur = newFile();
      }
      curHunk = {
        header: line,
        oldStart: Number(m[1]),
        oldLines: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newLines: m[4] === undefined ? 1 : Number(m[4]),
        lines: [],
        key: '',
        additions: 0,
        deletions: 0,
      };
      sawHunkInFile = true;
      continue;
    }
    // Between files / before the first hunk: header lines.
    if (!cur && (line.startsWith('--- ') || line.startsWith('+++ '))) {
      cur = newFile();
    }
    if (!cur) {
      // Plain unified diff or preamble noise — ignore.
      continue;
    }
    cur.header.push(line);
    if (line.startsWith('new file mode')) cur.newFile = true;
    else if (line.startsWith('deleted file mode')) cur.deletedFile = true;
    else if (line.startsWith('rename from ')) cur.oldPath = line.slice('rename from '.length).trim();
    else if (line.startsWith('rename to ')) cur.newPath = line.slice('rename to '.length).trim();
    else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) cur.binary = true;
    else if (line.startsWith('--- ')) {
      const p = stripDiffPrefix(line.slice(4).split('\t')[0]);
      if (p === '/dev/null') cur.newFile = true;
      else cur.oldPath = p;
    } else if (line.startsWith('+++ ')) {
      const p = stripDiffPrefix(line.slice(4).split('\t')[0]);
      if (p === '/dev/null') cur.deletedFile = true;
      else cur.newPath = p;
    }
    if (cur.oldPath || cur.newPath) {
      cur.path = cur.deletedFile ? cur.oldPath : cur.newPath || cur.oldPath;
    }
  }
  finishFile();
  // Drop truncated file entries that never carried any path or hunk.
  const meaningful = files.filter(
    (f) =>
      f.path &&
      (f.hunks.length > 0 ||
        f.binary ||
        f.newFile ||
        f.deletedFile ||
        sawHunkInFile ||
        f.header.some((l) => /^(old mode|new mode|rename from|rename to|similarity index|copy from|copy to)/.test(l))),
  );
  // A binary file or pure mode change has no hunks: synthesize a single file-level pseudo hunk so
  // review UI can accept/reject it and `filterPatch` can keep or drop the whole entry.
  for (const f of meaningful) {
    if (f.hunks.length === 0) {
      const body = f.header.filter((l) => !l.startsWith('diff --git '));
      const h: PatchHunk = {
        header: f.binary ? `@@ binary ${f.path} @@` : `@@ file ${f.path} @@`,
        oldStart: 0,
        oldLines: 0,
        newStart: 0,
        newLines: 0,
        lines: body,
        key: '',
        additions: 0,
        deletions: 0,
      };
      h.key = hunkKey(f.path, 0, body);
      f.hunks.push(h);
      f.binary = f.binary || false;
    }
  }
  let additions = 0;
  let deletions = 0;
  for (const f of meaningful) {
    additions += f.additions;
    deletions += f.deletions;
  }
  return { files: meaningful, additions, deletions };
}

/** HunkRef describing a parsed hunk. */
export function hunkRefOf(file: PatchFile, hunk: PatchHunk): HunkRef {
  return { file: file.path, hunk: hunk.header, key: hunk.key };
}

function refMatches(ref: HunkRef | string, file: PatchFile, hunk: PatchHunk): boolean {
  if (typeof ref === 'string') {
    return ref === hunk.key || (ref === file.path && hunk.oldStart === 0);
  }
  if (ref.key && ref.key === hunk.key) return true;
  if (ref.file !== file.path) return false;
  if (ref.hunk && (ref.hunk === hunk.header || ref.hunk === hunk.header.split(' @@')[0] + ' @@')) return true;
  return false;
}

export interface PatchDecision {
  accepted: HunkRef[];
  rejected: HunkRef[];
}

/**
 * Rebuild a patch keeping only hunks that are NOT rejected. With no rejections
 * the full patch is returned unchanged (byte-for-byte). Files whose hunks are
 * all rejected are dropped completely.
 */
export function filterPatch(patchText: string, decision?: PatchDecision | null): string {
  const rejected = decision?.rejected ?? [];
  if (!rejected.length) return patchText;
  const parsed = parsePatch(patchText);
  const out: string[] = [];
  for (const file of parsed.files) {
    const kept = file.hunks.filter((h) => !rejected.some((r) => refMatches(r, file, h)));
    if (kept.length === 0) continue;
    if (kept.length === file.hunks.length) {
      // Unchanged file block: reproduce headers + all raw hunks.
      out.push(...file.header, ...file.hunks.flatMap((h) => [h.header, ...h.lines]));
      continue;
    }
    if (file.newFile || file.deletedFile || file.binary) {
      // New/deleted/binary files cannot be applied partially: keep the whole entry.
      out.push(...file.header, ...file.hunks.flatMap((h) => [h.header, ...h.lines]));
      continue;
    }
    out.push(...file.header, ...kept.flatMap((h) => [h.header, ...h.lines]));
  }
  return out.length ? out.join('\n') + '\n' : '';
}

/** File list + per-file stats for a patch (used by review UI / task_diff). */
export function patchFileStats(patchText: string, decision?: PatchDecision | null): TaskFileStat[] {
  const parsed = parsePatch(patchText);
  return parsed.files.map((f) => {
    const rejectedRefs = decision?.rejected ?? [];
    const allRejected = f.hunks.length > 0 && f.hunks.every((h) => rejectedRefs.some((r) => refMatches(r, f, h)));
    const anyRejected = f.hunks.some((h) => rejectedRefs.some((r) => refMatches(r, f, h)));
    return {
      path: f.path,
      additions: f.additions,
      deletions: f.deletions,
      status: allRejected ? 'rejected' : anyRejected ? 'undecided' : 'undecided',
    };
  });
}

/** Extract file paths from `git apply --check` stderr when a dry-run conflicts. */
export function conflictedFilesFromError(stderr: string, patchText: string): string[] {
  const files = new Set<string>();
  for (const line of stderr.split(/\r?\n/)) {
    let m = /^error: patch failed: (.+?):\d+/.exec(line.trim());
    if (m) {
      files.add(m[1]);
      continue;
    }
    m = /^error: (.+?): (?:patch does not apply|already exists|No such file or directory)/.exec(line.trim());
    if (m) {
      files.add(m[1]);
      continue;
    }
    m = /Applied patch to '(.+?)' with conflicts/.exec(line);
    if (m) files.add(m[1]);
  }
  if (files.size === 0) {
    for (const f of parsePatch(patchText).files) files.add(f.path);
  }
  return [...files];
}

/** True when a ref list mentions the given hunk key / header. */
export function hunkInRefs(refs: HunkRef[] | undefined, filePath: string, hunk: PatchHunk): boolean {
  if (!refs) return false;
  return refs.some((r) => (r.key ? r.key === hunk.key : r.file === filePath && (r.hunk === hunk.header || r.hunk === hunk.header.split(' @@')[0] + ' @@')));
}
