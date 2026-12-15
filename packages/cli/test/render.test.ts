import test from 'node:test';
import assert from 'node:assert/strict';
import {
  carryAnsiAcrossLines,
  codePointWidth,
  createTheme,
  defaultTheme,
  padToWidth,
  plainTheme,
  stripAnsi,
  truncateToWidth,
  visibleWidth,
  wrapAnsi,
  wrapText,
} from '../src/theme.ts';
import { renderInline, renderMarkdown, renderMarkdownString } from '../src/render/markdown.ts';
import { renderDiffLines } from '../src/render/diff.ts';
import { keyLabel, parseAllKeys, parseKeys } from '../src/tui/keys.ts';

// ───────────────────────────── theme / width ─────────────────────────────

test('visibleWidth counts CJK as 2, combining marks as 0, ignores ANSI', () => {
  assert.equal(codePointWidth('中'.codePointAt(0)!), 2);
  assert.equal(codePointWidth('a'.codePointAt(0)!), 1);
  assert.equal(codePointWidth(0x0301), 0);
  assert.equal(visibleWidth('你好'), 4);
  assert.equal(visibleWidth('áb'), 2);
  assert.equal(visibleWidth('héllo'), 5);
  const th = createTheme(true);
  assert.equal(visibleWidth(th.red('你好')), 4);
  assert.equal(stripAnsi(th.bold(th.cyan('x'))), 'x');
  assert.equal(th.red('x'), '\x1b[31mx\x1b[0m');
  assert.equal(plainTheme.red('x'), 'x');
  assert.equal(defaultTheme({ isTTY: false }).enabled, false);
  const old = process.env.NO_COLOR;
  process.env.NO_COLOR = '1';
  try {
    assert.equal(defaultTheme({ isTTY: true }).enabled, false);
  } finally {
    if (old === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = old;
  }
});

test('truncateToWidth and padToWidth respect visible columns', () => {
  assert.equal(truncateToWidth('abcdef', 4), 'abc…');
  assert.equal(truncateToWidth('abc', 4), 'abc');
  assert.equal(stripAnsi(truncateToWidth('你好世界', 5)), '你好…');
  assert.equal(visibleWidth(truncateToWidth('你好世界', 5)), 5);
  assert.equal(stripAnsi(truncateToWidth('你好世界', 5, '')), '你好');
  const th = createTheme(true);
  assert.equal(visibleWidth(truncateToWidth(th.red('abcdefgh'), 5)), 5);
  assert.equal(padToWidth('ab', 5), 'ab   ');
  assert.equal(padToWidth('ab', 5, 'right'), '   ab');
  assert.equal(padToWidth('ab', 5, 'center'), ' ab  ');
});

test('wrapAnsi hard-wraps styled lines and carries SGR state', () => {
  const th = createTheme(true);
  const lines = wrapAnsi(th.red('abcdefghij'), 4);
  assert.equal(lines.length, 3);
  for (const l of lines) {
    assert.ok(visibleWidth(l) <= 4, `line too wide: ${JSON.stringify(l)}`);
    assert.ok(l.startsWith('\x1b['), 'style should be reopened on wrapped lines');
  }
  assert.equal(stripAnsi(lines.join('')), 'abcdefghij');
  assert.equal(stripAnsi(wrapAnsi('abcdefgh', 4).join('')), 'abcdefgh');
});

test('wrapText handles prefixes, explicit newlines, CJK and long tokens', () => {
  const lines = wrapText('hello world foo bar baz', 12);
  assert.ok(lines.length >= 2);
  for (const l of lines) assert.ok(visibleWidth(l) <= 12);
  assert.equal(lines.join(' ').replace(/\s+/g, ' '), 'hello world foo bar baz');

  const pre = wrapText('one two three four', 10, { firstPrefix: '> ', prefix: '  ' });
  assert.ok(pre[0].startsWith('> '));
  for (let i = 1; i < pre.length; i++) assert.ok(pre[i].startsWith('  '));
  for (const l of pre) assert.ok(visibleWidth(l) <= 10);

  const multiline = wrapText('a\n\nb', 20);
  assert.deepEqual(multiline, ['a', '', 'b']);

  const cjk = wrapText('你好世界你好世界', 6);
  assert.ok(cjk.length >= 3);
  for (const l of cjk) assert.ok(visibleWidth(l) <= 6);

  const longTok = wrapText('x'.repeat(25), 10);
  assert.ok(longTok.length >= 3);
  for (const l of longTok) assert.ok(visibleWidth(l) <= 10);

  const th = createTheme(true);
  const styled = wrapText(th.cyan('alpha beta gamma delta epsilon'), 12);
  for (const l of styled) assert.ok(visibleWidth(l) <= 12);
  assert.equal(stripAnsi(styled.join(' ')).replace(/\s+/g, ' '), 'alpha beta gamma delta epsilon');
  assert.ok(styled[styled.length - 1].includes('\x1b[36m'), 'reopens color on continuation lines');
});

test('carryAnsiAcrossLines closes and reopens SGR per line', () => {
  const lines = carryAnsiAcrossLines(['\x1b[31mone', 'two', 'three\x1b[0m', 'four']);
  assert.ok(lines[0].endsWith('\x1b[0m'));
  assert.ok(lines[1].startsWith('\x1b[31m'));
  assert.ok(lines[1].endsWith('\x1b[0m'));
  assert.equal(stripAnsi(lines[1]), 'two');
  assert.ok(lines[2].startsWith('\x1b[31m'), 'open style continues into the next line');
  assert.equal(stripAnsi(lines[2]), 'three');
  assert.ok(!lines[3].startsWith('\x1b[31m'), 'closed style is not reopened after the reset');
  assert.equal(lines[3], 'four');
});

// ───────────────────────────── markdown ─────────────────────────────

test('renderInline formats bold, italic, code, links and escapes', () => {
  assert.equal(renderInline('hello **bold** and `code` and *it*', plainTheme), 'hello bold and code and it');
  assert.equal(renderInline('snake_case_name stays', plainTheme), 'snake_case_name stays');
  assert.equal(renderInline('a \\*not italic\\* b', plainTheme), 'a *not italic* b');
  const th = createTheme(true);
  const styled = renderInline('**bold** `code` *it*', th);
  assert.ok(styled.includes('\x1b[1mbold'));
  assert.ok(styled.includes('\x1b[93mcode'));
  assert.ok(styled.includes('\x1b[3mit'));
  assert.equal(stripAnsi(styled), 'bold code it');
  const link = renderInline('[docs](https://example.com/x)', plainTheme);
  assert.ok(link.includes('docs') && link.includes('https://example.com/x'));
  assert.equal(renderInline('![shot](a.png)', plainTheme), '[image: shot]');
  assert.equal(renderInline('~~old~~ new', plainTheme), 'old new');
});

test('renderMarkdown renders headings, code fences (open + closed), lists, tables, quotes', () => {
  const h = renderMarkdown('# Title\n\nBody text', { width: 60, theme: plainTheme });
  assert.equal(h[0], '▌ Title');
  assert.equal(h[1], '');
  assert.ok(h.includes('Body text'));

  const closed = renderMarkdown('```ts\nconst a = 1;\n```', { width: 60, theme: plainTheme });
  assert.ok(closed[0].includes('╭─ ts'));
  assert.ok(closed[1].includes('│ const a = 1;'));
  assert.ok(closed[closed.length - 1].includes('╰─'));

  // unclosed fence while streaming keeps the box open with an ellipsis marker
  const open = renderMarkdown('```py\nx = 1\ny = 2', { width: 60, theme: plainTheme });
  assert.ok(open[0].includes('╭─ py'));
  assert.ok(open.some((l) => l.includes('x = 1')));
  assert.ok(open[open.length - 1].includes('╰─ …'));

  const list = renderMarkdown('- one\n- two\n  - nested\n1. first\n- [x] done\n- [ ] todo', { width: 60, theme: plainTheme });
  assert.ok(list.some((l) => l.startsWith('• one')));
  assert.ok(list.some((l) => l.startsWith('  ◦ nested')));
  assert.ok(list.some((l) => l.startsWith('1. first')));
  assert.ok(list.some((l) => l.startsWith('☑ done')));
  assert.ok(list.some((l) => l.startsWith('☐ todo')));

  const table = renderMarkdown('| Name | Value |\n| --- | --- |\n| a | 1 |\n| bb | 22 |', { width: 60, theme: plainTheme });
  assert.ok(table[0].includes('Name') && table[0].includes('│') && table[0].includes('Value'));
  assert.ok(table[1].includes('─┼─'));
  assert.ok(table[2].includes('a') && table[2].includes('1'));
  assert.ok(table.some((l) => l.includes('bb') && l.includes('22')));

  const quote = renderMarkdown('> quoted line', { width: 60, theme: plainTheme });
  assert.ok(quote[0].startsWith('│ quoted line'));

  const fn = renderMarkdown('```js\nfunction f() {}\n```', { width: 80, theme: createTheme(true) });
  assert.ok(fn[0].includes('\x1b[90m'), 'code fence chrome is gray when colored');
  assert.ok(renderMarkdownString('**x**', { theme: plainTheme }) === 'x');
  assert.deepEqual(renderMarkdown('', { theme: plainTheme }), ['']);
});

test('renderMarkdown wraps long paragraphs and code lines to width', () => {
  const text = 'word '.repeat(40).trim();
  const lines = renderMarkdown(text, { width: 30, theme: plainTheme });
  assert.ok(lines.length > 3);
  for (const l of lines) assert.ok(visibleWidth(l) <= 30, `too wide: ${visibleWidth(l)} ${l}`);
  const code = renderMarkdown('```\n' + 'z'.repeat(80) + '\n```', { width: 30, theme: plainTheme });
  for (const l of code) assert.ok(visibleWidth(l) <= 30);
});

// ───────────────────────────── diff ─────────────────────────────

test('renderDiffLines colors +/-/@@ lines and truncates', () => {
  const diff = ['--- a/x.ts', '+++ b/x.ts', '@@ -1,2 +1,2 @@', ' ctx', '- old line', '+ new line', '+ extra'].join('\n');
  const plain = renderDiffLines(diff, { theme: plainTheme });
  assert.equal(plain.length, 5);
  assert.ok(plain[0].startsWith('@@'));
  assert.ok(plain.some((l) => l === '- old line'));
  assert.ok(plain.some((l) => l === '+ new line'));

  const th = createTheme(true);
  const colored = renderDiffLines(diff, { theme: th });
  const plus = colored.find((l) => l.includes('new line'))!;
  const minus = colored.find((l) => l.includes('old line'))!;
  assert.ok(plus.includes('\x1b[32m'));
  assert.ok(minus.includes('\x1b[31m'));
  assert.ok(colored[0].includes('\x1b[36m'));

  const truncated = renderDiffLines(diff, { theme: plainTheme, maxLines: 2 });
  assert.equal(truncated.length, 3);
  assert.ok(truncated[2].includes('3 more diff lines'));

  const headers = renderDiffLines(diff, { theme: plainTheme, showFileHeaders: true });
  assert.ok(headers[0].startsWith('--- a/x.ts'));
  assert.equal(headers.length, 7);

  const onlyHeader = renderDiffLines('--- a\n+++ b', { theme: plainTheme });
  assert.deepEqual(onlyHeader, ['(empty diff)']);

  const wide = renderDiffLines('+' + 'x'.repeat(100), { theme: plainTheme, width: 20 });
  assert.ok(visibleWidth(wide[0]) <= 20);
});

// ───────────────────────────── key parser ─────────────────────────────

test('parseKeys parses escape sequences, ctrl keys, and text runs', () => {
  assert.deepEqual(parseAllKeys('\x1b[A\x1b[B\x1b[C\x1b[D'), [{ name: 'up' }, { name: 'down' }, { name: 'right' }, { name: 'left' }]);
  assert.deepEqual(parseAllKeys('\x1b[Z'), [{ name: 'shift+tab' }]);
  assert.deepEqual(parseAllKeys('\x1b[5~\x1b[6~\x1b[3~\x1b[1~\x1b[4~'), [{ name: 'pageup' }, { name: 'pagedown' }, { name: 'delete' }, { name: 'home' }, { name: 'end' }]);
  assert.deepEqual(parseAllKeys('\x1bOP\x1bOS'), [{ name: 'f1' }, { name: 'f4' }]);
  assert.deepEqual(parseAllKeys('\x1b[11~'), [{ name: 'f1' }]);
  assert.deepEqual(parseAllKeys('\x1bOA\x1bOH\x1bOF'), [{ name: 'up' }, { name: 'home' }, { name: 'end' }]);
  assert.deepEqual(parseAllKeys('abc'), [{ name: 'char', ch: 'abc' }]);
  assert.deepEqual(parseAllKeys('a\x03\t\r\n\x7f'), [{ name: 'char', ch: 'a' }, { name: 'ctrl+c' }, { name: 'tab' }, { name: 'enter' }, { name: 'backspace' }]);
  assert.deepEqual(parseAllKeys('\r\x0a'), [{ name: 'enter' }]);
  assert.deepEqual(parseAllKeys('\x0d\x0d'), [{ name: 'enter' }, { name: 'enter' }]);
  assert.deepEqual(parseAllKeys('\x0a'), [{ name: 'enter' }]);
  assert.deepEqual(parseAllKeys('\x15\x0b\x17\x0c\x04'), [{ name: 'ctrl+u' }, { name: 'ctrl+k' }, { name: 'ctrl+w' }, { name: 'ctrl+l' }, { name: 'ctrl+d' }]);
  assert.deepEqual(parseAllKeys('\x1bx'), [{ name: 'alt', ch: 'x' }]);
  assert.equal(keyLabel({ name: 'char', ch: 'hi' }), 'hi');
  assert.equal(keyLabel({ name: 'enter' }), 'enter');
});

test('parseKeys handles bracketed paste and incomplete trailing sequences', () => {
  const paste = parseKeys('ab\x1b[200~line1\nline2\x1b[201~cd');
  assert.deepEqual(paste.keys, [
    { name: 'char', ch: 'ab' },
    { name: 'paste', ch: 'line1\nline2' },
    { name: 'char', ch: 'cd' },
  ]);
  assert.equal(paste.rest, '');

  // lone ESC stays in rest for the caller's timeout
  const lone = parseKeys('x\x1b');
  assert.deepEqual(lone.keys, [{ name: 'char', ch: 'x' }]);
  assert.equal(lone.rest, '\x1b');

  // incomplete CSI
  const partial = parseKeys('a\x1b[1');
  assert.deepEqual(partial.keys, [{ name: 'char', ch: 'a' }]);
  assert.equal(partial.rest, '\x1b[1');
  // completing it later
  const done = parseKeys(partial.rest + '5~');
  assert.deepEqual(done.keys, [{ name: 'f5' }]);
  assert.equal(done.rest, '');

  // incomplete paste waits for the terminator
  const openPaste = parseKeys('\x1b[200~abc');
  assert.deepEqual(openPaste.keys, []);
  assert.equal(openPaste.rest, '\x1b[200~abc');
  const closedPaste = parseKeys(openPaste.rest + 'def\x1b[201~');
  assert.deepEqual(closedPaste.keys, [{ name: 'paste', ch: 'abcdef' }]);

  // unknown CSI finals are dropped silently, ESC ESC is escape
  assert.deepEqual(parseAllKeys('\x1b[<0;10;5M'), []);
  assert.deepEqual(parseAllKeys('\x1b\x1b'), [{ name: 'escape' }]);
  // SGR mouse: wheel up/down (64/65), horizontal wheel and clicks ignored
  assert.deepEqual(parseAllKeys('\x1b[<64;10;5M\x1b[<65;10;5M'), [{ name: 'wheelup' }, { name: 'wheeldown' }]);
  assert.deepEqual(parseAllKeys('\x1b[<66;10;5M\x1b[<67;10;5M\x1b[<65;10;5m'), []);
  // modifier-encoded cursor keys: CSI 1;<mod> A/B/C/D (mod-1: 1=Shift, 2=Alt, 4=Ctrl)
  assert.deepEqual(parseAllKeys('\x1b[1;2A\x1b[1;2B\x1b[1;5A\x1b[1;5B\x1b[1;3A\x1b[1;4B\x1b[1;6C'), [
    { name: 'shift+up' },
    { name: 'shift+down' },
    { name: 'ctrl+up' },
    { name: 'ctrl+down' },
    { name: 'alt+up' },
    { name: 'alt+shift+down' },
    { name: 'ctrl+shift+right' },
  ]);
});
