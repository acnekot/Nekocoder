import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { TaskStore } from '@nekocoder/core';
import { anthropicResponse, anthropicSSE, makeTempDir, mockConfig, startMockServer, type RecordedRequest } from '../../core/test/helpers.ts';
import { AppTUI } from '../src/tui/app-tui.ts';
import { parseArgs } from '../src/args.ts';
import { plainTheme, stripAnsi } from '../src/theme.ts';

// ───────────────────────────── harness ─────────────────────────────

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
  columns = 160;
  rows = 40;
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

function startTui(opts: {
  config: ReturnType<typeof mockConfig>;
  cwd: string;
  argv?: string[];
  cols?: number;
  rows?: number;
}): { tui: AppTUI; stdin: FakeStdin; stdout: FakeStdout; done: Promise<number> } {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout();
  stdout.columns = opts.cols ?? 160;
  stdout.rows = opts.rows ?? 40;
  const args = parseArgs(opts.argv ?? []);
  assert.deepEqual(args.errors, [], 'CLI args must parse cleanly');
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

async function waitFor(cond: () => boolean, timeoutMs = 10000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

function isIdle(stdout: FakeStdout): boolean {
  const lines = frameLines(stdout);
  return (lines[lines.length - 1] ?? '').includes('次请求');
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo(files: Record<string, string> = { 'a.txt': 'one\ntwo\n' }): string {
  const dir = makeTempDir('neko-repo-');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content, 'utf8');
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

function toolNames(req: RecordedRequest): string[] {
  const tools = req.json?.tools;
  return Array.isArray(tools) ? tools.map((t: { name?: string }) => String(t?.name ?? '')) : [];
}

function editCall(id: string, file: string, oldStr: string, newStr: string) {
  return { id, name: 'edit_file', input: { path: file, old_string: oldStr, new_string: newStr } };
}

function reportCall(id: string, input: Record<string, unknown>) {
  return { id, name: 'task_report', input };
}

function shellCall(id: string, command: string) {
  return { id, name: 'run_shell', input: { command } };
}

// ───────────────────────────── tests ─────────────────────────────

test('TUI tasks: header badge, task panel, live view, review (reject/accept/comment/save) and merge', { timeout: 60000 }, async (t) => {
  const repo = initRepo();
  const home = makeTempDir('neko-home-');
  let childCalls = 0;
  let mainCalls = 0;
  const server = await startMockServer((req) => {
    if (toolNames(req).includes('task_report')) {
      childCalls++;
      if (childCalls === 1) return anthropicResponse({ toolCalls: [editCall('e1', 'a.txt', 'one', 'ONE')], usage: { input: 100, output: 10 } });
      if (childCalls === 2)
        return anthropicResponse({
          toolCalls: [reportCall('r1', { summary: 'changed one to ONE', files_changed: ['a.txt'], tests: [{ command: 'echo ok', result: 'pass' }] })],
          usage: { input: 120, output: 20 },
        });
      throw new Error(`unexpected child call ${childCalls}`);
    }
    mainCalls++;
    if (mainCalls === 1)
      return anthropicResponse({
        toolCalls: [{ id: 'm1', name: 'task_create', input: { title: 'uppercase one', brief: { goal: 'Change "one" to "ONE" in a.txt' } } }],
        usage: { input: 100, output: 10 },
      });
    if (mainCalls === 2) return anthropicResponse({ text: 'Delegated.', usage: { input: 120, output: 10 } });
    throw new Error(`unexpected main call ${mainCalls}`);
  });
  try {
    const config = mockConfig(home, server.url);
    const { tui, stdin, stdout, done } = startTui({ config, cwd: repo, argv: ['--yolo'] });
    t.after(async () => {
      tui.stop(0);
      await done.catch(() => undefined);
    });
    await waitFor(() => frameOf(stdout).includes('nekocoder v0.1'), 5000, 'first paint');

    // main delegates through task_create; the child edits and reports
    stdin.send('create a task\r');
    await waitFor(() => frameOf(stdout).includes('Tasks 0▶ 1⏸ 0✓'), 20000, 'header badge shows waiting task');
    const info = tui.manager.list()[0];
    assert.ok(info && info.state === 'review', `task should be in review: ${JSON.stringify(tui.manager.list())}`);
    const id = info!.id;
    let frame = frameOf(stdout);
    assert.ok(frame.includes(`[任务 ${id}] review · uppercase one`), `state notice in transcript:\n${frame}`);
    assert.ok(frame.includes('Delegated.'), 'main answer visible');
    assert.ok(frameLines(stdout)[1].includes('Tasks 0▶ 1⏸ 0✓'), 'tasks badge on header line 2');

    // Ctrl+T opens the task panel
    stdin.send('\x14');
    await waitFor(() => frameOf(stdout).includes('任务面板 · 共 1'), 5000, 'task panel');
    frame = frameOf(stdout);
    assert.ok(frame.includes('▶ 0') && frame.includes('⏸ 1') && frame.includes('✓ 0'), `panel counts:\n${frame}`);
    assert.ok(frame.includes(`▸ ${id}`), 'selected task row');
    assert.ok(frame.includes('uppercase one') && frame.includes('review'), 'task row details');
    assert.ok(frame.includes('视图: 任务面板'), 'status line shows panel view');

    // Enter opens the live task view
    stdin.send('\r');
    await waitFor(() => frameOf(stdout).includes('给任务发消息'), 5000, 'live task view');
    frame = frameOf(stdout);
    assert.ok(frame.includes(`任务 ${id} · uppercase one`), 'live view header');
    assert.ok(frame.includes('👀 review') && frame.includes('round 1'), 'live view badges');
    assert.ok(frame.includes('[edit_file]') && frame.includes('edit a.txt (+1 / -1)'), `child tool card:\n${frame}`);
    assert.ok(frame.includes('[task_report]'), 'child report tool card');
    assert.ok(frame.includes(`视图: 任务 ${id} · uppercase one`), 'status line shows live view title');
    assert.ok(frame.includes('Ctrl+R 审阅'), 'review shortcut hint while in review state');

    // Esc closes the view back to the transcript
    stdin.send('\x1b');
    await waitFor(() => isIdle(stdout) && frameOf(stdout).includes('Tasks 0▶ 1⏸ 0✓'), 5000, 'back to main transcript');

    // Ctrl+R opens the PR-style review view
    stdin.send('\x12');
    await waitFor(() => frameOf(stdout).includes('报告: changed one to ONE'), 8000, 'review view opened');
    frame = frameOf(stdout);
    assert.ok(frame.includes(`任务 ${id} · uppercase one`), 'review header');
    assert.ok(frame.includes('[pass] echo ok'), 'report tests');
    assert.ok(frame.includes('文件 (1)') && frame.includes('a.txt'), 'file list');
    assert.ok(frame.includes('-one') && frame.includes('+ONE'), 'diff lines');
    assert.ok(frame.includes('[a]接受 [x]拒绝 [c]评论 [r]要求修改 [m]合并'), `review footer keys:\n${frame}`);
    assert.ok(frame.includes('接受 0 / 拒绝 0'), 'decision counters');
    assert.ok(frame.includes('视图: 审阅 '), 'status line shows review view');

    // x rejects the current hunk, a accepts it (clears the rejection)
    stdin.send('x');
    await waitFor(() => frameOf(stdout).includes('接受 0 / 拒绝 1'), 5000, 'hunk rejected');
    frame = frameOf(stdout);
    assert.ok(frame.includes('未保存') && frame.includes(': 拒绝'), `reject flash:\n${frame}`);
    stdin.send('a');
    await waitFor(() => frameOf(stdout).includes('接受 1 / 拒绝 0'), 5000, 'hunk accepted');
    assert.ok(frameOf(stdout).includes('未保存'), 'decision still unsaved');

    // s saves the decision to task.jsonl
    stdin.send('s');
    await waitFor(() => frameOf(stdout).includes('决定已保存：接受 1 · 拒绝 0'), 5000, 'decision saved');
    const saved = TaskStore.find(home, id)?.record.decisions.at(-1);
    assert.ok(saved, 'decision recorded');
    assert.equal(saved!.accepted.length, 1);
    assert.equal(saved!.rejected.length, 0);

    // c starts a comment on the current hunk
    stdin.send('c');
    await waitFor(() => frameOf(stdout).includes('评论 a.txt'), 5000, 'comment prompt');
    frame = frameOf(stdout);
    assert.ok(frame.includes('Enter 保存评论 · Esc 取消评论'), 'comment footer');
    stdin.send('please add a test\r');
    await waitFor(() => /💬 c[a-z0-9]+ a\.txt:\d+ please add a test/.test(frameOf(stdout)), 5000, 'comment rendered in header');
    assert.match(frameOf(stdout), /Comment c[a-z0-9]+ added to task/);

    // m merges the accepted hunks into the main workspace (apply strategy)
    stdin.send('m');
    await waitFor(() => frameOf(stdout).includes(`已合并任务 ${id}`), 8000, 'merge notice');
    await waitFor(() => isIdle(stdout), 5000, 'back to transcript after merge');
    await waitFor(() => frameOf(stdout).includes('Tasks 0▶ 0⏸ 1✓'), 5000, 'merged badge');
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'ONE\ntwo\n');
    assert.equal(git(repo, 'status', '--porcelain'), 'M  a.txt');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), git(repo, 'log', '-1', '--format=%H'), 'apply strategy leaves HEAD untouched');
    assert.equal(tui.manager.list()[0].state, 'merged');

    stdin.send('\x04');
    assert.equal(await done, 0);
  } finally {
    await server.close();
  }
});

test('TUI tasks: /task new, review request-changes round 2, interdiff toggle and cumulative merge', { timeout: 60000 }, async (t) => {
  const repo = initRepo();
  const home = makeTempDir('neko-home-');
  let childCalls = 0;
  const server = await startMockServer((req) => {
    if (!toolNames(req).includes('task_report')) throw new Error('main model must not be called in this test');
    childCalls++;
    if (childCalls === 1) return anthropicResponse({ toolCalls: [editCall('e1', 'a.txt', 'two', 'TWO')], usage: { input: 100, output: 10 } });
    if (childCalls === 2)
      return anthropicResponse({
        toolCalls: [reportCall('r1', { summary: 'changed two to TWO', files_changed: ['a.txt'] })],
        usage: { input: 120, output: 20 },
      });
    if (childCalls === 3) return anthropicResponse({ toolCalls: [editCall('e2', 'a.txt', 'one', 'ONE')], usage: { input: 110, output: 10 } });
    if (childCalls === 4)
      return anthropicResponse({
        toolCalls: [reportCall('r2', { summary: 'changed one to ONE', files_changed: ['a.txt'] })],
        usage: { input: 130, output: 20 },
      });
    throw new Error(`unexpected child call ${childCalls}`);
  });
  try {
    const config = mockConfig(home, server.url);
    const { tui, stdin, stdout, done } = startTui({ config, cwd: repo, argv: ['--yolo'] });
    t.after(async () => {
      tui.stop(0);
      await done.catch(() => undefined);
    });
    await waitFor(() => frameOf(stdout).includes('nekocoder v0.1'), 5000, 'first paint');

    // /task new <title> creates an edit task directly and opens its live view
    stdin.send('/task new change both words\r');
    await waitFor(() => tui.manager.list().length === 1, 8000, 'task created');
    const id = tui.manager.list()[0].id;
    await waitFor(() => frameOf(stdout).includes(`任务 ${id} · change both words`), 5000, 'live view opened by /task new');
    await waitFor(() => frameOf(stdout).includes('Ctrl+R 审阅'), 20000, 'round 1 reached review');
    assert.equal(tui.manager.list()[0].state, 'review');
    assert.equal(tui.manager.list()[0].round, 1);

    // Ctrl+R with no comments/rejections refuses request-changes with a hint
    stdin.send('\x12');
    await waitFor(() => frameOf(stdout).includes('报告: changed two to TWO'), 8000, 'review round 1 open');
    stdin.send('r');
    await waitFor(() => frameOf(stdout).includes('没有未解决的评论或被拒绝的 hunk'), 5000, 'request-changes guard');
    assert.ok(frameOf(stdout).includes('[m]合并'), 'still in review view after guard');

    // Add a comment, then request changes → round 2 starts in the same child session
    stdin.send('c');
    await waitFor(() => frameOf(stdout).includes('评论 a.txt'), 5000, 'comment prompt');
    stdin.send('also uppercase one\r');
    await waitFor(() => /💬 c[a-z0-9]+ a\.txt:\d+ also uppercase one/.test(frameOf(stdout)), 5000, 'comment saved');
    stdin.send('r');
    await waitFor(() => frameOf(stdout).includes(`Round 2 requested for task ${id}`), 8000, 'round 2 requested notice');
    await waitFor(() => !frameOf(stdout).includes('[m]合并') && isIdle(stdout), 5000, 'review view closed after request-changes');
    await waitFor(() => {
      const li = tui.manager.list()[0];
      return li?.state === 'review' && li.round === 2;
    }, 20000, 'round 2 reached review');
    await waitFor(() => frameOf(stdout).includes(`[任务 ${id}] review · change both words`), 5000, 'round 2 notice');
    await waitFor(() => frameOf(stdout).includes('Tasks 0▶ 1⏸ 0✓'), 5000, 'badge after round 2');

    // Ctrl+R opens round 2 in interdiff mode (read-only) by default
    stdin.send('\x12');
    await waitFor(() => frameOf(stdout).includes('本轮 interdiff（round 1 → 2'), 8000, 'interdiff view');
    let frame = frameOf(stdout);
    assert.ok(frame.includes('+ONE') && frame.includes('-one'), `interdiff shows only round 2 change:\n${frame}`);
    assert.ok(!frame.includes('+TWO'), 'interdiff must not include the previous round change');
    assert.ok(frame.includes('只读') && frame.includes('[i]累计'), 'interdiff banner + toggle hint');

    // 'i' toggles to the cumulative diff (both rounds)
    stdin.send('i');
    await waitFor(() => frameOf(stdout).includes('+TWO') && frameOf(stdout).includes('累计 diff'), 5000, 'cumulative diff');
    frame = frameOf(stdout);
    assert.ok(frame.includes('+ONE') && frame.includes('-one') && frame.includes('-two'), 'cumulative diff contains both rounds');
    assert.ok(!frame.includes('本轮 interdiff（round 1 → 2'), 'interdiff banner hidden');

    // 'i' again returns to the read-only interdiff
    stdin.send('i');
    await waitFor(() => {
      const f = frameOf(stdout);
      return f.includes('本轮 interdiff（round 1 → 2') && f.includes('+ONE') && !f.includes('+TWO');
    }, 5000, 'back to interdiff');

    // m merges the cumulative work of both rounds
    stdin.send('m');
    await waitFor(() => frameOf(stdout).includes(`已合并任务 ${id}`), 8000, 'merge round 2 notice');
    await waitFor(() => isIdle(stdout), 5000, 'back to transcript');
    await waitFor(() => frameOf(stdout).includes('Tasks 0▶ 0⏸ 1✓'), 5000, 'merged badge');
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'ONE\nTWO\n');
    assert.equal(git(repo, 'status', '--porcelain'), 'M  a.txt');
    assert.equal(tui.manager.list()[0].state, 'merged');

    stdin.send('\x04');
    assert.equal(await done, 0);
  } finally {
    await server.close();
  }
});

test('TUI tasks: child permission requests wait in the status line, Ctrl+Y opens the inbox and t allows for the task', { timeout: 60000 }, async (t) => {
  const repo = initRepo();
  const home = makeTempDir('neko-home-');
  const cmd = `node -e "console.log('HELLO_FROM_TASK_42')"`;
  let childCalls = 0;
  let mainCalls = 0;
  const server = await startMockServer((req) => {
    if (toolNames(req).includes('task_report')) {
      childCalls++;
      if (childCalls === 1) return anthropicResponse({ toolCalls: [shellCall('sh1', cmd)], usage: { input: 100, output: 10 } });
      if (childCalls === 2)
        return anthropicResponse({
          toolCalls: [reportCall('r1', { summary: 'ran the node command', files_changed: [], tests: [{ command: cmd, result: 'pass' }] })],
          usage: { input: 120, output: 20 },
        });
      throw new Error(`unexpected child call ${childCalls}`);
    }
    mainCalls++;
    if (mainCalls === 1)
      return anthropicResponse({
        toolCalls: [{ id: 'm1', name: 'task_create', input: { title: 'run node command', brief: { goal: 'Run the node command and report' } } }],
        usage: { input: 100, output: 10 },
      });
    if (mainCalls === 2) return anthropicResponse({ text: 'Delegated.', usage: { input: 120, output: 10 } });
    throw new Error(`unexpected main call ${mainCalls}`);
  });
  try {
    // no --yolo: child tool calls that need approval land in the non-modal inbox
    const config = mockConfig(home, server.url);
    const { tui, stdin, stdout, done } = startTui({ config, cwd: repo });
    t.after(async () => {
      tui.stop(0);
      await done.catch(() => undefined);
    });
    await waitFor(() => frameOf(stdout).includes('nekocoder v0.1'), 5000, 'first paint');

    stdin.send('run it\r');
    await waitFor(() => tui.manager.list().length === 1, 8000, 'task created');
    const id = tui.manager.list()[0].id;
    await waitFor(() => frameOf(stdout).includes(`⏸ ${id} 想运行`), 15000, 'task approval hint in status line');
    let frame = frameOf(stdout);
    assert.ok(frame.includes('Ctrl+Y 处理'), 'inbox hint');
    assert.ok(frame.includes('Tasks 0▶ 1⏸ 0✓'), 'blocked child counted as waiting');
    assert.ok(frame.includes(`[任务 ${id}] blocked · run node command`), `blocked notice:\n${frame}`);
    assert.ok(!frame.includes('[t] 本任务内允许'), 'approval modal is not modal: choices hidden until Ctrl+Y');

    // Ctrl+Y opens the task approval modal with the extra [t] choice
    stdin.send('\x19');
    await waitFor(() => frameOf(stdout).includes('[t] 本任务内允许'), 5000, 'task approval modal');
    frame = frameOf(stdout);
    assert.ok(frame.includes(`[任务 ${id} · run node command] ⚡ 运行命令`), `approval title:\n${frame}`);
    assert.ok(frame.includes('$ ' + cmd), 'command preview');
    assert.ok(frame.includes('[y] 允许本次  [t] 本任务内允许  [a] 本会话允许此类命令  [n] 拒绝  [e] 附带修改意见'), 'task choices line');
    assert.ok(frame.includes('任务审批中… 按 y 本次 / t 本任务 / a 本会话 / n 拒绝 / e 意见，Esc 拒绝'), 'input hint while modal open');

    // t → allow_task for this task only; child runs the command and finishes
    stdin.send('t');
    await waitFor(() => frameOf(stdout).includes(`[任务 ${id}] review · run node command`), 15000, 'child finished after allow_task');
    await waitFor(() => tui.manager.list()[0]?.state === 'review', 8000, 'task in review');
    assert.equal(tui.manager.list()[0].state, 'review');
    const childReqs = server.requests.filter((r) => toolNames(r).includes('task_report'));
    const lastChild = childReqs[childReqs.length - 1];
    assert.ok(JSON.stringify(lastChild.json.messages).includes('HELLO_FROM_TASK_42'), 'shell command actually ran under allow_task');
    assert.ok(JSON.stringify(lastChild.json.messages).includes('exit_code: 0'), 'shell command exited 0');
    await waitFor(() => frameOf(stdout).includes('Tasks 0▶ 1⏸ 0✓'), 5000, 'header badge after review');

    // review view shows the report and tests
    stdin.send('\x12');
    await waitFor(() => frameOf(stdout).includes('报告: ran the node command'), 8000, 'review view shows report');
    frame = frameOf(stdout);
    assert.ok(frame.includes('[pass]'), 'report test result');
    assert.ok(frame.includes('（没有可审阅的 diff）'), 'no file changes for this task');

    stdin.send('\x1b');
    await waitFor(() => isIdle(stdout), 5000, 'back to transcript');
    stdin.send('\x04');
    assert.equal(await done, 0);
  } finally {
    await server.close();
  }
});

test('TUI tasks: Ctrl+D confirms when tasks run, Alt+1 opens live view, Ctrl+X cancels with confirmation', { timeout: 60000 }, async (t) => {
  const repo = initRepo();
  const home = makeTempDir('neko-home-');
  let mainCalls = 0;
  let childRequests = 0;
  let pendingRes: http.ServerResponse | null = null;
  const releaseChild = (): void => {
    const r = pendingRes;
    pendingRes = null;
    if (!r) return;
    try {
      if (!r.writableEnded && !r.destroyed) {
        r.writeHead(200, { 'content-type': 'text/event-stream' });
        r.end(anthropicSSE({ text: 'late response after cancel' }));
      }
    } catch {
      // client already went away
    }
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      const json = body ? JSON.parse(body) : undefined;
      const tools: string[] = Array.isArray(json?.tools) ? json.tools.map((x: { name?: string }) => String(x?.name ?? '')) : [];
      if (tools.includes('task_report')) {
        childRequests++;
        // hold the child's first request open so the task stays running
        pendingRes = res;
        res.on('close', () => {
          if (pendingRes === res) pendingRes = null;
        });
        return;
      }
      mainCalls++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (mainCalls === 1) {
        res.end(
          anthropicSSE({
            toolCalls: [{ id: 'm1', name: 'task_create', input: { title: 'slow task', brief: { goal: 'Wait for the model forever' } } }],
            usage: { input: 100, output: 10 },
          }),
        );
      } else {
        res.end(anthropicSSE({ text: 'Delegated.', usage: { input: 120, output: 10 } }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const config = mockConfig(home, url);
    const { tui, stdin, stdout, done } = startTui({ config, cwd: repo, argv: ['--yolo'] });
    let exited = false;
    void done.then(() => {
      exited = true;
    });
    t.after(async () => {
      releaseChild();
      tui.stop(0);
      await done.catch(() => undefined);
      (server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    await waitFor(() => frameOf(stdout).includes('nekocoder v0.1'), 5000, 'first paint');

    stdin.send('start\r');
    await waitFor(() => tui.manager.list().length === 1, 8000, 'task created');
    const id = tui.manager.list()[0].id;
    await waitFor(() => frameOf(stdout).includes('Tasks 1▶ 0⏸ 0✓'), 10000, 'running task badge');
    await waitFor(() => childRequests === 1, 8000, 'child request in flight');
    assert.equal(tui.manager.list()[0].state, 'running');

    // Ctrl+D with a running task asks for confirmation; n cancels the quit
    stdin.send('\x04');
    await waitFor(() => frameOf(stdout).includes('有 1 个任务在运行，退出会中断它们，下次启动可以续跑。'), 5000, 'ctrl+d confirm modal');
    let frame = frameOf(stdout);
    assert.ok(frame.includes('y/Enter 确认退出 · n/Esc 取消'), 'confirm hint');
    assert.ok(frame.includes('确认？按 y / Enter 确认，n / Esc 取消'), 'input hint in confirm modal');
    stdin.send('n');
    await waitFor(() => !frameOf(stdout).includes('确认？按 y / Enter 确认'), 5000, 'confirm modal dismissed');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(exited, false, 'n must not quit');
    assert.ok(frameOf(stdout).includes('Tasks 1▶ 0⏸ 0✓'), 'task still running after dismissing confirm');

    // Alt+1 jumps straight to the first task's live view
    stdin.send('\x1b1');
    await waitFor(() => frameOf(stdout).includes(`任务 ${id} · slow task`), 5000, 'Alt+1 opens live view');
    frame = frameOf(stdout);
    assert.ok(frame.includes('▶ running') && frame.includes('round 1'), 'live view shows running state');
    assert.ok(frame.includes(`↪ ${id} › `), 'live view message prompt');
    assert.ok(frame.includes(`视图: 任务 ${id} · slow task`), 'status line shows live task view');

    // Ctrl+X asks for confirmation, y cancels the task
    stdin.send('\x18');
    await waitFor(() => frameOf(stdout).includes(`取消任务 ${id}「slow task」？任务会立即中断。`), 5000, 'cancel confirm modal');
    assert.ok(frameOf(stdout).includes('y/Enter 确认 · n/Esc 取消'), 'cancel confirm hint');
    stdin.send('y');
    await waitFor(() => tui.manager.list()[0]?.state === 'cancelled', 10000, 'task cancelled');
    await waitFor(() => frameOf(stdout).includes('■ cancelled'), 5000, 'live view shows cancelled badge');
    assert.equal(tui.manager.list()[0].state, 'cancelled');
    releaseChild();
    await waitFor(() => frameOf(stdout).includes('Tasks 0▶ 0⏸ 0✓'), 8000, 'badge cleared after cancel');

    // Ctrl+D now quits immediately (no running tasks)
    stdin.send('\x04');
    assert.equal(await done, 0);
  } finally {
    releaseChild();
    (server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('TUI tasks: slash commands /tasks /review /task /board /merge work without model calls', { timeout: 30000 }, async (t) => {
  const repo = initRepo();
  const home = makeTempDir('neko-home-');
  const server = await startMockServer(() => {
    throw new Error('model must not be called by slash task commands');
  });
  try {
    const config = mockConfig(home, server.url);
    const { tui, stdin, stdout, done } = startTui({ config, cwd: repo, argv: ['--yolo'] });
    t.after(async () => {
      tui.stop(0);
      await done.catch(() => undefined);
    });
    await waitFor(() => frameOf(stdout).includes('nekocoder v0.1'), 5000, 'first paint');

    // /tasks opens the empty panel
    stdin.send('/tasks \r');
    await waitFor(() => frameOf(stdout).includes('任务面板 · 共 0'), 5000, '/tasks opens panel');
    let frame = frameOf(stdout);
    assert.ok(frame.includes('还没有委派任务。'), 'empty panel hint');
    assert.ok(frame.includes('视图: 任务面板'), 'status line shows panel');
    stdin.send('\x1b');
    await waitFor(() => isIdle(stdout), 5000, 'panel closed');

    // /review with no reviewable task
    stdin.send('/review \r');
    await waitFor(() => frameOf(stdout).includes('没有待审阅的任务。'), 5000, '/review notice');

    // /task without a subcommand prints usage
    stdin.send('/task \r');
    await waitFor(() => frameOf(stdout).includes('用法: /task <id> | /task new <标题> | /task cancel <id> | /task retry <id> | /task clean'), 5000, '/task usage');

    // /merge without an id prints usage
    stdin.send('/merge \r');
    await waitFor(() => frameOf(stdout).includes('用法: /merge <id>'), 5000, '/merge usage');

    // /board opens the empty swarm board
    stdin.send('/board \r');
    await waitFor(() => frameOf(stdout).includes('蜂群看板'), 5000, '/board opens board');
    frame = frameOf(stdout);
    assert.ok(frame.includes('还没有蜂群任务。'), 'empty board hint');
    assert.ok(frame.includes('视图: 蜂群看板'), 'status line shows board');
    stdin.send('\x1b');
    await waitFor(() => isIdle(stdout), 5000, 'board closed');

    assert.equal(server.requests.length, 0, 'no model requests for slash task commands');
    stdin.send('\x04');
    assert.equal(await done, 0);
  } finally {
    await server.close();
  }
});
