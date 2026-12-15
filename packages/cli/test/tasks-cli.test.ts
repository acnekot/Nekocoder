import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TaskManager, loadConfig, TaskStore, repoKeyFor } from '@nekocoder/core';
import type { TaskInfo } from '@nekocoder/core';
import { anthropicResponse, makeTempDir, startMockServer, type RecordedRequest, type MockResponse } from '../../core/test/helpers.ts';
import { parseArgs } from '../src/args.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const cliEntry = path.join(repoRoot, 'packages', 'cli', 'src', 'index.ts');

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo(files: Record<string, string> = { 'a.txt': 'one\ntwo\n', 'b.txt': 'bee\n' }): string {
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

function writeConfig(home: string, baseUrl: string, extra: Record<string, unknown> = {}): void {
  const cfg = {
    defaultModel: 'mock',
    models: {
      mock: {
        provider: 'mock',
        model: 'mock-model',
        maxTokens: 2048,
        contextWindow: 100_000,
        pricing: { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75 },
      },
    },
    providers: { mock: { type: 'anthropic', baseUrl, apiKey: 'test-key' } },
    permissions: { mode: 'normal', autoApproveEdits: false, shellWhitelist: [] },
    context: { softLimit: 320000, hardLimit: 400000, hotTailTokens: 36000, keepRecentScreenshots: 3 },
    ...extra,
  };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');
}

function makeEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NEKOCODER_HOME: home, NO_COLOR: '1' };
  for (const k of ['NEKOCODER_MODEL', 'NEKOCODER_BASE_URL', 'NEKOCODER_API_KEY', 'NEKOCODER_PROVIDER']) delete env[k];
  return env;
}

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, ...args], { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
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

// ───────────────────────────── args parsing ─────────────────────────────

test('CLI args: --tasks, --merge, --swarm and --output-format validation', () => {
  const a = parseArgs(['--tasks', '--merge=clean', '--swarm=plan-only', '--output-format', 'json', '-p', 'hi']);
  assert.equal(a.tasks, true);
  assert.equal(a.merge, 'clean');
  assert.equal(a.swarm, 'plan-only');
  assert.equal(a.outputFormat, 'json');
  assert.equal(a.print, 'hi');
  assert.deepEqual(a.errors, []);

  const b = parseArgs(['--merge', 'never', '--swarm', '--output-format=stream-json', '-p', 'x']);
  assert.equal(b.merge, 'never');
  assert.equal(b.swarm, true);
  assert.equal(b.outputFormat, 'stream-json');
  assert.deepEqual(b.errors, []);

  // --merge=all requires --yolo
  const c = parseArgs(['--merge=all', '-p', 'x']);
  assert.ok(c.errors.some((e) => e.includes('--yolo')), c.errors.join('; '));
  const d = parseArgs(['--merge=all', '--yolo', '-p', 'x']);
  assert.equal(d.merge, 'all');
  assert.deepEqual(d.errors, []);

  assert.ok(parseArgs(['--merge=bogus']).errors.some((e) => e.includes('--merge')));
  assert.ok(parseArgs(['--swarm=bogus']).errors.some((e) => e.includes('--swarm')));
  assert.ok(parseArgs(['--output-format', 'yaml']).errors.some((e) => e.includes('--output-format')));

  // defaults keep existing scripts unchanged
  const def = parseArgs(['-p', 'hello']);
  assert.equal(def.tasks, false);
  assert.equal(def.merge, undefined);
  assert.equal(def.swarm, false);
  assert.equal(def.outputFormat, 'text');
});

// ───────────────────────────── task subcommands ─────────────────────────────

test('CLI task: list/show/diff/comment/resume/merge/reject/clean work offline against task.jsonl', { timeout: 90000 }, async (t) => {
  const repo = initRepo();
  const home = makeTempDir('neko-home-');
  let childCalls = 0;
  const server = await startMockServer((req) => {
    if (toolNames(req).includes('task_report')) {
      childCalls++;
      if (childCalls === 1) return anthropicResponse({ toolCalls: [editCall('e1', 'a.txt', 'one', 'ONE')], usage: { input: 100, output: 10 } });
      if (childCalls === 2)
        return anthropicResponse({
          toolCalls: [reportCall('r1', { summary: 'changed one to ONE', files_changed: ['a.txt'], tests: [{ command: 'echo ok', result: 'pass' }] })],
          usage: { input: 120, output: 20 },
        });
      if (childCalls === 3) return anthropicResponse({ toolCalls: [editCall('e2', 'b.txt', 'bee', 'BEE')], usage: { input: 100, output: 10 } });
      if (childCalls === 4)
        return anthropicResponse({
          toolCalls: [reportCall('r2', { summary: 'changed bee to BEE', files_changed: ['b.txt'] })],
          usage: { input: 120, output: 20 },
        });
      if (childCalls === 5) return anthropicResponse({ toolCalls: [editCall('e3', 'a.txt', 'two', 'TWO')], usage: { input: 110, output: 10 } });
      if (childCalls === 6)
        return anthropicResponse({
          toolCalls: [reportCall('r3', { summary: 'changed two to TWO', files_changed: ['a.txt'] })],
          usage: { input: 130, output: 20 },
        });
      throw new Error(`unexpected child call ${childCalls}`);
    }
    throw new Error('task subcommands must not call the main model');
  });
  t.after(async () => {
    await server.close();
  });
  writeConfig(home, server.url);
  const cfg = loadConfig(home);
  const mgr = new TaskManager({ config: cfg, configDir: home, mainCwd: repo, autoApproveAll: true });
  await mgr.recover();
  const t1 = await mgr.createTask({ title: 'uppercase one', brief: { goal: 'Change "one" to "ONE" in a.txt' } });
  await mgr.wait({ id: t1.id }, 20_000);
  assert.equal(mgr.getInfo(t1.id).state, 'review');
  const t2 = await mgr.createTask({ title: 'uppercase bee', brief: { goal: 'Change "bee" to "BEE" in b.txt' } });
  await mgr.wait({ id: t2.id }, 20_000);
  assert.equal(mgr.getInfo(t2.id).state, 'review');
  mgr.dispose();

  const env = makeEnv(home);
  const opt = { cwd: repo, env };

  // list --json
  const listJson = await runCli(['task', 'list', '--json'], opt);
  assert.equal(listJson.code, 0, listJson.stderr);
  const listed = JSON.parse(listJson.stdout) as TaskInfo[];
  assert.equal(listed.length, 2);
  assert.ok(listed.some((x) => x.id === t1.id && x.state === 'review' && x.title === 'uppercase one'));
  const listText = await runCli(['task', 'list'], opt);
  assert.equal(listText.code, 0, listText.stderr);
  assert.ok(listText.stdout.includes(t1.id) && listText.stdout.includes('review') && listText.stdout.includes('uppercase one'));

  // show --json + text
  const showJson = await runCli(['task', 'show', t1.id, '--json'], opt);
  assert.equal(showJson.code, 0, showJson.stderr);
  const shown = JSON.parse(showJson.stdout) as { task: TaskInfo; report: { report: { summary: string; tests: unknown[] } }; comments: unknown[] };
  assert.equal(shown.task.id, t1.id);
  assert.equal(shown.task.state, 'review');
  assert.equal(shown.report.report.summary, 'changed one to ONE');
  assert.equal(shown.report.report.tests.length, 1);
  assert.deepEqual(shown.comments, []);
  const showText = await runCli(['task', 'show', t1.id], opt);
  assert.equal(showText.code, 0, showText.stderr);
  assert.ok(showText.stdout.includes('changed one to ONE'));
  assert.ok(showText.stdout.includes('a.txt'));

  // diff cumulative + round
  const diff = await runCli(['task', 'diff', t1.id], opt);
  assert.equal(diff.code, 0, diff.stderr);
  assert.ok(diff.stdout.includes('+ONE') && diff.stdout.includes('-one'), diff.stdout);
  const round1 = await runCli(['task', 'diff', t1.id, '--round', '1'], opt);
  assert.equal(round1.code, 0, round1.stderr);
  assert.ok(round1.stdout.includes('+ONE'));

  // comment
  const comment = await runCli(['task', 'comment', t1.id, '--file', 'a.txt', '--line', '2', 'please also change two to TWO'], opt);
  assert.equal(comment.code, 0, comment.stderr);
  assert.match(comment.stdout, /Comment c[a-z0-9]+ added/);
  const show2 = await runCli(['task', 'show', t1.id, '--json'], opt);
  const shown2 = JSON.parse(show2.stdout) as { comments: { body: string; file: string; line?: number; by: string }[] };
  assert.equal(shown2.comments.length, 1);
  assert.equal(shown2.comments[0].body, 'please also change two to TWO');
  assert.equal(shown2.comments[0].file, 'a.txt');
  assert.equal(shown2.comments[0].line, 2);

  // resume (request changes) — runs round 2 in the same child session, waits until it settles
  const resume = await runCli(['task', 'resume', t1.id], opt);
  assert.equal(resume.code, 0, resume.stderr);
  assert.ok(resume.stdout.includes('Round 2 requested'), resume.stdout);
  const resumedLine = resume.stdout.split('\n').filter((l) => l.includes(t1.id)).pop() ?? '';
  assert.ok(resumedLine.includes('review') && resumedLine.includes('round 2'), resume.stdout + '\n' + resume.stderr);

  const round2 = await runCli(['task', 'diff', t1.id, '--round', '2'], opt);
  assert.equal(round2.code, 0, round2.stderr);
  assert.ok(round2.stdout.includes('+TWO'), round2.stdout);
  const inter = await runCli(['task', 'diff', t1.id, '--inter'], opt);
  assert.equal(inter.code, 0, inter.stderr);
  assert.ok(inter.stdout.includes('+TWO') && !inter.stdout.includes('+ONE'), inter.stdout);

  // merge t1 into main (apply: staged, no commit)
  const headBefore = git(repo, 'rev-parse', 'HEAD');
  const merge = await runCli(['task', 'merge', t1.id], opt);
  assert.equal(merge.code, 0, merge.stderr);
  assert.ok(merge.stdout.includes('已合并'), merge.stdout);
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'ONE\nTWO\n');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), headBefore);
  assert.equal(git(repo, 'status', '--porcelain'), 'M  a.txt');
  // merge is persisted offline: list shows merged
  const listAfter = await runCli(['task', 'list', '--json'], opt);
  const after = (JSON.parse(listAfter.stdout) as TaskInfo[]).find((x) => x.id === t1.id)!;
  assert.equal(after.state, 'merged');

  // reject t2 removes its worktree, keeps main untouched
  const wt2 = t2.worktree!;
  const reject = await runCli(['task', 'reject', t2.id], opt);
  assert.equal(reject.code, 0, reject.stderr);
  assert.ok(reject.stdout.toLowerCase().includes('rejected'), reject.stdout);
  assert.equal(fs.existsSync(wt2), false);
  const showT2 = await runCli(['task', 'show', t2.id, '--json'], opt);
  assert.equal((JSON.parse(showT2.stdout) as { task: TaskInfo }).task.state, 'rejected');

  // clean
  const clean = await runCli(['task', 'clean'], opt);
  assert.equal(clean.code, 0, clean.stderr);
  assert.ok(clean.stdout.includes('Cleaned'), clean.stdout);

  // unknown id / subcommand
  const missing = await runCli(['task', 'show', 'tzzzz'], opt);
  assert.equal(missing.code, 1);
  assert.ok(missing.stderr.includes('错误'), missing.stderr);
  const bad = await runCli(['task', 'frobnicate'], opt);
  assert.equal(bad.code, 2);
  const help = await runCli(['task', '--help'], opt);
  assert.equal(help.code, 0);
  assert.ok(help.stdout.includes('nekocoder task'));
  // old task dir still has patches
  const store = TaskStore.forRepo(home, repoKeyFor(repo));
  assert.ok(fs.existsSync(store.patchFile(t1.id, 1)));
});

// ───────────────────────────── headless ─────────────────────────────

function makeHeadlessServer(opts: { verifyFail?: boolean } = {}): Promise<{ server: Awaited<ReturnType<typeof startMockServer>>; counts: () => { main: number; child: number } }> {
  let mainCalls = 0;
  let childCalls = 0;
  const counts = () => ({ main: mainCalls, child: childCalls });
  void opts;
  return startMockServer((req) => {
    if (toolNames(req).includes('task_report')) {
      childCalls++;
      if (childCalls === 1) return anthropicResponse({ toolCalls: [editCall('ce1', 'a.txt', 'one', 'ONE')], usage: { input: 100, output: 10 } });
      if (childCalls === 2)
        return anthropicResponse({
          toolCalls: [reportCall('cr1', { summary: 'changed one to ONE', files_changed: ['a.txt'], tests: [{ command: 'echo ok', result: 'pass' }] })],
          usage: { input: 120, output: 20 },
        });
      throw new Error(`unexpected child call ${childCalls}`);
    }
    mainCalls++;
    if (mainCalls === 1) {
      return anthropicResponse({
        toolCalls: [{ id: 'mt1', name: 'task_create', input: { title: 'uppercase one', brief: { goal: 'Change "one" to "ONE" in a.txt' } } }],
        usage: { input: 100, output: 20 },
      });
    }
    if (mainCalls === 2) return anthropicResponse({ text: 'main finished', usage: { input: 150, output: 10 } });
    throw new Error(`unexpected main call ${mainCalls}`);
  }).then((server) => ({ server, counts }));
}

test('CLI headless --tasks --output-format json: delegates, waits for review, prints one result JSON line', { timeout: 60000 }, async (t) => {
  const repo = initRepo();
  const home = makeTempDir('neko-home-');
  const { server } = await makeHeadlessServer();
  t.after(async () => {
    await server.close();
  });
  writeConfig(home, server.url);
  const env = makeEnv(home);

  const res = await runCli(['-p', 'please delegate', '--tasks', '--yolo', '--output-format', 'json'], { cwd: repo, env });
  assert.equal(res.code, 0, res.stderr + '\n' + res.stdout);
  const lines = res.stdout.trim().split('\n');
  assert.equal(lines.length, 1, `json output must be a single final line, got:\n${res.stdout}`);
  const out = JSON.parse(lines[0]) as {
    result: string;
    sessionId: string;
    usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
    costUsd: number;
    tasks: TaskInfo[];
  };
  assert.equal(out.result, 'main finished');
  assert.ok(out.sessionId.length > 0);
  assert.ok(out.usage.inputTokens >= 200, `usage includes child tokens: ${JSON.stringify(out.usage)}`);
  assert.ok(out.usage.outputTokens > 0);
  assert.ok(out.costUsd > 0);
  assert.equal(out.tasks.length, 1);
  assert.equal(out.tasks[0].state, 'review');
  assert.equal(out.tasks[0].title, 'uppercase one');
  // main workspace untouched, task persisted for post-hoc review
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'one\ntwo\n');
  const list = await runCli(['task', 'list', '--json'], { cwd: repo, env });
  assert.equal(list.code, 0, list.stderr);
  const listed = JSON.parse(list.stdout) as TaskInfo[];
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, out.tasks[0].id);
});

test('CLI headless --merge=clean skips tasks whose verify failed and leaves main untouched', { timeout: 60000 }, async (t) => {
  const repo = initRepo();
  const home = makeTempDir('neko-home-');
  const { server } = await makeHeadlessServer();
  t.after(async () => {
    await server.close();
  });
  writeConfig(home, server.url, { tasks: { verify: 'node --definitely-not-a-real-flag' } });
  const env = makeEnv(home);
  const res = await runCli(['-p', 'please delegate', '--tasks', '--merge=clean', '--yolo', '--output-format', 'json'], { cwd: repo, env });
  assert.equal(res.code, 0, res.stderr + '\n' + res.stdout);
  const out = JSON.parse(res.stdout.trim().split('\n').pop()!) as { tasks: TaskInfo[] };
  assert.equal(out.tasks.length, 1);
  assert.equal(out.tasks[0].state, 'review', 'verify failed so --merge=clean must skip the task');
  assert.equal(out.tasks[0].verify?.result, 'fail');
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'one\ntwo\n');
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('CLI headless --merge=clean auto-merges preflight-clean, verified tasks', { timeout: 60000 }, async (t) => {
  const repo = initRepo();
  const home = makeTempDir('neko-home-');
  const { server } = await makeHeadlessServer();
  t.after(async () => {
    await server.close();
  });
  writeConfig(home, server.url, { tasks: { verify: 'node -v' } });
  const env = makeEnv(home);
  const res = await runCli(['-p', 'please delegate', '--tasks', '--merge=clean', '--yolo', '--output-format', 'json'], { cwd: repo, env });
  assert.equal(res.code, 0, res.stderr + '\n' + res.stdout);
  const out = JSON.parse(res.stdout.trim().split('\n').pop()!) as { tasks: TaskInfo[] };
  assert.equal(out.tasks[0].state, 'merged');
  assert.equal(out.tasks[0].verify?.result, 'pass');
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'ONE\ntwo\n');
  assert.equal(git(repo, 'status', '--porcelain'), 'M  a.txt');
});

test('CLI headless exits 3 when main succeeds but a recovered task is conflicted', { timeout: 90000 }, async (t) => {
  const repo = initRepo();
  const home = makeTempDir('neko-home-');
  // Child 1 edits 'one'→'ONE' and reports. The mainline then changes the same line so the merge preflight conflicts.
  let childCalls = 0;
  const server = await startMockServer((req) => {
    if (toolNames(req).includes('task_report')) {
      childCalls++;
      if (childCalls === 1) return anthropicResponse({ toolCalls: [editCall('e1', 'a.txt', 'one', 'ONE')], usage: { input: 100, output: 10 } });
      if (childCalls === 2)
        return anthropicResponse({
          toolCalls: [reportCall('r1', { summary: 'changed one to ONE' })],
          usage: { input: 120, output: 20 },
        });
      throw new Error('unexpected child call');
    }
    return anthropicResponse({ text: 'main ok', usage: { input: 50, output: 5 } });
  });
  t.after(async () => {
    await server.close();
  });
  writeConfig(home, server.url);
  const cfg = loadConfig(home);
  const mgr = new TaskManager({ config: cfg, configDir: home, mainCwd: repo, autoApproveAll: true });
  await mgr.recover();
  const task = await mgr.createTask({ title: 'conflicting edit', brief: { goal: 'Change one to ONE' } });
  await mgr.wait({ id: task.id }, 20_000);
  assert.equal(mgr.getInfo(task.id).state, 'review');
  // Diverge main on the same line.
  fs.writeFileSync(path.join(repo, 'a.txt'), 'ONE-MAIN\ntwo\n', 'utf8');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'mainline edit');
  const res = await mgr.mergeTask(task.id);
  assert.equal(res.ok, false);
  assert.equal(res.conflicted, true);
  assert.equal(mgr.getInfo(task.id).state, 'conflicted');
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'ONE-MAIN\ntwo\n', 'conflict must not touch main');
  mgr.dispose();

  const env = makeEnv(home);
  const run = await runCli(['-p', 'do nothing', '--tasks', '--yolo', '--output-format', 'json'], { cwd: repo, env });
  assert.equal(run.code, 3, run.stderr + '\n' + run.stdout);
  const out = JSON.parse(run.stdout.trim().split('\n').pop()!) as { result: string; tasks: TaskInfo[] };
  assert.equal(out.result, 'main ok');
  assert.equal(out.tasks.length, 1);
  assert.equal(out.tasks[0].state, 'conflicted');
});

test('CLI headless stream-json: emits NDJSON events with taskId flattened and a final result line', { timeout: 60000 }, async (t) => {
  const repo = initRepo();
  const home = makeTempDir('neko-home-');
  const { server } = await makeHeadlessServer();
  t.after(async () => {
    await server.close();
  });
  writeConfig(home, server.url);
  const env = makeEnv(home);
  const res = await runCli(['-p', 'please delegate', '--tasks', '--yolo', '--output-format', 'stream-json'], { cwd: repo, env });
  assert.equal(res.code, 0, res.stderr + '\n' + res.stdout);
  const lines = res.stdout.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  const final = lines[lines.length - 1];
  assert.equal(final.type, 'result');
  assert.equal(final.result, 'main finished');
  assert.ok(Array.isArray(final.tasks) && (final.tasks as TaskInfo[]).length === 1);
  // child events are streamed with the taskId attached
  const taskEvent = lines.find((l) => typeof l.taskId === 'string' && l.type === 'tool_end');
  assert.ok(taskEvent, 'expected a task tool_end event with taskId');
  assert.ok(typeof taskEvent!.taskId === 'string' && taskEvent!.taskId.startsWith('t'));
  const streamed = lines.filter((l) => l.type === 'text_delta' && typeof l.taskId !== 'string').map((l) => String(l.text ?? ''));
  assert.equal(streamed.join(''), 'main finished');
});
