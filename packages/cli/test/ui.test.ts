import test from 'node:test';
import assert from 'node:assert/strict';
import { plainTheme, createTheme, stripAnsi, visibleWidth } from '../src/theme.ts';
import { LineEditor } from '../src/tui/line-editor.ts';
import { Picker } from '../src/tui/picker.ts';
import { ApprovalPrompt, approvalChoices, approvalTitle } from '../src/tui/approval.ts';
import { completeSlash, formatSlashUsage, helpLines, isSlashCommand, matchSlashCommands, parseSlash, SLASH_COMMANDS } from '../src/commands/slash.ts';
import { helpText, parseArgs } from '../src/args.ts';
import { AssistantBlock, CompactionBlock, NoticeBlock, RawBlock, TodoBlock, ToolBlock, UserBlock } from '../src/tui/blocks.ts';
import { Screen } from '../src/tui/screen.ts';
import { formatDuration, summarizeToolInput } from '../src/tui/app-tui.ts';
import type { PermissionRequest } from '@nekocoder/core';

const k = (name: string, ch?: string) => ({ name, ch });

// ───────────────────────────── LineEditor ─────────────────────────────

test('LineEditor: insert, move, delete, kill bindings and CJK code points', () => {
  const ed = new LineEditor();
  assert.equal(ed.handleKey(k('char', 'abc')), 'changed');
  assert.equal(ed.text, 'abc');
  assert.equal(ed.handleKey(k('left')), 'changed');
  assert.equal(ed.handleKey(k('char', 'X')), 'changed');
  assert.equal(ed.text, 'abXc');
  assert.equal(ed.handleKey(k('backspace')), 'changed');
  assert.equal(ed.text, 'abc');
  assert.equal(ed.handleKey(k('home')), 'changed');
  assert.equal(ed.handleKey(k('delete')), 'changed');
  assert.equal(ed.text, 'bc');
  assert.equal(ed.handleKey(k('end')), 'changed');
  assert.equal(ed.handleKey(k('char', 'def')), 'changed');
  assert.equal(ed.text, 'bcdef');
  ed.setText('one two');
  assert.equal(ed.handleKey(k('ctrl+w')), 'changed');
  assert.equal(ed.text, 'one ');
  assert.equal(ed.handleKey(k('ctrl+u')), 'changed');
  assert.equal(ed.text, '');
  ed.setText('hello world');
  for (let i = 0; i < 6; i++) ed.handleKey(k('left'));
  assert.equal(ed.handleKey(k('ctrl+k')), 'changed');
  assert.equal(ed.text, 'hello');
  assert.equal(ed.handleKey(k('enter')), 'submit');

  // CJK: one code point per backspace and cursor move
  ed.clear();
  ed.insert('你好世界');
  ed.left();
  ed.backspace();
  assert.equal(ed.text, '你好界');
  ed.insert('世！');
  assert.equal(ed.text, '你好世！界');
  ed.end();
  assert.equal(ed.cursor, 5);
  ed.setText('line1\nline2');
  assert.equal(ed.text, 'line1 line2');
  assert.equal(ed.handleKey(k('char', 'a\nb')), 'changed');
  const afterInsert: string = ed.text;
  assert.ok(!afterInsert.includes('\n'));
});

test('LineEditor: history navigation keeps the draft', () => {
  const ed = new LineEditor();
  ed.addHistory('first');
  ed.addHistory('second');
  ed.addHistory('second'); // duplicate consecutive ignored
  assert.deepEqual(ed.history, ['first', 'second']);
  ed.setText('draft');
  assert.equal(ed.handleKey(k('up')), 'history');
  assert.equal(ed.text, 'second');
  assert.equal(ed.handleKey(k('up')), 'history');
  assert.equal(ed.text, 'first');
  assert.equal(ed.handleKey(k('up')), 'none');
  assert.equal(ed.text, 'first');
  assert.equal(ed.handleKey(k('down')), 'history');
  assert.equal(ed.text, 'second');
  assert.equal(ed.handleKey(k('down')), 'history');
  assert.equal(ed.text, 'draft');
  assert.equal(ed.handleKey(k('down')), 'none');
  ed.clear();
  ed.addHistory('x');
  assert.equal(ed.handleKey(k('ctrl+p')), 'history');
  assert.equal(ed.text, 'x');
  assert.equal(ed.handleKey(k('ctrl+n')), 'history');
  assert.equal(ed.text, '');
});

test('LineEditor: getDisplay scrolls horizontally to keep the cursor visible', () => {
  const ed = new LineEditor();
  ed.setText('a'.repeat(50));
  const end = ed.getDisplay(10);
  assert.ok(end.text.length <= 10 && end.text.length >= 9);
  assert.equal(end.cursorIndex, end.text.length, 'cursor sits at the end of the visible slice');
  assert.equal(end.cursorCol, 9);
  assert.ok(end.text.endsWith('a'));
  ed.handleKey(k('home'));
  const home = ed.getDisplay(10);
  assert.equal(home.text, 'a'.repeat(10));
  assert.equal(home.cursorCol, 0);
  assert.equal(home.cursorIndex, 0);
  ed.clear();
  ed.insert('你好世界你好');
  const cjk = ed.getDisplay(6);
  assert.ok(visibleWidth(cjk.text) <= 6);
  assert.ok(cjk.cursorCol < 6);
  assert.equal(cjk.cursorIndex, Array.from(cjk.text).length);
  // cursor placed in the middle
  ed.setText('0123456789');
  for (let i = 0; i < 4; i++) ed.left();
  const mid = ed.getDisplay(5);
  assert.equal(mid.text.length, 5);
  assert.ok(mid.cursorCol < 5);
  assert.equal(Array.from(mid.text)[mid.cursorIndex], '6');
});

// ───────────────────────────── Picker ─────────────────────────────

test('Picker: navigation, filtering, selection and cancel', () => {
  const p = new Picker<string>({
    title: 'pick',
    items: [
      { label: 'alpha', detail: 'one', value: 'a' },
      { label: 'beta', detail: 'two', value: 'b' },
      { label: 'gamma', detail: 'three', value: 'g' },
    ],
    footer: 'footer',
  });
  assert.equal(p.selected()?.value, 'a');
  assert.equal(p.handleKey(k('down')), 'changed');
  assert.equal(p.selected()?.value, 'b');
  assert.equal(p.handleKey(k('up')), 'changed');
  assert.equal(p.handleKey(k('up')), 'changed');
  assert.equal(p.selected()?.value, 'g', 'wraps around');
  assert.equal(p.handleKey(k('pagedown')), 'changed');
  assert.equal(p.selected()?.value, 'g', 'pagedown stays at the last item');
  assert.equal(p.handleKey(k('pageup')), 'changed');
  assert.equal(p.selected()?.value, 'a');
  assert.equal(p.handleKey(k('wheeldown')), 'changed');
  assert.equal(p.selected()?.value, 'b', 'wheel moves the selection');
  assert.equal(p.handleKey(k('wheelup')), 'changed');
  assert.equal(p.selected()?.value, 'a');
  assert.equal(p.handleKey(k('char', 'ta')), 'changed');
  assert.equal(p.filter, 'ta');
  assert.deepEqual(p.filtered.map((i) => i.value), ['b']);
  assert.equal(p.handleKey(k('enter')), 'select');
  assert.equal(p.selected()?.value, 'b');
  assert.equal(p.handleKey(k('backspace')), 'changed');
  assert.equal(p.filter, 't');
  assert.equal(p.handleKey(k('backspace')), 'changed');
  assert.equal(p.filtered.length, 3);
  assert.equal(p.handleKey(k('char', 'zzz')), 'changed');
  assert.equal(p.filtered.length, 0);
  assert.equal(p.handleKey(k('enter')), 'none');
  assert.equal(p.handleKey(k('escape')), 'cancel');
  const rendered = p.render(60, 5, plainTheme).join('\n');
  assert.ok(rendered.includes('pick') && rendered.includes('(no matches)'));
  const full = new Picker<string>({ title: 't', items: [{ label: 'x', value: 'x' }, { label: 'y', value: 'y' }] }).render(60, 5, plainTheme).join('\n');
  assert.ok(full.includes('▸') && full.includes('x') && full.includes('y'));
});

// ───────────────────────────── Approval ─────────────────────────────

test('approvalChoices matches the spec wording', () => {
  assert.equal(approvalChoices('edit_file'), '[y] 允许本次  [a] 本会话自动允许编辑  [n] 拒绝  [e] 附带修改意见');
  assert.equal(approvalChoices('write_file'), '[y] 允许本次  [a] 本会话自动允许编辑  [n] 拒绝  [e] 附带修改意见');
  assert.ok(approvalChoices('run_shell').includes('[y] 允许本次'));
  assert.ok(approvalChoices('run_shell').includes('[e] 附带修改意见'));
  assert.ok(approvalTitle({ toolName: 'edit_file', level: 'L1', summary: 'edit src/a.ts (+1 / -1)', input: {} }).includes('提议修改 src/a.ts (+1 / -1)'));
  assert.ok(approvalTitle({ toolName: 'run_shell', level: 'L2', summary: 'npm test', input: {} }).includes('npm test'));
});

test('ApprovalPrompt: y/a/n/escape decisions and e feedback flow', () => {
  const req: PermissionRequest = {
    toolName: 'edit_file',
    level: 'L1',
    summary: 'edit src/a.ts (+1 / -1)',
    input: {},
    diff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;',
  };
  const mk = () => new ApprovalPrompt(req);
  assert.deepEqual(mk().handleKey(k('char', 'y')), { decision: 'allow_once' });
  assert.deepEqual(mk().handleKey(k('char', 'a')), { decision: 'allow_session' });
  assert.deepEqual(mk().handleKey(k('char', 'n')), { decision: 'deny' });
  assert.deepEqual(mk().handleKey(k('escape')), { decision: 'deny' });
  assert.equal(mk().handleKey(k('char', 'z')), null);

  const p = mk();
  assert.equal(p.handleKey(k('char', 'e')), null);
  assert.equal(p.isFeedbackMode, true);
  assert.equal(p.handleKey(k('char', 'keep lowercase')), null);
  assert.deepEqual(p.handleKey(k('enter')), { decision: 'edit', feedback: 'keep lowercase' });

  const p2 = mk();
  p2.handleKey(k('char', 'e'));
  assert.equal(p2.handleKey(k('escape')), null);
  assert.equal(p2.isFeedbackMode, false);
  assert.deepEqual(p2.handleKey(k('char', 'y')), { decision: 'allow_once' });

  const p3 = mk();
  p3.handleKey(k('char', 'e'));
  assert.equal(p3.handleKey(k('enter')), null);
  assert.equal(p3.isFeedbackMode, false);

  const rendered = p2.render(80, plainTheme).join('\n');
  assert.ok(rendered.includes('✎ 提议修改 src/a.ts (+1 / -1)'));
  assert.ok(rendered.includes('[y] 允许本次  [a] 本会话自动允许编辑  [n] 拒绝  [e] 附带修改意见'));
  assert.ok(rendered.includes('+const a = 2;') && rendered.includes('-const a = 1;'));

  const fb = mk();
  fb.handleKey(k('char', 'e'));
  fb.handleKey(k('char', '改用 B'));
  const fbRendered = fb.render(80, plainTheme).join('\n');
  assert.ok(fbRendered.includes('修改意见 ›'));
  assert.ok(fbRendered.includes('改用 B'));
  assert.ok(fbRendered.includes('Enter 提交反馈给模型'));
  for (const line of fb.render(40, plainTheme)) assert.ok(visibleWidth(line) <= 40);

  const shell = new ApprovalPrompt({ toolName: 'run_shell', level: 'L2', summary: 'npm run build', input: {} });
  const shellRendered = shell.render(80, plainTheme).join('\n');
  assert.ok(shellRendered.includes('⚡ 运行命令 npm run build'));
  assert.ok(shellRendered.includes('$ npm run build'));
});

// ───────────────────────────── slash commands ─────────────────────────────

test('slash command parsing, matching and help text', () => {
  const p = parseSlash('/compact 保留 鉴权 逻辑 ');
  assert.ok(p);
  assert.equal(p!.name, 'compact');
  assert.equal(p!.argText, '保留 鉴权 逻辑');
  assert.deepEqual(p!.args, ['保留', '鉴权', '逻辑']);
  assert.equal(p!.known, true);
  assert.equal(parseSlash('/model')!.args.length, 0);
  assert.equal(parseSlash('/nope')!.known, false);
  assert.equal(parseSlash('hello'), null);
  assert.equal(parseSlash('/'), null);
  assert.equal(isSlashCommand('/plan'), true);
  assert.equal(isSlashCommand('/plan now'), true);
  assert.equal(isSlashCommand('/usr/bin'), false);
  assert.equal(isSlashCommand(' /help'), true);
  assert.deepEqual(matchSlashCommands('/co').map((c) => c.name), ['compact', 'cost']);
  assert.deepEqual(matchSlashCommands('/').map((c) => c.name).sort(), SLASH_COMMANDS.map((c) => c.name).sort());
  assert.deepEqual(matchSlashCommands('/gui on'), []);
  assert.deepEqual(matchSlashCommands('abc'), []);
  assert.deepEqual(completeSlash('/pl'), ['/plan ']);
  assert.equal(formatSlashUsage(SLASH_COMMANDS.find((c) => c.name === 'gui')!), '/gui on | off');
  const help = helpLines().join('\n');
  assert.ok(help.includes('/gui on | off'));
  assert.ok(help.includes('Shift+Tab'));
  assert.ok(help.includes('/compact [焦点]'));
});

// ───────────────────────────── args ─────────────────────────────

test('parseArgs handles flags, inline values, resume ids and errors', () => {
  const a = parseArgs(['-p', 'fix login', '--gui', '--model', 'fast', '--no-color']);
  assert.equal(a.print, 'fix login');
  assert.equal(a.gui, true);
  assert.equal(a.model, 'fast');
  assert.equal(a.noColor, true);
  assert.deepEqual(a.errors, []);

  assert.equal(parseArgs(['-p']).print, true);
  assert.equal(parseArgs(['-p', '-']).print, true);
  assert.equal(parseArgs(['--print=inline task']).print, 'inline task');
  assert.equal(parseArgs(['--print=']).print, '');

  const r1 = parseArgs(['--resume']);
  assert.equal(r1.resume, true);
  assert.equal(r1.resumeId, undefined);
  const r2 = parseArgs(['--resume', 'session-123']);
  assert.equal(r2.resume, true);
  assert.equal(r2.resumeId, 'session-123');
  assert.equal(parseArgs(['--resume=latest']).resumeId, undefined);
  assert.equal(parseArgs(['--resume=abc']).resumeId, 'abc');
  assert.equal(parseArgs(['--resume', '--gui']).resumeId, undefined);

  const f = parseArgs(['--plan', '-y', '--cwd', 'C:\\work', '--yolo']);
  assert.equal(f.plan, true);
  assert.equal(f.yolo, true);
  assert.equal(f.cwd, 'C:\\work');

  const pos = parseArgs(['--', '--gui', 'x']);
  assert.deepEqual(pos.positional, ['--gui', 'x']);
  assert.equal(pos.gui, false);
  assert.deepEqual(parseArgs(['task', 'text']).positional, ['task', 'text']);

  assert.equal(parseArgs(['--wat']).errors.length, 1);
  assert.equal(parseArgs(['-m']).errors.length, 1);
  assert.ok(helpText().includes('nekocoder') && helpText().includes('--resume'));
});

// ───────────────────────────── blocks ─────────────────────────────

test('UserBlock wraps with a styled > prefix', () => {
  const b = new UserBlock('hello world this is a long prompt that wraps');
  const lines = b.getLines(20, plainTheme);
  assert.ok(lines.length >= 2);
  assert.ok(lines[0].startsWith('> '));
  for (let i = 1; i < lines.length; i++) assert.ok(lines[i].startsWith('  '));
  for (const l of lines) assert.ok(visibleWidth(l) <= 20);
});

test('AssistantBlock renders streaming markdown, live thinking, and final state', () => {
  const b = new AssistantBlock();
  assert.deepEqual(b.getLines(80, plainTheme), ['✻ 思考中…']);
  b.appendThinking('ponder');
  assert.deepEqual(b.getLines(80, plainTheme), ['✻ ponder ▍'], 'live thinking streams with a cursor');
  b.appendThinking('ing the problem');
  assert.deepEqual(b.getLines(80, plainTheme), ['✻ pondering the problem ▍']);
  // whitespace-only text so far keeps the thinking view (no stray cursor-only line)
  b.appendText('\n\n');
  assert.deepEqual(b.getLines(80, plainTheme), ['✻ pondering the problem ▍']);
  b.appendText('Hello **world**');
  const streaming = b.getLines(80, plainTheme);
  assert.deepEqual(streaming, ['✻ pondering the problem', '', 'Hello world ▍'], 'thinking stays above the streaming answer');
  b.streaming = false;
  b.touch();
  assert.deepEqual(b.getLines(80, plainTheme), ['✻ pondering the problem', '', 'Hello world']);
  // caching: same array instance until touched
  assert.equal(b.getLines(80, plainTheme), b.getLines(80, plainTheme));
  b.appendText('!');
  assert.notEqual(b.getLines(80, plainTheme), streaming);
  // multi-paragraph thinking wraps with continuation indent and keeps blank lines
  const m = new AssistantBlock('', 'first paragraph\n\nsecond paragraph', false);
  const ml = m.getLines(40, plainTheme);
  assert.ok(ml[0]!.startsWith('✻ first paragraph'));
  assert.ok(ml.includes(''));
  assert.ok(ml.some((l) => l.startsWith('  second paragraph')));
  // restored assistant messages with thinking show both
  const restored = new AssistantBlock('Answer', 'Reasoning', false);
  assert.deepEqual(restored.getLines(80, plainTheme), ['✻ Reasoning', '', 'Answer']);
});

test('ToolBlock renders card header, warning, diff, error lines and image notes', () => {
  const tb = new ToolBlock({ id: 't1', name: 'read_file', summary: 'src/a.ts', level: 'L0' });
  assert.equal(tb.getLines(80, plainTheme)[0], '▸ [read_file] src/a.ts ··· 运行中…');
  tb.finish({ ok: true, durationMs: 12, resultText: 'content' });
  assert.equal(tb.getLines(80, plainTheme)[0], '▸ [read_file] src/a.ts ··· 12ms ✓');

  const edit = new ToolBlock({ id: 't2', name: 'edit_file', summary: 'edit a.ts (+1 / -1)', level: 'L1', diff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-x\n+y', warning: 'outside workspace' });
  edit.finish({ ok: true, durationMs: 30, resultText: 'ok', diff: edit.previewDiff });
  const lines = edit.getLines(80, plainTheme).join('\n');
  assert.ok(lines.includes('edit a.ts (+1 / -1) ··· 30ms ✓'));
  assert.ok(lines.includes('⚠ outside workspace'));
  assert.ok(lines.includes('+y') && lines.includes('-x') && lines.includes('@@'));

  const failing = new ToolBlock({ id: 't3', name: 'run_shell', summary: 'bad cmd', level: 'L2' });
  failing.finish({ ok: false, durationMs: 55, resultText: 'line1\n\nline2\nline3', diff: edit.previewDiff });
  const failLines = failing.getLines(80, plainTheme);
  assert.ok(failLines[0].includes('55ms ✗'));
  assert.ok(failLines.some((l) => l.includes('line1')));
  assert.ok(!failLines.some((l) => l.includes('+y')), 'diff is not shown for failed calls');

  const colored = createTheme(true);
  const errLines = failing.getLines(80, colored);
  assert.ok(errLines[0].includes('\x1b[31m'));
  assert.ok(errLines.some((l) => l.includes('\x1b[31m') && l.includes('line1')));

  const shot = new ToolBlock({ id: 't4', name: 'computer_screenshot', summary: 'screen', level: 'L0' });
  shot.finish({ ok: true, durationMs: 100, resultText: 'shot', images: [{ type: 'image', mediaType: 'image/png', width: 1280, height: 720, path: 'C:\\shots\\s1.png' }] });
  assert.ok(shot.getLines(80, plainTheme).some((l) => l.includes('1280x720') && l.includes('s1.png')));

  const restored = new ToolBlock({ id: 't5', name: 'grep', summary: '"x"', level: 'L0' });
  restored.restored = true;
  restored.done = true;
  restored.ok = true;
  assert.ok(restored.getLines(80, plainTheme)[0].includes('已归档'));
});

test('NoticeBlock, RawBlock, CompactionBlock and TodoBlock render', () => {
  assert.ok(new NoticeBlock('hi', 'info').getLines(80, plainTheme)[0].startsWith('·'));
  assert.ok(new NoticeBlock('careful', 'warn').getLines(80, plainTheme)[0].startsWith('⚠'));
  assert.ok(new NoticeBlock('boom', 'error').getLines(80, plainTheme)[0].startsWith('✗'));
  const raw = new RawBlock(['x'.repeat(30)]);
  assert.ok(raw.getLines(10, plainTheme).length >= 3);
  raw.setLines(['short']);
  assert.deepEqual(raw.getLines(10, plainTheme), ['short']);

  const cb = new CompactionBlock('auto', 410_000);
  assert.ok(cb.getLines(100, plainTheme)[0].includes('正在压缩上下文 (auto)'));
  assert.ok(cb.getLines(100, plainTheme)[0].includes('410k'));
  cb.complete({ tokensBefore: 410_000, tokensAfter: 36_000, coldMessages: 12, collapsed: 2, preserved: 3, usedFallback: false, summary: '## Goal\n- ship it' });
  const done = cb.getLines(100, plainTheme).join('\n');
  assert.ok(done.includes('410k → 36k'));
  assert.ok(done.includes('12 条消息'));
  assert.ok(done.includes('折叠'));
  assert.ok(done.includes('保留 3 张截图'));
  assert.ok(done.includes('## Goal'));
  const failed = new CompactionBlock('manual');
  failed.fail('rate limited');
  assert.ok(failed.getLines(100, plainTheme)[0].includes('压缩失败'));

  const todo = new TodoBlock();
  assert.ok(todo.getLines(80, plainTheme)[0].includes('待办'));
  todo.setItems([
    { id: '1', title: 'done thing', status: 'completed' },
    { id: '2', title: 'active thing', status: 'in_progress' },
    { id: '3', title: 'later thing', status: 'pending' },
  ]);
  const tl = todo.getLines(80, plainTheme).join('\n');
  assert.ok(tl.includes('☑ done thing') && tl.includes('◐ active thing') && tl.includes('☐ later thing'));
  assert.ok(tl.includes('(1/3)'));
});

test('summarizeToolInput and formatDuration', () => {
  assert.equal(summarizeToolInput('read_file', { path: 'src/a.ts' }), 'src/a.ts');
  // real read_file params are start_line / end_line
  assert.equal(summarizeToolInput('read_file', { path: 'src/a.ts', start_line: 10, end_line: 29 }), 'src/a.ts (L10-29)');
  assert.equal(summarizeToolInput('read_file', { path: 'src/a.ts', start_line: 5 }), 'src/a.ts (L5-…)');
  // legacy offset / limit from older sessions still summarize
  assert.equal(summarizeToolInput('read_file', { path: 'src/a.ts', offset: 10, limit: 20 }), 'src/a.ts (L10-29)');
  assert.equal(summarizeToolInput('edit_file', { path: 'x.ts' }), 'x.ts');
  assert.equal(summarizeToolInput('write_file', { path: 'y.ts' }), 'y.ts');
  assert.equal(summarizeToolInput('grep', { pattern: 'foo', path: 'src' }), '"foo" in src');
  assert.equal(summarizeToolInput('glob', { pattern: '**/*.ts' }), '**/*.ts');
  assert.ok(summarizeToolInput('run_shell', { command: 'npm test' }) === 'npm test');
  assert.equal(summarizeToolInput('todo_write', { items: [{ title: 'a', status: 'pending' }, { title: 'b', status: 'done' }] }), '2 项待办');
  assert.equal(summarizeToolInput('todo_write', { todos: [] }), '0 项待办');
  assert.equal(summarizeToolInput('spawn_subagent', { role: 'explorer' }), 'explorer');
  assert.equal(summarizeToolInput('load_skill', { name: 'pdf' }), 'pdf');
  assert.ok(summarizeToolInput('computer_screenshot', { action: 'full' }).includes('full'));
  assert.equal(formatDuration(12), '12ms');
  assert.equal(formatDuration(1500), '1.5s');
  assert.equal(formatDuration(65000), '1m05s');
});

// ───────────────────────────── Screen ─────────────────────────────

test('Screen paints synchronized frames with truncation and cursor placement', () => {
  let buf = '';
  const out = { columns: 30, rows: 5, isTTY: true, write(s: string) { buf += s; return true; } } as unknown as NodeJS.WriteStream;
  const screen = new Screen(out, process.stdin);
  screen.paint(['hello', 'x'.repeat(80), '\x1b[31mred\x1b[0m'], { row: 2, col: 3 });
  assert.ok(buf.startsWith('\x1b[?2026h\x1b[H'));
  assert.ok(buf.includes('\x1b[3;4H\x1b[?25h'));
  assert.ok(buf.endsWith('\x1b[?2026l'));
  assert.ok(buf.includes('hello\x1b[K'));
  // terminal size is clamped to at least 40x12 → every row truncated to cols-1 = 39
  const rowsOut = buf.split('\x1b[K');
  assert.equal(rowsOut.length, 13);
  for (let i = 0; i < 12; i++) {
    assert.ok(visibleWidth(stripAnsi(rowsOut[i])) <= 39, `row ${i} too wide`);
  }
  buf = '';
  screen.paint(['a']);
  assert.ok(buf.includes('\x1b[?25l'), 'cursor hidden when not given');
  assert.equal((buf.match(/\x1b\[K/g) ?? []).length, 12);
});
