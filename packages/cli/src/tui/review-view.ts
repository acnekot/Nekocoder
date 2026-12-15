/**
 * PR-style review view (Ctrl+R / /review): file list + colored diff + report.
 *   j/k hunk (or file) · n/p file · Tab switch focus · a/x accept/reject · c comment
 *   s save decision · r request changes · m merge · i interdiff · Esc back
 *   conflicted: f follow mainline · y apply manually · d abandon
 */
import {
  TaskStore,
  formatUsd,
  hunkInRefs,
  hunkRefOf,
  parsePatch,
  type HunkRef,
  type PatchFile,
  type PatchHunk,
  type ParsedPatch,
  type TaskInfo,
  type TaskRecord,
} from '@nekocoder/core';
import { truncateToWidth, visibleWidth } from '../theme.ts';
import { LineEditor } from './line-editor.ts';
import { stateBadge, wrapPlain, type TaskView, type TaskViewHost, type ViewInputState } from './task-views.ts';
import type { KeyEvent } from './keys.ts';

const COLLAPSE_LINES = 2000;

interface DiffRow {
  text: string;
  hunkIndex: number | null;
}

function shortHeader(header: string): string {
  const idx = header.indexOf(' @@');
  if (idx <= 0) return header;
  const second = header.indexOf(' @@', idx + 3);
  return second > 0 ? header.slice(0, second + 3) : header;
}

export class ReviewView implements TaskView {
  readonly kind = 'review' as const;
  private host: TaskViewHost;
  private id: string;
  private patchText = '';
  private parsed: ParsedPatch = { files: [], additions: 0, deletions: 0 };
  private interText = '';
  private interParsed: ParsedPatch | null = null;
  private interLoaded = false;
  private interError = '';
  private showInter = false;
  private record: TaskRecord | null = null;
  private accepted: HunkRef[] = [];
  private rejected: HunkRef[] = [];
  private fileSel = 0;
  private hunkSel = 0;
  private focus: 'files' | 'diff' = 'diff';
  private diffScroll = 0;
  private ensureVisible = true;
  private expandedFiles = new Set<string>();
  private commenting: { editor: LineEditor; file: string; hunk?: string; line?: number } | null = null;
  private flash = '';
  private flashLevel: 'info' | 'warn' | 'error' = 'info';
  private dirty = false;
  private busy = false;

  constructor(host: TaskViewHost, id: string) {
    this.host = host;
    this.id = id;
  }

  static async create(host: TaskViewHost, id: string): Promise<ReviewView> {
    const view = new ReviewView(host, id);
    await view.load();
    return view;
  }

  private get manager() {
    return this.host.manager;
  }

  title(): string {
    try {
      const info = this.manager.getInfo(this.id);
      return `审阅 ${this.id} · ${info.title}`;
    } catch {
      return `审阅 ${this.id}`;
    }
  }

  taskId(): string | null {
    return this.id;
  }

  private async load(): Promise<void> {
    const info = this.manager.getInfo(this.id); // throws if unknown task
    const res = await this.manager.getDiff(this.id);
    this.patchText = res.patch ?? '';
    this.parsed = parsePatch(this.patchText);
    this.record = this.loadRecord();
    const decision = this.record?.decisions[this.record.decisions.length - 1];
    this.accepted = decision ? decision.accepted.map((r) => ({ ...r })) : [];
    this.rejected = decision ? decision.rejected.map((r) => ({ ...r })) : [];
    this.showInter = info.round > 1;
    if (this.showInter) await this.loadInter();
    this.clamp();
  }

  private loadRecord(): TaskRecord | null {
    try {
      return TaskStore.find(this.manager.configDir, this.id)?.record ?? null;
    } catch {
      return null;
    }
  }

  private async loadInter(): Promise<void> {
    if (this.interLoaded) return;
    this.interLoaded = true;
    try {
      const res = await this.manager.getDiff(this.id, { interdiff: true });
      this.interText = res.patch ?? '';
      this.interParsed = parsePatch(this.interText);
      this.interError = res.error ?? '';
    } catch (e) {
      this.interError = (e as Error)?.message ?? String(e);
      this.interParsed = { files: [], additions: 0, deletions: 0 };
    }
  }

  private info(): TaskInfo | null {
    try {
      return this.manager.getInfo(this.id);
    } catch {
      return null;
    }
  }

  private files(): PatchFile[] {
    if (this.showInter) return this.interParsed?.files ?? [];
    return this.parsed.files;
  }

  private curFile(): PatchFile | null {
    const fs = this.files();
    return fs[this.fileSel] ?? null;
  }

  private curHunk(): PatchHunk | null {
    const f = this.curFile();
    return f?.hunks[this.hunkSel] ?? null;
  }

  private clamp(): void {
    const fs = this.files();
    if (this.fileSel >= fs.length) this.fileSel = Math.max(0, fs.length - 1);
    if (this.fileSel < 0) this.fileSel = 0;
    const hunks = this.curFile()?.hunks ?? [];
    if (this.hunkSel >= hunks.length) this.hunkSel = Math.max(0, hunks.length - 1);
    if (this.hunkSel < 0) this.hunkSel = 0;
  }

  private setFlash(text: string, level: 'info' | 'warn' | 'error' = 'info'): void {
    this.flash = text;
    this.flashLevel = level;
  }

  private maybeSave(): void {
    if (!this.dirty) return;
    const info = this.info();
    if (!info) return;
    if (info.state !== 'review' && info.state !== 'conflicted') {
      this.dirty = false;
      return;
    }
    try {
      this.manager.saveDecision(this.id, this.accepted, this.rejected);
      this.record = this.loadRecord();
      this.dirty = false;
    } catch (e) {
      this.setFlash(`保存决定失败: ${(e as Error)?.message ?? String(e)}`, 'error');
    }
  }

  dispose(): void {
    this.maybeSave();
  }

  private setHunk(file: PatchFile, hunk: PatchHunk, status: 'accept' | 'reject' | 'none'): void {
    this.accepted = this.accepted.filter((r) => !hunkInRefs([r], file.path, hunk));
    this.rejected = this.rejected.filter((r) => !hunkInRefs([r], file.path, hunk));
    if (status === 'accept') this.accepted.push(hunkRefOf(file, hunk));
    else if (status === 'reject') this.rejected.push(hunkRefOf(file, hunk));
  }

  private toggle(status: 'accept' | 'reject'): void {
    if (this.showInter) {
      this.setFlash('interdiff 只读：按 i 切回累计 diff 后再接受/拒绝', 'warn');
      this.host.paint();
      return;
    }
    const f = this.curFile();
    if (!f) return;
    const hunks = f.hunks;
    if (!hunks.length) return;
    if (this.focus === 'files') {
      const all = status === 'accept' ? hunks.every((h) => hunkInRefs(this.accepted, f.path, h)) : hunks.every((h) => hunkInRefs(this.rejected, f.path, h));
      for (const h of hunks) this.setHunk(f, h, all ? 'none' : status);
      this.setFlash(`${f.path}: ${all ? '已清除决定' : status === 'accept' ? '整个文件接受' : '整个文件拒绝'}`);
    } else {
      const h = this.curHunk();
      if (!h) return;
      const already = status === 'accept' ? hunkInRefs(this.accepted, f.path, h) : hunkInRefs(this.rejected, f.path, h);
      this.setHunk(f, h, already ? 'none' : status);
      this.setFlash(`${f.path} ${shortHeader(h.header)}: ${already ? '未定' : status === 'accept' ? '接受' : '拒绝'}`);
    }
    this.dirty = true;
    this.host.paint();
  }

  private move(delta: number): void {
    const fs = this.files();
    if (!fs.length) return;
    if (this.focus === 'files') {
      this.fileSel = Math.max(0, Math.min(fs.length - 1, this.fileSel + delta));
      this.hunkSel = 0;
      this.diffScroll = 0;
    } else {
      const hunks = fs[this.fileSel]?.hunks ?? [];
      if (!hunks.length) return;
      this.hunkSel = Math.max(0, Math.min(hunks.length - 1, this.hunkSel + delta));
    }
    this.ensureVisible = true;
    this.host.paint();
  }

  private switchFile(delta: number): void {
    const fs = this.files();
    if (!fs.length) return;
    this.fileSel = (this.fileSel + delta + fs.length) % fs.length;
    this.hunkSel = 0;
    this.diffScroll = 0;
    this.ensureVisible = true;
    this.host.paint();
  }

  private startComment(): void {
    const f = this.curFile();
    if (!f) return;
    const h = this.focus === 'diff' && !this.showInter ? this.curHunk() : null;
    const line = h && h.oldStart > 0 ? h.oldStart : undefined;
    this.commenting = {
      editor: new LineEditor(),
      file: f.path,
      ...(h ? { hunk: h.header } : {}),
      ...(line !== undefined ? { line } : {}),
    };
    this.flash = '';
    this.host.paint();
  }

  private async submitComment(): Promise<void> {
    const c = this.commenting;
    if (!c) return;
    const body = c.editor.text.trim();
    this.commenting = null;
    if (!body) {
      this.host.paint();
      return;
    }
    try {
      const msg = await this.manager.addComment(this.id, {
        file: c.file,
        body,
        ...(c.hunk ? { hunk: c.hunk } : {}),
        ...(c.line !== undefined ? { line: c.line } : {}),
      });
      this.record = this.loadRecord();
      this.setFlash(msg);
    } catch (e) {
      this.setFlash(`评论失败: ${(e as Error)?.message ?? String(e)}`, 'error');
    }
    this.host.paint();
  }

  private async requestChanges(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.maybeSave();
      this.record = this.loadRecord();
      const unresolved = (this.record?.comments ?? []).some((c) => !c.outdated);
      if (!unresolved && !this.rejected.length) {
        this.setFlash('没有未解决的评论或被拒绝的 hunk：先按 c 评论或按 x 拒绝至少一个 hunk，再按 r 要求修改', 'warn');
        return;
      }
      const msg = await this.manager.requestChanges(this.id, { rejected: this.rejected });
      this.host.notice(msg, 'info');
      this.host.close();
    } catch (e) {
      this.setFlash(`要求修改失败: ${(e as Error)?.message ?? String(e)}`, 'error');
    } finally {
      this.busy = false;
      this.host.paint();
    }
  }

  private async merge(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.maybeSave();
      const res = await this.manager.mergeTask(this.id, { accepted: this.accepted, rejected: this.rejected });
      if (res.ok) {
        this.host.notice(`已合并任务 ${this.id}${res.files && res.files.length ? `（${res.files.length} 个文件: ${res.files.join(', ')}）` : ''}`, 'info');
        this.host.close();
        return;
      }
      if (res.conflicted) {
        this.record = this.loadRecord();
        this.setFlash(`合并冲突: ${(res.conflictFiles ?? []).join(', ') || res.error || ''}（f 跟进主线 · y 手动应用 · d 放弃）`, 'error');
      } else {
        this.setFlash(`合并失败: ${res.error ?? res.state}`, 'error');
      }
    } catch (e) {
      this.setFlash(`合并失败: ${(e as Error)?.message ?? String(e)}`, 'error');
    } finally {
      this.busy = false;
      this.host.paint();
    }
  }

  private async followMainline(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const msg = await this.manager.followMainline(this.id);
      this.host.notice(`任务 ${this.id}: ${msg}`, 'info');
      this.host.close();
    } catch (e) {
      this.setFlash(`跟进主线失败: ${(e as Error)?.message ?? String(e)}`, 'error');
    } finally {
      this.busy = false;
      this.host.paint();
    }
  }

  private manualApply(): void {
    this.host.confirm(
      [
        '将把冲突补丁以冲突标记的形式应用到主工作区（会修改主工作区文件，需要你手动解决冲突）。',
        '确定继续吗？',
      ],
      () => {
        void (async () => {
          if (this.busy) return;
          this.busy = true;
          try {
            const res = await this.manager.applyToMainManually(this.id);
            if (res.ok) {
              if (res.conflict) {
                this.record = this.loadRecord();
                this.setFlash(`已把含冲突标记的补丁应用到主工作区（${res.files.join(', ')}），请手动解决后 /reject ${this.id}`, 'warn');
              } else {
                this.host.notice(`已应用并合并任务 ${this.id}`, 'info');
                this.host.close();
              }
            } else {
              this.setFlash(`应用失败: ${res.error ?? ''}`, 'error');
            }
          } catch (e) {
            this.setFlash(`应用失败: ${(e as Error)?.message ?? String(e)}`, 'error');
          } finally {
            this.busy = false;
            this.host.paint();
          }
        })();
      },
    );
  }

  private reject(): void {
    this.host.confirm(`放弃任务 ${this.id} 并清理它的 worktree？`, () => {
      void (async () => {
        try {
          const msg = await this.manager.rejectTask(this.id);
          this.host.notice(msg, 'info');
          this.host.close();
        } catch (e) {
          this.setFlash(`取消失败: ${(e as Error)?.message ?? String(e)}`, 'error');
          this.host.paint();
        }
      })();
    });
  }

  private async toggleInter(): Promise<void> {
    try {
      if (!this.showInter) {
        await this.loadInter();
        this.showInter = true;
        this.setFlash('本轮 interdiff（只读）');
      } else {
        this.showInter = false;
        this.setFlash('累计 diff');
      }
    } catch (e) {
      this.setFlash(`切换 interdiff 失败: ${(e as Error)?.message ?? String(e)}`, 'error');
    }
    this.fileSel = 0;
    this.hunkSel = 0;
    this.diffScroll = 0;
    this.ensureVisible = true;
    this.host.paint();
  }

  input(): ViewInputState | null {
    const c = this.commenting;
    if (!c) return null;
    const target = c.hunk ? `${c.file} ${shortHeader(c.hunk)}` : c.file;
    return { prompt: `评论 ${target} › `, editor: c.editor, placeholder: '输入评论，Enter 保存 · Esc 取消' };
  }

  clearInput(): boolean {
    if (!this.commenting) return false;
    if (this.commenting.editor.text) {
      this.commenting.editor.clear();
    } else {
      this.commenting = null;
      this.setFlash('已取消评论');
    }
    this.host.paint();
    return true;
  }

  scroll(delta: number): void {
    this.ensureVisible = false;
    this.diffScroll = Math.max(0, this.diffScroll + delta);
    this.host.paint();
  }

  handleKey(key: KeyEvent): void {
    const host = this.host;
    if (this.commenting) {
      if (key.name === 'escape') {
        this.commenting = null;
        this.setFlash('已取消评论');
        host.paint();
        return;
      }
      const act = this.commenting.editor.handleKey(key);
      if (act === 'submit') {
        void this.submitComment();
        return;
      }
      if (act === 'changed' || act === 'history') host.paint();
      return;
    }
    if (key.name === 'escape') {
      this.maybeSave();
      host.close();
      return;
    }
    const ch = key.name === 'char' && key.ch ? key.ch : '';
    if (key.name === 'tab') {
      this.focus = this.focus === 'files' ? 'diff' : 'files';
      this.ensureVisible = true;
      host.paint();
      return;
    }
    if (key.name === 'j' || key.name === 'down' || ch === 'j') {
      this.move(1);
      return;
    }
    if (key.name === 'k' || key.name === 'up' || ch === 'k') {
      this.move(-1);
      return;
    }
    if (ch === 'n') {
      this.switchFile(1);
      return;
    }
    if (ch === 'p') {
      this.switchFile(-1);
      return;
    }
    if (ch === 'a') {
      this.toggle('accept');
      return;
    }
    if (ch === 'x') {
      this.toggle('reject');
      return;
    }
    if (ch === 'c') {
      this.startComment();
      return;
    }
    if (ch === 's') {
      if (!this.dirty) {
        this.setFlash('没有未保存的决定');
      } else {
        this.maybeSave();
        this.setFlash(`决定已保存：接受 ${this.accepted.length} · 拒绝 ${this.rejected.length}`);
      }
      host.paint();
      return;
    }
    if (ch === 'r') {
      void this.requestChanges();
      return;
    }
    if (ch === 'm') {
      void this.merge();
      return;
    }
    if (ch === 'i') {
      void this.toggleInter();
      return;
    }
    if (ch === 'f') {
      const info = this.info();
      if (info?.state === 'conflicted') void this.followMainline();
      else this.setFlash('只有 conflicted 状态的任务可以跟进主线', 'warn');
      host.paint();
      return;
    }
    if (ch === 'y') {
      const info = this.info();
      if (info?.state === 'conflicted') this.manualApply();
      host.paint();
      return;
    }
    if (ch === 'd') {
      const info = this.info();
      if (info?.state === 'conflicted') this.reject();
      host.paint();
      return;
    }
    if (ch === 'z') {
      const f = this.curFile();
      if (f) {
        if (this.expandedFiles.has(f.path)) this.expandedFiles.delete(f.path);
        else this.expandedFiles.add(f.path);
        this.ensureVisible = true;
        host.paint();
      }
      return;
    }
  }

  // ───────────────────────────── rendering ─────────────────────────────

  private fileStatus(file: PatchFile): { glyph: string; color: 'green' | 'red' | 'yellow' | 'none' } {
    const th = this.host.theme;
    if (this.showInter) return { glyph: '·', color: 'none' };
    const hunks = file.hunks;
    if (!hunks.length) return { glyph: '·', color: 'none' };
    const acc = hunks.filter((h) => hunkInRefs(this.accepted, file.path, h)).length;
    const rej = hunks.filter((h) => hunkInRefs(this.rejected, file.path, h)).length;
    if (rej === hunks.length) return { glyph: '✗', color: 'red' };
    if (acc === hunks.length) return { glyph: '✓', color: 'green' };
    if (acc > 0 || rej > 0) return { glyph: '◐', color: 'yellow' };
    void th;
    return { glyph: '·', color: 'none' };
  }

  private buildDiffRows(file: PatchFile, th: TaskViewHost['theme'], rightW: number): { rows: DiffRow[]; hunkRanges: { start: number; end: number }[] } {
    const rows: DiffRow[] = [];
    const hunkRanges: { start: number; end: number }[] = [];
    rows.push({ text: truncateToWidth(`${th.bold(file.path)}  ${th.green(`+${file.additions}`)} ${th.red(`−${file.deletions}`)}${file.binary ? th.dim(' （二进制）') : ''}`, rightW), hunkIndex: null });
    if (file.binary && !file.hunks.length) {
      rows.push({ text: th.dim('（二进制文件，无文本 diff）'), hunkIndex: null });
      return { rows, hunkRanges };
    }
    const totalLines = file.hunks.reduce((a, h) => a + h.lines.length, 0);
    const collapsed = totalLines > COLLAPSE_LINES && !this.expandedFiles.has(file.path);
    if (collapsed) {
      rows.push({ text: th.dim(`（文件超过 ${COLLAPSE_LINES} 行 diff，已折叠；按 z 展开当前文件）`), hunkIndex: null });
      return { rows, hunkRanges };
    }
    for (let hi = 0; hi < file.hunks.length; hi++) {
      const h = file.hunks[hi];
      const start = rows.length;
      const isCurrent = this.focus === 'diff' && hi === this.hunkSel && this.fileSel === this.files().indexOf(file);
      let glyph = '·';
      let glyphColored = th.gray('·');
      if (!this.showInter) {
        if (hunkInRefs(this.accepted, file.path, h)) {
          glyph = '✓';
          glyphColored = th.green(glyph);
        } else if (hunkInRefs(this.rejected, file.path, h)) {
          glyph = '✗';
          glyphColored = th.red(glyph);
        }
      }
      const marker = isCurrent ? '▸ ' : '  ';
      const headerText = truncateToWidth(`${marker}${glyphColored} ${th.cyan(shortHeader(h.header))} ${th.dim(`+${h.additions} −${h.deletions}`)}`, rightW);
      rows.push({ text: isCurrent ? th.inverse(headerText) : headerText, hunkIndex: hi });
      for (const line of h.lines) {
        let styled: string;
        if (line.startsWith('+')) styled = th.green(line);
        else if (line.startsWith('-')) styled = th.red(line);
        else if (line.startsWith('\\')) styled = th.gray(th.italic(line));
        else styled = th.gray(line);
        rows.push({ text: `  ${truncateToWidth(styled, Math.max(1, rightW - 2))}`, hunkIndex: hi });
      }
      void glyph;
      hunkRanges.push({ start, end: rows.length - 1 });
    }
    return { rows, hunkRanges };
  }

  private headerLines(info: TaskInfo, width: number, th: TaskViewHost['theme']): string[] {
    const out: string[] = [];
    const state = info.state;
    const badges: string[] = [stateBadge(state, th), `round ${info.round}`];
    if (info.verify) badges.push(info.verify.result === 'pass' ? th.green('verify ✓') : th.red('verify ✗'));
    if (info.stale) badges.push(th.yellow('stale'));
    if (info.swarmId) badges.push(th.cyan(`蜂群 ${info.swarmId}${info.role ? `/${info.role}` : ''}`));
    out.push(truncateToWidth(`${th.bold(`任务 ${info.id}`)} · ${th.bold(info.title)} · ${badges.join(th.gray(' · '))}`, width));
    const report = this.record?.reports[this.record.reports.length - 1]?.report;
    if (report) {
      const sumLines = wrapPlain(`报告: ${report.summary}`, width);
      out.push(truncateToWidth(th.white(sumLines[0] ?? ''), width));
      if (sumLines.length > 1) out.push(truncateToWidth(th.dim(`${sumLines[1]}${sumLines.length > 2 ? '…' : ''}`), width));
      if (report.tests.length) {
        const tests = report.tests
          .map((t) => `${t.result === 'pass' ? th.green('[pass]') : t.result === 'fail' ? th.red('[fail]') : th.gray('[not_run]')} ${t.command}${t.note ? `(${t.note})` : ''}`)
          .join(' · ');
        out.push(truncateToWidth(th.dim('测试: ') + tests, width));
      }
      if (report.risks.length) out.push(truncateToWidth(th.yellow(`风险: ${report.risks.join(' · ')}`), width));
      if (report.openQuestions.length) out.push(truncateToWidth(th.yellow(`问题: ${report.openQuestions.join(' · ')}`), width));
    } else {
      out.push(th.dim('报告: （尚无 task_report）'));
    }
    if (info.state === 'conflicted' || (info.conflictFiles && info.conflictFiles.length)) {
      const cf = info.conflictFiles ?? [];
      out.push(truncateToWidth(th.red(`⚡ 冲突: ${cf.join(', ') || '（见 merge 记录）'}`), width));
      out.push(truncateToWidth(th.brightYellow('选项: [f] 让子 agent 跟进主线（推荐）  [y] 我自己解决（改主工作区）  [d] 放弃任务'), width));
    }
    if (this.showInter) {
      out.push(truncateToWidth(th.brightMagenta(`本轮 interdiff（round ${info.round - 1} → ${info.round}，只读；按 i 切回累计 diff）${this.interError ? ` · ${this.interError}` : ''}`), width));
    }
    const comments = this.record?.comments ?? [];
    const unresolved = comments.filter((c) => !c.outdated);
    const outdated = comments.length - unresolved.length;
    if (comments.length) {
      const shown = unresolved.slice(-3);
      for (const c of shown) {
        const loc = c.file ? ` ${c.file}${c.line !== undefined ? `:${c.line}` : ''}` : '';
        out.push(truncateToWidth(`${c.by === 'ai' ? th.magenta('🤖') : th.cyan('💬')} ${th.bold(c.id)}${th.dim(loc)} ${c.body}`, width));
      }
      if (outdated > 0) out.push(truncateToWidth(th.dim(`（${outdated} 条评论已 outdated 折叠）`), width));
    }
    return out;
  }

  render(width: number, height: number): string[] {
    const th = this.host.theme;
    const info = this.info();
    if (!info) return [th.red(`任务 ${this.id} 不存在或已被清理。`), '', th.dim('Esc 返回')];
    const header = this.headerLines(info, width, th);
    const footerLines = 2;
    const availH = Math.max(1, height - header.length - footerLines);
    const fs = this.files();
    this.clamp();

    const leftW = Math.max(16, Math.min(30, Math.floor(width * 0.28)));
    const rightW = Math.max(8, width - leftW - 1);

    // Left: file list (2 lines per file)
    const leftAll: string[] = [];
    leftAll.push(truncateToWidth(th.dim(`文件 (${fs.length})`), leftW));
    for (let i = 0; i < fs.length; i++) {
      const f = fs[i];
      const st = this.fileStatus(f);
      const glyphColored = st.color === 'green' ? th.green(st.glyph) : st.color === 'red' ? th.red(st.glyph) : st.color === 'yellow' ? th.yellow(st.glyph) : th.gray(st.glyph);
      const cursor = this.focus === 'files' && i === this.fileSel ? th.brightCyan('▸') : ' ';
      const name = truncateToWidth(f.path, Math.max(4, leftW - 3));
      let line = `${cursor}${glyphColored} ${name}`;
      if (this.focus === 'files' && i === this.fileSel) line = th.inverse(line);
      leftAll.push(truncateToWidth(line, leftW));
      leftAll.push(truncateToWidth(th.dim(`   +${f.additions} −${f.deletions}`), leftW));
    }
    const selStart = 1 + this.fileSel * 2;
    let fileScroll = 0;
    if (selStart < fileScroll) fileScroll = selStart;
    if (selStart + 2 > fileScroll + availH) fileScroll = selStart + 2 - availH;
    fileScroll = Math.max(0, Math.min(Math.max(0, leftAll.length - availH), fileScroll));

    // Right: diff for current file
    const cur = this.curFile();
    let rows: DiffRow[] = [];
    let hunkRanges: { start: number; end: number }[] = [];
    if (cur) {
      const res = this.buildDiffRows(cur, th, rightW);
      rows = res.rows;
      hunkRanges = res.hunkRanges;
    } else {
      rows = [{ text: this.showInter ? th.dim('（本轮没有变化）') : th.dim('（没有可审阅的 diff）'), hunkIndex: null }];
    }
    const maxScroll = Math.max(0, rows.length - availH);
    if (this.ensureVisible && this.focus === 'diff' && hunkRanges[this.hunkSel]) {
      const r = hunkRanges[this.hunkSel];
      if (r.start < this.diffScroll) this.diffScroll = r.start;
      if (r.end + 1 > this.diffScroll + availH) this.diffScroll = r.end + 1 - availH;
      this.ensureVisible = false;
    }
    this.diffScroll = Math.max(0, Math.min(maxScroll, this.diffScroll));

    const lines: string[] = [...header];
    for (let i = 0; i < availH; i++) {
      const l = leftAll[fileScroll + i] ?? '';
      const pad = ' '.repeat(Math.max(0, leftW - visibleWidth(l)));
      const r = rows[this.diffScroll + i]?.text ?? '';
      lines.push(`${l}${pad}${th.gray('│')}${truncateToWidth(r, rightW)}`);
    }
    // Footer
    let keys: string;
    if (this.commenting) {
      keys = th.brightCyan('Enter 保存评论 · Esc 取消评论');
    } else if (info.state === 'conflicted') {
      keys = th.brightCyan('[f]跟进主线 [y]手动应用 [d]放弃 · [a]接受 [x]拒绝 [c]评论 [i]本轮变化 [s]保存 [Esc]返回');
    } else {
      keys = th.brightCyan('[a]接受 [x]拒绝 [c]评论 [r]要求修改 [m]合并 [i]') +
        th.brightCyan(this.showInter ? '累计' : '本轮变化') +
        th.brightCyan(' [s]保存 [Tab]') +
        th.brightCyan(this.focus === 'files' ? 'diff' : '文件') +
        th.brightCyan(' [j/k]' + (this.focus === 'files' ? '文件' : 'hunk') + ' [n/p]文件 [Esc]返回');
    }
    lines.push(truncateToWidth(keys, width));
    const curHunk = cur ? cur.hunks[this.hunkSel] : null;
    const selText = cur
      ? `${cur.path} · ${this.focus === 'files' || this.showInter ? '整个文件' : curHunk ? shortHeader(curHunk.header) : '—'}${this.dirty ? ' · 未保存' : ''}`
      : '—';
    const flashStr = this.flash
      ? ` · ${this.flashLevel === 'error' ? th.red(this.flash) : this.flashLevel === 'warn' ? th.yellow(this.flash) : th.green(this.flash)}`
      : '';
    const busyStr = this.busy ? th.brightCyan(' · 处理中…') : '';
    lines.push(truncateToWidth(`${th.dim('当前: ')}${selText}${th.dim(` · 接受 ${this.accepted.length} / 拒绝 ${this.rejected.length} · ${formatUsd(info.costUsd)}`)}${flashStr}${busyStr}`, width));
    return lines.slice(0, height);
  }
}
