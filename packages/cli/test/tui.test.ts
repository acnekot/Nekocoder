import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { anthropicSSE, anthropicResponse, makeTempDir, mockConfig, startMockServer } from '../../core/test/helpers.ts';
import { AppTUI } from '../src/tui/app-tui.ts';
import { parseArgs } from '../src/args.ts';
import { plainTheme, stripAnsi } from '../src/theme.ts';

class FakeStdin extends EventEmitter {
  isTTY = true;
  rawMode = false;
  setRawMode(v: boolean): this {
    this.rawMode = v;
    return this;
  }
  resume(): this {
    return this;
  }
  pause(): this {
    return this;
  }
  send(data: string | Buffer): void {
    this.emit('data', typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
  }
}

class FakeStdout extends EventEmitter {
  isTTY = true;
  columns = 100;
  rows = 30;
  chunks: string[] = [];
  output = '';
  write(s: string): boolean {
    this.chunks.push(s);
    this.output += s;
    return true;
  }
}

function frameOf(stdout: FakeStdout): string {
  const parts = stdout.output.split('\x1b[?2026h');
  return stripAnsi(parts[parts.length - 1] ?? '').replace(/\r\n/g, '\n');
}

function frameLines(stdout: FakeStdout): string[] {
  return frameOf(stdout).split('\n');
}

function startTui(opts: { config: ReturnType<typeof mockConfig>; cwd: string; argv?: string[] }): { tui: AppTUI; stdin: FakeStdin; stdout: FakeStdout; done: Promise<number> } {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout();
  const args = parseArgs(opts.argv ?? []);
  const tui = new AppTUI({
    cwd: opts.cwd,
    config: opts.config,
    args,
    theme: plainTheme,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
  });
  const done = tui.run();
  return { tui, stdin, stdout, done };
}

async function waitFor(cond: () => boolean, timeoutMs = 8000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

const idle = (stdout: FakeStdout) => () => {
  const lines = frameLines(stdout);
  return (lines[lines.length - 1] ?? '').includes('次请求');
};

test('TUI: header layout, placeholder hint, cursor placement, streaming turn and Ctrl+C quit', { timeout: 30000 }, async (t) => {
  const server = await startMockServer(() => anthropicResponse({ text: 'Hello **world**\n\n- item one', usage: { input: 100, output: 20, cacheRead: 50, cacheWrite: 10 } }));
  try {
    const home = makeTempDir('neko-home-');
    const work = makeTempDir('neko-work-');
    const config = mockConfig(home, server.url);
    const { tui, stdin, stdout, done } = startTui({ config, cwd: work });
    t.after(async () => {
      tui.stop(0);
      await done.catch(() => undefined);
    });

    await waitFor(() => frameOf(stdout).includes('nekocoder v0.1'), 5000, 'first paint');
    let lines = frameLines(stdout);
    assert.ok(lines[0].includes('nekocoder v0.1'), lines[0]);
    assert.ok(lines[0].includes('Model: mock (mock-model)'), lines[0]);
    assert.ok(lines[0].includes('Ctx: ') && lines[0].includes('/ 400k') && lines[0].includes('(Cache 0%)'), lines[0]);
    assert.ok(lines[1].includes('Mode: [NORMAL]') && lines[1].includes('GUI: [OFF]') && lines[1].includes(`Workspace: ${work}`), lines[1]);
    assert.ok(lines[2].startsWith('────'), 'separator row');
    const frame0 = frameOf(stdout);
    assert.ok(frame0.includes('> 输入指令，/ 查看命令，Esc 中断当前生成，Shift+Tab 切换模式'), 'placeholder hint');
    assert.ok(frame0.includes('会话 ') && frame0.includes('0 次请求'), 'idle status line');
    assert.ok(stdout.output.includes('\x1b[?1049h'), 'alternate screen entered');
    assert.ok(stdout.output.includes('\x1b[?2004h'), 'bracketed paste enabled');
    assert.ok(stdout.output.includes('\x1b[?2026h'), 'synchronized output used');
    // hardware cursor placed on the input row (0-based row = 4 + bodyH, bodyH = 30-6 = 24 → 1-based 29, col 3)
    assert.ok(stdout.output.includes('\x1b[29;3H\x1b[?25h'), 'cursor anchored in input editor');
    assert.equal(stdin.rawMode, true);

    stdin.send('hello there\r');
    await waitFor(() => frameOf(stdout).includes('Hello world'), 8000, 'assistant text rendered');
    await waitFor(idle(stdout), 8000, 'turn end');
    const frame1 = frameOf(stdout);
    assert.ok(frame1.includes('> hello there'), 'user prompt rendered');
    assert.ok(frame1.includes('Hello world'), 'markdown rendered without ** markers');
    assert.ok(frame1.includes('• item one'), 'list rendered');
    assert.ok(frame1.includes('1 次请求'), 'stats updated');
    assert.ok(frame1.includes('(Cache 31%)'), 'cache hit rate from last usage in header (50 / 160)');
    assert.ok(!frame1.includes('Hello **world**'));
    assert.equal(server.requests.length, 1);

    // Ctrl+C once arms the quit confirmation, twice within the window quits
    stdin.send('\x03');
    await waitFor(() => frameOf(stdout).includes('再按一次 Ctrl+C 退出'), 3000, 'ctrl+c arm');
    stdin.send('\x03');
    const code = await done;
    assert.equal(code, 0);
    assert.ok(stdout.output.endsWith('\x1b[?25h\x1b[?2004l\x1b[0m\x1b[?1049l'), 'screen restored on exit');
    assert.equal(stdin.rawMode, false);
  } finally {
    await server.close();
  }
});

test('TUI: edit approval shows colored diff + choices; y applies, n denies, e sends feedback', { timeout: 40000 }, async (t) => {
  let n = 0;
  const server = await startMockServer((req) => {
    n++;
    if (n === 1) return anthropicResponse({ toolCalls: [{ id: 'toolu_edit1', name: 'edit_file', input: { path: 'hello.txt', old_string: 'hello', new_string: 'goodbye' } }] });
    if (n === 2) return anthropicResponse({ text: 'Edit applied.' });
    if (n === 3) return anthropicResponse({ toolCalls: [{ id: 'toolu_edit2', name: 'edit_file', input: { path: 'hello.txt', old_string: 'goodbye', new_string: 'nope' } }] });
    if (n === 4) return anthropicResponse({ text: 'Understood, not editing.' });
    if (n === 5) return anthropicResponse({ toolCalls: [{ id: 'toolu_edit3', name: 'edit_file', input: { path: 'hello.txt', old_string: 'goodbye', new_string: 'again' } }] });
    void req;
    return anthropicResponse({ text: 'Adjusted.' });
  });
  try {
    const home = makeTempDir('neko-home-');
    const work = makeTempDir('neko-work-');
    const file = path.join(work, 'hello.txt');
    fs.writeFileSync(file, 'hello world');
    const config = mockConfig(home, server.url);
    const { tui, stdin, stdout, done } = startTui({ config, cwd: work });
    t.after(async () => {
      tui.stop(0);
      await done.catch(() => undefined);
    });
    await waitFor(() => frameOf(stdout).includes('nekocoder v0.1'), 5000, 'first paint');

    // ── turn 1: allow once ──
    stdin.send('edit hello.txt\r');
    await waitFor(() => frameOf(stdout).includes('[y] 允许本次'), 8000, 'approval prompt');
    let frame = frameOf(stdout);
    assert.ok(frame.includes('✎ 提议修改 hello.txt (+1 / -1)'), 'approval title with summary');
    assert.ok(frame.includes('[L1]'), 'permission level shown next to the title');
    assert.ok(frame.includes('-hello world') && frame.includes('+goodbye world'), 'diff preview lines');
    assert.ok(frame.includes('[y] 允许本次  [a] 本会话自动允许编辑  [n] 拒绝  [e] 附带修改意见'), 'choices line');
    assert.ok(frame.includes('⏸ 等待审批'), 'status shows approval');
    assert.ok(frame.includes('[edit_file]'), 'tool card visible while waiting');
    assert.ok(stdout.output.includes('\x1b[?25l'), 'hardware cursor hidden during approval');
    // ESC alone must not cancel immediately — there's no lone ESC in this frame
    stdin.send('y');
    await waitFor(() => frameOf(stdout).includes('Edit applied.'), 8000, 'turn 1 answer');
    await waitFor(idle(stdout), 8000, 'turn 1 end');
    frame = frameOf(stdout);
    assert.equal(fs.readFileSync(file, 'utf8'), 'goodbye world');
    assert.ok(frame.includes('Edit applied.'));
    assert.ok(frame.includes('[edit_file] edit hello.txt (+1 / -1) ··· '), 'finished tool card');
    assert.ok(frame.includes('✓'));
    assert.ok(!frame.includes('[y] 允许本次'), 'approval prompt removed after decision');
    assert.ok(JSON.stringify(server.requests[1].json.messages).includes('goodbye world'), 'edited content reached the model');

    // ── turn 2: deny with n ──
    stdin.send('edit it again\r');
    await waitFor(() => frameOf(stdout).includes('[y] 允许本次'), 8000, 'second approval prompt');
    stdin.send('n');
    await waitFor(() => frameOf(stdout).includes('Understood, not editing.'), 8000, 'turn 2 answer');
    await waitFor(idle(stdout), 8000, 'turn 2 end');
    frame = frameOf(stdout);
    assert.equal(fs.readFileSync(file, 'utf8'), 'goodbye world', 'denied edit left the file untouched');
    assert.ok(frame.includes('Understood, not editing.'));
    assert.ok(frame.includes('✗') && frame.includes('User denied'), 'denied tool card shows failure reason');
    assert.ok(JSON.stringify(server.requests[3].json.messages).includes('User denied'), 'denial reason sent back as tool_result');

    // ── turn 3: attach feedback with e ──
    stdin.send('try editing\r');
    await waitFor(() => frameOf(stdout).includes('[y] 允许本次'), 8000, 'third approval prompt');
    stdin.send('e');
    await waitFor(() => frameOf(stdout).includes('修改意见 ›'), 3000, 'feedback editor');
    frame = frameOf(stdout);
    assert.ok(frame.includes('Enter 提交反馈给模型'), 'feedback hint');
    stdin.send('use UPPERCASE only');
    await waitFor(() => frameOf(stdout).includes('use UPPERCASE only'), 3000, 'feedback text visible');
    stdin.send('\r');
    await waitFor(() => frameOf(stdout).includes('Adjusted.'), 8000, 'turn 3 answer');
    await waitFor(idle(stdout), 8000, 'turn 3 end');
    frame = frameOf(stdout);
    assert.equal(fs.readFileSync(file, 'utf8'), 'goodbye world');
    assert.ok(frame.includes('Adjusted.'));
    assert.ok(frame.includes('User feedback: use UPPERCASE only'), 'feedback echoed in tool error card');
    assert.ok(JSON.stringify(server.requests[5].json.messages).includes('User feedback: use UPPERCASE only'), 'feedback forwarded to the model');
    assert.equal(server.requests.length, 6);

    stdin.send('\x04'); // Ctrl+D quits when the input is empty
    assert.equal(await done, 0);
  } finally {
    await server.close();
  }
});

test('TUI: Shift+Tab modes, slash popup/completion, /help, /cost, /model picker, /plan, /clear, /nope', { timeout: 30000 }, async (t) => {
  const server = await startMockServer(() => anthropicResponse({ text: 'ok' }));
  try {
    const home = makeTempDir('neko-home-');
    const work = makeTempDir('neko-work-');
    const config = mockConfig(home, server.url, { models: { fast: { provider: 'mock', model: 'fast-model' } } });
    const { tui, stdin, stdout, done } = startTui({ config, cwd: work });
    t.after(async () => {
      tui.stop(0);
      await done.catch(() => undefined);
    });
    await waitFor(() => frameOf(stdout).includes('nekocoder v0.1'), 5000, 'first paint');
    const frames = () => frameOf(stdout);

    // Shift+Tab cycles NORMAL → AUTO-EDIT → PLAN → NORMAL
    stdin.send('\x1b[Z');
    await waitFor(() => frames().includes('Mode: [AUTO-EDIT]'), 3000, 'auto-edit mode');
    assert.ok(frames().includes('模式已切换为 AUTO-EDIT'));
    stdin.send('\x1b[Z');
    await waitFor(() => frames().includes('Mode: [PLAN]'), 3000, 'plan mode');
    stdin.send('\x1b[Z');
    await waitFor(() => frames().includes('Mode: [NORMAL]'), 3000, 'normal mode');

    // slash completion popup: type "/he" → candidate /help; Tab completes with a trailing space
    stdin.send('/he');
    await waitFor(() => frames().includes('查看快捷键与命令说明'), 3000, 'slash popup');
    assert.ok(frames().includes('/help'));
    stdin.send('\t');
    await waitFor(() => frames().includes('> /help '), 3000, 'tab completion');
    stdin.send('\r');
    await waitFor(() => frames().includes('快捷键与命令') && frames().includes('/compact [焦点]'), 3000, 'help output');

    // unknown command
    stdin.send('/nope\r');
    await waitFor(() => frames().includes('未知命令 /nope'), 3000, 'unknown command notice');

    // /plan toggles plan mode on then off
    stdin.send('/plan\r');
    await waitFor(() => frames().includes('Mode: [PLAN]'), 3000, '/plan on');
    stdin.send('/plan\r');
    await waitFor(() => frames().includes('Mode: [NORMAL]'), 3000, '/plan off');

    // /cost prints the cost summary
    stdin.send('/cost\r');
    await waitFor(() => frames().includes('Session cost estimate'), 3000, '/cost output');
    assert.ok(frames().includes('Cache hit rate: 0.0%'));

    // /gui validation message
    stdin.send('/gui\r');
    await waitFor(() => frames().includes('用法: /gui on | off'), 3000, 'gui usage');

    // /model with no args opens the picker; pick "fast"
    stdin.send('/model\r');
    await waitFor(() => frames().includes('/model 选择模型'), 3000, 'model picker');
    const pickerFrame = frames();
    assert.ok(pickerFrame.includes('mock') && pickerFrame.includes('fast') && pickerFrame.includes('fast-model'));
    stdin.send('\x1b[B'); // down
    await waitFor(() => frames().includes('▸  fast') || frames().includes('▸ fast'), 3000, 'picker selection moved');
    stdin.send('\r');
    await waitFor(() => frames().includes('Model: fast (fast-model)'), 3000, 'model switched');
    assert.ok(frames().includes('模型已切换为 fast'));

    // /model with an explicit unknown alias warns
    stdin.send('/model does-not-exist\r');
    await waitFor(() => frames().includes('未知模型别名 "does-not-exist"'), 3000, 'unknown model warning');

    // /clear starts a new session and resets the transcript
    const before = /会话 (\S+) ·/.exec(frames())?.[1];
    assert.ok(before, 'session id shown in status line');
    stdin.send('/clear\r');
    await waitFor(() => frames().includes('Started a new session'), 3000, 'clear notice');
    const after = /会话 (\S+) ·/.exec(frames())?.[1];
    assert.ok(after && after !== before, 'new session id after /clear');
    assert.ok(!frames().includes('/model 选择模型'), 'picker closed');

    // Ctrl+L forces a repaint (clear screen)
    const lenBefore = stdout.output.length;
    stdin.send('\x0c');
    await waitFor(() => stdout.output.slice(lenBefore).includes('\x1b[2J'), 3000, 'ctrl+l repaint');

    // empty input + Ctrl+C twice quits
    stdin.send('\x03');
    stdin.send('\x03');
    assert.equal(await done, 0);
    assert.equal(server.requests.filter((r) => r.method === 'POST').length, 0, 'slash commands did not call the model');
  } finally {
    await server.close();
  }
});

test('TUI: Esc aborts a streaming turn (lone-ESC timer) and the correction goes through next', { timeout: 30000 }, async (t) => {
  const sseEv = (event: string, data: object): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const part1 =
    sseEv('message_start', { type: 'message_start', message: { id: 'msg_slow', type: 'message', role: 'assistant', model: 'mock', content: [], usage: { input_tokens: 50, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }) +
    sseEv('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) +
    sseEv('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Partial ' } });
  const bodies: string[] = [];
  const timers: NodeJS.Timeout[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      bodies.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (bodies.length === 1) {
        res.write(part1);
        const t = setInterval(() => {
          try {
            res.write(': keep-alive\n\n');
          } catch {
            // ignore
          }
        }, 150);
        timers.push(t);
        res.on('close', () => clearInterval(t));
      } else {
        res.end(anthropicSSE({ text: 'Correction applied.' }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const home = makeTempDir('neko-home-');
    const work = makeTempDir('neko-work-');
    const config = mockConfig(home, url);
    const { tui, stdin, stdout, done } = startTui({ config, cwd: work });
    t.after(async () => {
      tui.stop(0);
      await done.catch(() => undefined);
    });
    await waitFor(() => frameOf(stdout).includes('nekocoder v0.1'), 5000, 'first paint');

    stdin.send('long task\r');
    await waitFor(() => frameOf(stdout).includes('Partial'), 8000, 'partial stream');
    assert.ok(frameOf(stdout).includes('生成中') || frameOf(stdout).includes('思考中'), 'busy status visible');

    // lone ESC byte → flushed as escape after ~40ms → aborts
    stdin.send('\x1b');
    await waitFor(() => frameOf(stdout).includes('已中断当前生成'), 8000, 'abort notice');
    await waitFor(idle(stdout), 8000, 'idle after abort');
    assert.ok(frameOf(stdout).includes('Partial'), 'partial assistant text kept in the transcript');

    // queued correction: type while busy, Enter queues it, it is auto-sent after abort
    // (here the loop is idle again, so we test the queue while a second slow turn... instead send directly)
    stdin.send('actually answer fully\r');
    await waitFor(() => frameOf(stdout).includes('Correction applied.'), 8000, 'corrected answer');
    await waitFor(idle(stdout), 8000, 'final idle');
    assert.equal(bodies.length, 2);
    const second = JSON.parse(bodies[1]);
    const flat = JSON.stringify(second.messages);
    assert.ok(flat.includes('actually answer fully'));
    assert.ok(flat.includes('Partial'), 'partial answer is part of the replayed history');

    stdin.send('\x04');
    assert.equal(await done, 0);
  } finally {
    for (const t of timers) clearInterval(t);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('TUI: queueing a correction while busy auto-submits after abort', { timeout: 30000 }, async (t) => {
  const sseEv = (event: string, data: object): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const part1 =
    sseEv('message_start', { type: 'message_start', message: { id: 'msg_slow', type: 'message', role: 'assistant', model: 'mock', content: [], usage: { input_tokens: 50, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }) +
    sseEv('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) +
    sseEv('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Partial ' } });
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      bodies.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (bodies.length === 1) {
        res.write(part1);
        const t = setInterval(() => {
          try {
            res.write(': keep-alive\n\n');
          } catch {
            // ignore
          }
        }, 150);
        res.on('close', () => clearInterval(t));
      } else {
        res.end(anthropicSSE({ text: 'Queued correction handled.' }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const home = makeTempDir('neko-home-');
    const work = makeTempDir('neko-work-');
    const config = mockConfig(home, url);
    const { tui, stdin, stdout, done } = startTui({ config, cwd: work });
    t.after(async () => {
      tui.stop(0);
      await done.catch(() => undefined);
    });
    await waitFor(() => frameOf(stdout).includes('nekocoder v0.1'), 5000, 'first paint');

    stdin.send('long task\r');
    await waitFor(() => frameOf(stdout).includes('Partial'), 8000, 'partial stream');
    // type a correction while busy and press Enter → queued
    stdin.send('queued correction text\r');
    await waitFor(() => frameOf(stdout).includes('已排队'), 3000, 'queued notice');
    assert.ok(frameOf(stdout).includes('↳ 已排队 1 条'), 'status shows queue length');
    stdin.send('\x1b'); // abort
    await waitFor(() => frameOf(stdout).includes('Queued correction handled.'), 10000, 'queued turn executed');
    await waitFor(idle(stdout), 8000, 'idle after queued turn');
    assert.equal(bodies.length, 2);
    assert.ok(JSON.stringify(JSON.parse(bodies[1]).messages).includes('queued correction text'));
    assert.ok(!frameOf(stdout).includes('↳ 已排队'), 'queue drained');
    stdin.send('\x04');
    assert.equal(await done, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('TUI: --resume without id shows the session picker and restores history with tool cards', { timeout: 40000 }, async (t) => {
  let n = 0;
  const server = await startMockServer(() => {
    n++;
    if (n === 1) return anthropicResponse({ toolCalls: [{ id: 'toolu_read', name: 'read_file', input: { path: 'a.txt' } }] });
    return anthropicResponse({ text: 'File says hi.' });
  });
  try {
    const home = makeTempDir('neko-home-');
    const work = makeTempDir('neko-work-');
    fs.writeFileSync(path.join(work, 'a.txt'), 'hi from file');
    const config = mockConfig(home, server.url);

    // run 1: create a session with a tool call and a final answer
    const first = startTui({ config, cwd: work });
    t.after(async () => {
      first.tui.stop(0);
      await first.done.catch(() => undefined);
    });
    await waitFor(() => frameOf(first.stdout).includes('nekocoder v0.1'), 5000, 'first paint');
    first.stdin.send('read a.txt please\r');
    await waitFor(() => frameOf(first.stdout).includes('File says hi.'), 8000, 'first answer');
    await waitFor(idle(first.stdout), 8000, 'turn end');
    assert.ok(frameOf(first.stdout).includes('File says hi.'));
    first.stdin.send('\x04');
    assert.equal(await first.done, 0);
    assert.equal(server.requests.length, 2);

    // run 2: --resume with no id → picker lists the session
    const second = startTui({ config, cwd: work, argv: ['--resume'] });
    t.after(async () => {
      second.tui.stop(0);
      await second.done.catch(() => undefined);
    });
    await waitFor(() => frameOf(second.stdout).includes('/resume 选择要恢复的会话'), 5000, 'resume picker');
    await waitFor(() => frameOf(second.stdout).includes('read a.txt please'), 3000, 'session title listed');
    second.stdin.send('\r');
    await waitFor(() => frameOf(second.stdout).includes('已恢复会话'), 8000, 'session resumed');
    await waitFor(() => frameOf(second.stdout).includes('File says hi.'), 5000, 'restored assistant text');
    const frame = frameOf(second.stdout);
    assert.ok(frame.includes('> read a.txt please'), 'restored user prompt');
    assert.ok(frame.includes('[read_file] a.txt ··· 已归档 ✓'), 'restored tool card');
    assert.ok(frame.includes('Hi from file') || frame.includes('hi from file') || !frame.includes('[read_file] a.txt ··· 运行中'), 'restored card is not shown as running');
    assert.ok(frame.includes('2 次请求'), 'restored stats');
    // continuing the resumed session sends the old history to the model
    second.stdin.send('and now?\r');
    await waitFor(() => frameOf(second.stdout).includes('File says hi.') && frameOf(second.stdout).includes('3 次请求'), 8000, 'continued turn');
    const lastBody = JSON.stringify(server.requests[server.requests.length - 1].json.messages);
    assert.ok(lastBody.includes('read a.txt please') && lastBody.includes('hi from file') && lastBody.includes('and now?'));
    second.stdin.send('\x04');
    assert.equal(await second.done, 0);
  } finally {
    await server.close();
  }
});

test('TUI: /model hot-loads the gateway model list, switches, persists aliases, refreshes on reopen', { timeout: 30000 }, async (t) => {
  interface GatewayModel {
    id: string;
    display_name?: string;
    context_window?: number;
    max_output_tokens?: number;
    tool_call?: boolean;
    modalities?: { input: string[] };
  }
  let gatewayModels: GatewayModel[] = [
    { id: 'mock-model', display_name: 'Configured upstream' }, // already covered by the "mock" alias
    { id: 'gw-alpha', display_name: 'Gateway Alpha', context_window: 512_000, max_output_tokens: 16_000, tool_call: true, modalities: { input: ['text', 'image'] } },
    { id: 'gw-beta', context_window: 200_000 },
  ];
  let modelsFetches = 0;
  const server = await startMockServer((req) => {
    if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
      modelsFetches++;
      return { status: 200, body: JSON.stringify({ data: gatewayModels }) };
    }
    return anthropicResponse({ text: 'ok' });
  });
  try {
    const home = makeTempDir('neko-home-');
    const work = makeTempDir('neko-work-');
    // config.json on disk so discovered aliases can be persisted (unrelated keys must survive)
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ customNote: 'keep-me', models: {} }, null, 2));
    const config = mockConfig(home, server.url);
    const { tui, stdin, stdout, done } = startTui({ config, cwd: work });
    t.after(async () => {
      tui.stop(0);
      await done.catch(() => undefined);
    });
    await waitFor(() => frameOf(stdout).includes('nekocoder v0.1'), 5000, 'first paint');
    const frames = () => frameOf(stdout);

    // open picker: configured aliases are usable immediately, gateway models are merged in when the fetch lands
    stdin.send('/model\r');
    await waitFor(() => frames().includes('/model 选择模型'), 3000, 'model picker opening');
    await waitFor(() => frames().includes('gw-alpha') && frames().includes('gw-beta') && frames().includes('网关返回 3 个模型'), 5000, 'gateway models merged');
    const pickerFrame = frames();
    assert.ok(pickerFrame.includes('Gateway Alpha'), 'display name in detail');
    assert.ok(pickerFrame.includes('ctx 512k'), 'context window hint: ' + pickerFrame);
    assert.ok(pickerFrame.includes('gateway-model') || pickerFrame.includes('网关模型'), 'gateway origin marked');
    const mockModelLines = pickerFrame.split('\n').filter((l) => l.includes('mock-model'));
    assert.equal(mockModelLines.length, 2, 'configured upstream model is not duplicated in the gateway section');

    // select the discovered model → switches immediately, registers an alias and persists it
    stdin.send('\x1b[B'); // down: mock → gw-alpha
    await waitFor(() => /▸\s+gw-alpha/.test(frames()), 3000, 'selection on gw-alpha');
    stdin.send('\r');
    await waitFor(() => frames().includes('Model: gw-alpha  |'), 5000, 'switched to gateway model');
    assert.ok(frames().includes('模型已切换为 gw-alpha'));
    assert.ok(frames().includes('已将网关模型 gw-alpha 保存为模型别名 "gw-alpha"'));
    const disk = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    assert.equal(disk.customNote, 'keep-me', 'unrelated config keys preserved');
    assert.equal(disk.models['gw-alpha'].provider, 'mock');
    assert.equal(disk.models['gw-alpha'].model, 'gw-alpha');
    assert.equal(disk.models['gw-alpha'].contextWindow, 512_000);
    assert.equal(disk.models['gw-alpha'].maxTokens, 2048, 'max tokens capped by the provider template');

    // /model <upstream-id> resolves names through the live gateway list too
    stdin.send('/model gw-beta\r');
    await waitFor(() => frames().includes('Model: gw-beta  |'), 5000, 'switched by gateway model id');
    assert.ok(frames().includes('模型已切换为 gw-beta'));
    const disk2 = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    assert.equal(disk2.models['gw-beta'].model, 'gw-beta');
    assert.equal(disk2.models['gw-beta'].contextWindow, 200_000);

    // /model still accepts an alias pointing at a gateway model after it was persisted
    stdin.send('/model gw-alpha\r');
    await waitFor(() => frames().includes('Model: gw-alpha  |'), 5000, 'switched back by alias');

    // hot refresh: a model added on the gateway later appears on the next /model open without restarting
    gatewayModels = [...gatewayModels, { id: 'gw-hot', display_name: 'Hot Added', context_window: 1_000_000 }];
    stdin.send('/model\r');
    await waitFor(() => frames().includes('gw-hot') && frames().includes('网关返回 4 个模型'), 5000, 'new gateway model shown without restart');
    stdin.send('\x1b'); // Esc closes the picker (lone-ESC flush timer)
    await waitFor(() => !frames().includes('/model 选择模型'), 3000, 'picker closed');
    assert.ok(modelsFetches >= 3, `gateway /models fetched live (${modelsFetches})`);
    assert.equal(server.requests.filter((r) => r.method === 'POST').length, 0, 'no model calls made');

    stdin.send('\x03');
    stdin.send('\x03');
    assert.equal(await done, 0);
  } finally {
    await server.close();
  }
});

test('TUI: live thinking streams in real time and stays above the answer', { timeout: 30000 }, async (t) => {
  const sseEv = (event: string, data: object): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      bodies.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        sseEv('message_start', { type: 'message_start', message: { id: 'msg_think', type: 'message', role: 'assistant', model: 'mock', content: [], usage: { input_tokens: 40, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }) +
          sseEv('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }) +
          sseEv('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Step one: inspect.' } }),
      );
      void (async () => {
        await wait(200);
        res.write(sseEv('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: ' Step two: conclude.' } }));
        await wait(300);
        res.write(
          sseEv('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } }) +
            sseEv('content_block_stop', { type: 'content_block_stop', index: 0 }) +
            sseEv('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }) +
            sseEv('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Final answer here.' } }),
        );
        await wait(250);
        res.write(
          sseEv('content_block_stop', { type: 'content_block_stop', index: 1 }) +
            sseEv('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } }) +
            sseEv('message_stop', { type: 'message_stop' }),
        );
        res.end();
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const home = makeTempDir('neko-home-');
    const work = makeTempDir('neko-work-');
    const config = mockConfig(home, url);
    const { tui, stdin, stdout, done } = startTui({ config, cwd: work });
    t.after(async () => {
      tui.stop(0);
      await done.catch(() => undefined);
    });
    await waitFor(() => frameOf(stdout).includes('nekocoder v0.1'), 5000, 'first paint');
    const frames = () => frameOf(stdout);

    stdin.send('solve it\r');
    // first thinking delta is visible immediately, with a streaming cursor and busy status
    await waitFor(() => frames().includes('✻ Step one: inspect. ▍'), 5000, 'first thinking chunk live');
    const f1 = frames();
    assert.ok(f1.includes('思考中'), 'busy status while thinking');
    assert.ok(!f1.includes('Step two'), 'second chunk not there yet');
    // second delta appends to the same live thinking paragraph
    await waitFor(() => frames().includes('✻ Step one: inspect. Step two: conclude. ▍'), 5000, 'second thinking chunk live');
    assert.ok(!frames().includes('Final answer here.'), 'answer not started yet');
    // answer starts streaming: thinking stays above it without the cursor, answer gets the cursor
    await waitFor(() => frames().includes('Final answer here. ▍'), 5000, 'answer streaming with cursor');
    const mid = frames();
    assert.ok(mid.includes('生成中'), 'busy status while generating');
    const midLines = mid.split('\n');
    const thinkIdx = midLines.findIndex((l) => l.includes('Step one: inspect. Step two: conclude.'));
    const ansIdx = midLines.findIndex((l) => l.includes('Final answer here.'));
    assert.ok(thinkIdx >= 0, 'thinking still visible while answering');
    assert.ok(ansIdx > thinkIdx, 'thinking is rendered above the answer');
    assert.ok(!midLines[thinkIdx].includes('▍'), 'thinking cursor removed once the answer streams');
    assert.ok(midLines[ansIdx].includes('▍'), 'answer carries the streaming cursor');
    assert.ok(midLines[ansIdx - 1].trim() === '', 'blank line separates thinking from the answer');
    assert.ok(!midLines.some((l) => l.trim() === '▍'), 'no stray cursor-only line');
    // final state: both thinking and answer remain, no cursor
    await waitFor(idle(stdout), 8000, 'turn end');
    const finalFrame = frames();
    assert.ok(finalFrame.includes('✻ Step one: inspect. Step two: conclude.'));
    assert.ok(finalFrame.includes('Final answer here.'));
    assert.ok(!finalFrame.includes('▍'), 'streaming cursor gone after completion');
    assert.equal(bodies.length, 1);
    stdin.send('\x04');
    assert.equal(await done, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('TUI: transcript scrolls with PageUp/PageDown, mouse wheel and Shift/Ctrl/Alt+arrows', { timeout: 30000 }, async (t) => {
  const paragraphs = Array.from({ length: 40 }, (_, i) => `line ${String(i + 1).padStart(2, '0')}`);
  const server = await startMockServer(() => anthropicResponse({ text: paragraphs.join('\n\n') }));
  try {
    const home = makeTempDir('neko-home-');
    const work = makeTempDir('neko-work-');
    const config = mockConfig(home, server.url);
    const { tui, stdin, stdout, done } = startTui({ config, cwd: work });
    t.after(async () => {
      tui.stop(0);
      await done.catch(() => undefined);
    });
    await waitFor(() => frameOf(stdout).includes('nekocoder v0.1'), 5000, 'first paint');
    const frames = () => frameOf(stdout);
    // mouse reporting is enabled on enter so wheel/trackpad events reach the app
    assert.ok(stdout.output.includes('\x1b[?1000h') && stdout.output.includes('\x1b[?1006h'), 'SGR mouse tracking enabled');
    // body rows (3..26 at 100x30) have blank padding above and below the transcript
    let lines = frameLines(stdout);
    assert.equal(lines[3], '', 'blank padding row above transcript');
    assert.equal(lines[26], '', 'blank padding row below transcript');

    stdin.send('dump it\r');
    await waitFor(idle(stdout), 8000, 'turn end');
    await waitFor(() => frames().includes('line 40'), 3000, 'tail visible');
    lines = frameLines(stdout);
    assert.ok(!frames().includes('line 01'), 'head not visible at bottom scroll position');
    assert.equal(lines[3], '', 'padding row kept after turn');
    assert.equal(lines[26], '', 'bottom padding row kept');

    // send a key sequence and wait until the repainted frame satisfies a predicate
    const send = async (seq: string, pred: () => boolean, label: string) => {
      stdin.send(seq);
      await waitFor(pred, 3000, label);
    };

    // mouse wheel up: 3 lines older, indicator appears, tail scrolls out of view
    await send('\x1b[<64;10;10M', () => frames().includes('↕ 上滚 3 行'), 'wheelup 3');
    assert.ok(!frames().includes('line 40'), 'tail moved below the viewport');
    assert.ok(frames().includes('上滚 3 行 · PageDown/滚轮下滚回到底部'), 'scroll indicator hint');
    // Shift+Up = 1 line, Ctrl+Up / Alt+Up = 3 lines
    await send('\x1b[1;2A', () => frames().includes('上滚 4 行'), 'shift+up');
    await send('\x1b[1;5A', () => frames().includes('上滚 7 行'), 'ctrl+up');
    await send('\x1b[1;3A', () => frames().includes('上滚 10 行'), 'alt+up');
    // wheel down = 3 lines back toward the tail
    await send('\x1b[<65;10;10M', () => frames().includes('上滚 7 行'), 'wheeldown');
    // PageUp = viewport step (bodyH 24 → 21 lines)
    await send('\x1b[5~', () => frames().includes('上滚 28 行'), 'pageup');
    // scroll to the very top: clamps at the content start, indicator shows the max
    stdin.send('\x1b[5~'.repeat(4));
    await waitFor(() => frames().includes('line 01') && /↕ 上滚 \d+ 行/.test(frames()), 3000, 'scrolled to top');
    assert.ok(frames().includes('输入任务开始'), 'welcome line at the top is visible again');
    assert.ok(!frames().includes('line 40'), 'tail not visible at top');
    const maxN = Number(/↕ 上滚 (\d+) 行/.exec(frames())![1]);
    assert.ok(maxN > 28, `clamped indicator reports the max (${maxN})`);
    // scrolling further up keeps the clamped offset
    const lenBefore = stdout.output.length;
    stdin.send('\x1b[<64;10;10M');
    await waitFor(() => stdout.output.length !== lenBefore, 3000, 'repaint on clamped wheelup');
    assert.ok(frames().includes(`↕ 上滚 ${maxN} 行`), 'offset stays clamped at max');
    // Shift+Down = 1 line back toward the tail; wheeldown/PageDown return to the bottom
    await send('\x1b[1;2B', () => frames().includes(`↕ 上滚 ${maxN - 1} 行`), 'shift+down');
    stdin.send('\x1b[6~'.repeat(8));
    await waitFor(() => !frames().includes('上滚') && frames().includes('line 40'), 3000, 'back to bottom');
    assert.ok(!/▍/.test(frames()));
    stdin.send('\x04');
    assert.equal(await done, 0);
  } finally {
    await server.close();
  }
});
