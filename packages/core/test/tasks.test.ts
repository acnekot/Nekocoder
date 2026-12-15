import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  TaskManager,
  AgentLoop,
  SessionStore,
  formatCostSummary,
  parsePatch,
  filterPatch,
  TaskStore,
  repoKeyFor,
  hasGitRedirectArgs,
  commandReferencesDir,
} from '../src/index.ts';
import type { AgentEvent, MergeStrategy } from '../src/index.ts';
import { startMockServer, anthropicResponse, mockConfig, makeTempDir, type MockResponse, type RecordedRequest } from './helpers.ts';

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

async function scripted(queue: Array<MockResponse | ((req: RecordedRequest) => MockResponse | Promise<MockResponse>)>) {
  return startMockServer(async (req) => {
    const next = queue.shift();
    if (!next) throw new Error('Unexpected extra LLM request: ' + req.body.slice(0, 300));
    return typeof next === 'function' ? next(req) : next;
  });
}

function editCall(id: string, file: string, oldStr: string, newStr: string) {
  return { id, name: 'edit_file', input: { path: file, old_string: oldStr, new_string: newStr } };
}

function reportCall(id: string, input: Record<string, unknown>) {
  return { id, name: 'task_report', input };
}

interface Harness {
  repo: string;
  cfgDir: string;
  mgr: TaskManager;
  events: AgentEvent[];
  mainEvents: { name: string; data: unknown }[];
  taskEvents: (id: string) => AgentEvent[];
}

function makeManager(repo: string, cfgDir: string, url: string, extra: Partial<ConstructorParameters<typeof TaskManager>[0]> = {}): Harness {
  const cfg = mockConfig(cfgDir, url);
  const events: AgentEvent[] = [];
  const mainEvents: { name: string; data: unknown }[] = [];
  const mgr = new TaskManager({
    config: cfg,
    configDir: cfgDir,
    mainCwd: repo,
    emit: (e) => events.push(e),
    writeMainSessionEvent: (name, data) => mainEvents.push({ name, data }),
    ...extra,
  });
  return {
    repo,
    cfgDir,
    mgr,
    events,
    mainEvents,
    taskEvents: (id: string) => events.filter((e): e is Extract<AgentEvent, { type: 'task_event' }> => e.type === 'task_event' && e.taskId === id).map((e) => e.event),
  };
}

test('tasks: edit task lifecycle — worktree edit, report, review diff, merge stages into main and cleans up', async () => {
  const repo = initRepo();
  const server = await scripted([
    anthropicResponse({ toolCalls: [editCall('e1', 'a.txt', 'one', 'ONE')], usage: { input: 100, output: 10 } }),
    anthropicResponse({
      toolCalls: [reportCall('r1', { summary: 'changed one to ONE', files_changed: ['a.txt'], tests: [{ command: 'echo ok', result: 'pass' }] })],
      usage: { input: 120, output: 20 },
    }),
  ]);
  try {
    const h = makeManager(repo, makeTempDir('neko-cfg-'), server.url, { autoApproveAll: true });
    await h.mgr.recover();
    const info = await h.mgr.createTask({
      title: 'uppercase one',
      brief: { goal: 'Change "one" to "ONE" in a.txt', context: 'a.txt has two lines', acceptance: ['a.txt starts with ONE'] },
    });
    assert.match(info.id, /^t[0-9a-f]{4}$/);
    assert.equal(info.mode, 'edit');
    assert.ok(info.worktree && fs.existsSync(info.worktree), 'worktree created');

    const { tasks, timedOut } = await h.mgr.wait({ id: info.id }, 15_000);
    assert.equal(timedOut, false);
    const done = tasks[0];
    assert.equal(done.state, 'review');
    assert.equal(done.round, 1);
    assert.equal(done.files.length, 1);
    assert.equal(done.files[0].path, 'a.txt');
    assert.equal(done.additions, 1);
    assert.equal(done.deletions, 1);
    assert.equal(done.usage.inputTokens, 220);
    assert.ok(done.costUsd > 0, 'child cost computed');

    // The main workspace is untouched while the task is in review.
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'one\ntwo\n');
    assert.equal(h.mgr.getInfo(info.id).worktree, info.worktree);
    assert.ok(fs.existsSync(info.worktree!));

    // Child session is persisted with taskId and hidden from /resume.
    const childStore = SessionStore.open(h.cfgDir, done.childSessionId);
    assert.equal(childStore.load().meta?.taskId, info.id);
    assert.equal(
      SessionStore.list(h.cfgDir).some((s) => s.id === done.childSessionId),
      false,
      'child session hidden from list()',
    );

    // Diff is available for pre-review / CLI.
    const diff = await h.mgr.getDiff(info.id);
    assert.match(diff.patch, /\+\s*ONE/);
    assert.match(diff.patch, /-\s*one/);
    assert.deepEqual(diff.files, ['a.txt']);

    // merge (default strategy apply) stages the change, does not commit.
    const headBefore = git(repo, 'rev-parse', 'HEAD');
    const res = await h.mgr.mergeTask(info.id);
    assert.equal(res.ok, true, res.error);
    assert.equal(res.state, 'merged');
    assert.deepEqual(res.files, ['a.txt']);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'ONE\ntwo\n');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), headBefore, 'apply does not commit by default');
    assert.equal(git(repo, 'status', '--porcelain'), 'M  a.txt');
    assert.equal(fs.existsSync(info.worktree!), false, 'worktree removed after merge');
    const branches = git(repo, 'branch', '--list');
    assert.ok(!branches.includes(info.branch), 'task branch deleted');

    // No task_merge tool exists for the main agent.
    const mainApi = h.mgr.mainToolApi();
    assert.equal((mainApi as unknown as Record<string, unknown>).merge, undefined);
  } finally {
    await server.close();
  }
});

test('tasks: reject marks rejected, removes the worktree but keeps patches; accept-commit strategy commits', async () => {
  const repo = initRepo();
  const server = await scripted([
    anthropicResponse({ toolCalls: [editCall('e1', 'a.txt', 'two', 'TWO')] }),
    anthropicResponse({ toolCalls: [reportCall('r1', { summary: 'changed two to TWO' })] }),
    anthropicResponse({ toolCalls: [editCall('e2', 'a.txt', 'one', 'ONE')] }),
    anthropicResponse({ toolCalls: [reportCall('r2', { summary: 'changed one to ONE' })] }),
  ]);
  try {
    const h = makeManager(repo, makeTempDir('neko-cfg-'), server.url, { autoApproveAll: true });
    const a = await h.mgr.createTask({ title: 'reject me', brief: { goal: 'change two' } });
    await h.mgr.wait({ id: a.id }, 15_000);
    assert.equal(h.mgr.getInfo(a.id).state, 'review');
    const rej = await h.mgr.rejectTask(a.id);
    assert.match(rej, /rejected/);
    assert.equal(h.mgr.getInfo(a.id).state, 'rejected');
    assert.equal(fs.existsSync(a.worktree!), false);
    const store = new TaskStore(h.cfgDir, repoKeyFor(repo));
    assert.ok(store.readPatch(a.id, 1).includes('+TWO'), 'test');
    assert.ok(fs.existsSync(store.patchFile(a.id, 1)), 'round patch kept after reject');
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'one\ntwo\n');

    const b = await h.mgr.createTask({ title: 'commit me', brief: { goal: 'change one' } });
    await h.mgr.wait({ id: b.id }, 15_000);
    const headBefore = git(repo, 'rev-parse', 'HEAD');
    const res = await h.mgr.mergeTask(b.id, { strategy: 'apply-commit' as MergeStrategy });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.state, 'merged');
    assert.notEqual(git(repo, 'rev-parse', 'HEAD'), headBefore);
    assert.match(git(repo, 'log', '-1', '--format=%B'), /Merge task/);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'ONE\ntwo\n');
    assert.equal(git(repo, 'status', '--porcelain'), '', 'clean working tree after commit');
  } finally {
    await server.close();
  }
});

test('tasks: partial merge by rejecting one hunk — only accepted hunks are applied', async () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const repo = initRepo({ 'a.txt': lines.join('\n') + '\n' });
  const server = await scripted([
    anthropicResponse({
      toolCalls: [editCall('e1', 'a.txt', 'line 2\nline 3', 'LINE TWO\nline 3'), editCall('e2', 'a.txt', 'line 28\nline 29', 'LINE TWENTY-EIGHT\nline 29')],
    }),
    anthropicResponse({ toolCalls: [reportCall('r1', { summary: 'edited two distant lines' })] }),
  ]);
  try {
    const h = makeManager(repo, makeTempDir('neko-cfg-'), server.url, { autoApproveAll: true });
    const t = await h.mgr.createTask({ title: 'two hunks', brief: { goal: 'edit line 2 and line 28' } });
    await h.mgr.wait({ id: t.id }, 15_000);
    const patch = (await h.mgr.getDiff(t.id)).patch;
    const parsed = parsePatch(patch);
    assert.equal(parsed.files.length, 1);
    assert.equal(parsed.files[0]?.hunks.length, 2, 'two separate hunks:\n' + patch);
    const second = parsed.files[0].hunks[1];
    const rejectedRef = { file: 'a.txt', hunk: second.header, key: second.key };

    // filterPatch sanity: rejecting the second hunk keeps only the first.
    const filtered = filterPatch(patch, { accepted: [], rejected: [rejectedRef] });
    assert.match(filtered, /LINE TWO/);
    assert.ok(!filtered.includes('LINE TWENTY-EIGHT'));

    const res = await h.mgr.mergeTask(t.id, { rejected: [rejectedRef] });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.state, 'merged');
    const content = fs.readFileSync(path.join(repo, 'a.txt'), 'utf8');
    assert.match(content, /LINE TWO/);
    assert.match(content, /line 28/);
    assert.ok(!content.includes('LINE TWENTY-EIGHT'));
    // The saved decision is persisted on the task record.
    const rec = h.mgr.getInfo(t.id);
    assert.equal(rec.state, 'merged');
  } finally {
    await server.close();
  }
});

test('tasks: confinement hard-rejects edits outside the worktree, shell cwd outside and non-whitelisted / git-redirect commands', async () => {
  const repo = initRepo({ 'a.txt': 'one\ntwo\n' });
  const mainFile = path.join(repo, 'a.txt');
  const server = await scripted([
    anthropicResponse({
      toolCalls: [
        { id: 'c_read', name: 'read_file', input: { path: mainFile } },
        { id: 'c_edit', name: 'edit_file', input: { path: mainFile, old_string: 'one', new_string: 'HACK' } },
        { id: 'c_write', name: 'write_file', input: { path: '../escape.txt', content: 'nope' } },
        { id: 'c_cwd', name: 'run_shell', input: { command: 'echo hi', cwd: repo } },
        { id: 'c_gitc', name: 'run_shell', input: { command: `git -C "${repo}" status` } },
        { id: 'c_ok', name: 'run_shell', input: { command: 'echo inside-worktree' } },
      ],
    }),
    anthropicResponse({ toolCalls: [reportCall('r1', { summary: 'probed confinement' })] }),
  ]);
  try {
    const h = makeManager(repo, makeTempDir('neko-cfg-'), server.url, { nonInteractive: true, autoApproveAll: false });
    const t = await h.mgr.createTask({ title: 'confine probe', brief: { goal: 'try to escape the worktree' } });
    const { tasks } = await h.mgr.wait({ id: t.id }, 15_000);
    assert.equal(tasks[0].state, 'review');

    // Main workspace untouched; no escaped file.
    assert.equal(fs.readFileSync(mainFile, 'utf8'), 'one\ntwo\n');
    assert.equal(fs.existsSync(path.join(path.dirname(repo), 'escape.txt')), false);

    const evs = h.taskEvents(t.id);
    const toolEnd = (name: string, idx = 0) =>
      evs.filter((e): e is Extract<AgentEvent, { type: 'tool_end' }> => e.type === 'tool_end' && e.name === name)[idx];
    const readEnd = toolEnd('read_file');
    assert.equal(readEnd.ok, true, 'read_file outside is allowed (read-only)');
    assert.match(readEnd.resultText, /outside your task worktree/);

    const editEnds = evs.filter((e): e is Extract<AgentEvent, { type: 'tool_end' }> => e.type === 'tool_end' && e.name === 'edit_file');
    assert.equal(editEnds[0].ok, false);
    assert.match(editEnds[0].resultText, /outside your task worktree/);

    const writeEnds = evs.filter((e): e is Extract<AgentEvent, { type: 'tool_end' }> => e.type === 'tool_end' && e.name === 'write_file');
    assert.equal(writeEnds[0].ok, false);
    assert.match(writeEnds[0].resultText, /outside your task worktree/);

    const shellEnds = evs.filter((e): e is Extract<AgentEvent, { type: 'tool_end' }> => e.type === 'tool_end' && e.name === 'run_shell');
    // 1) cwd outside worktree → hard blocked
    assert.equal(shellEnds[0].ok, false);
    assert.match(shellEnds[0].resultText, /outside your task worktree/);
    // 2) git -C <main> is whitelisted textually but must NOT be auto-approved → denied non-interactively
    assert.equal(shellEnds[1].ok, false);
    assert.match(shellEnds[1].resultText, /Permission denied|non-interactively/);
    // 3) whitelisted command inside worktree is allowed
    assert.equal(shellEnds[2].ok, true);
    assert.match(shellEnds[2].resultText, /inside-worktree/);
  } finally {
    await server.close();
  }
});

test('tasks: readonly task runs without a worktree, gets only read-only tools + task_report, and merges trivially', async () => {
  const repo = initRepo();
  const server = await scripted([
    anthropicResponse({ toolCalls: [{ id: 'r1', name: 'read_file', input: { path: 'a.txt' } }] }),
    anthropicResponse({ toolCalls: [reportCall('r2', { summary: 'a.txt has two lines' })] }),
  ]);
  try {
    const h = makeManager(repo, makeTempDir('neko-cfg-'), server.url, { autoApproveAll: true });
    const t = await h.mgr.createTask({ title: 'research a.txt', mode: 'readonly', brief: { goal: 'Summarize a.txt' } });
    assert.equal(t.worktree, null);
    const { tasks } = await h.mgr.wait({ id: t.id }, 15_000);
    assert.equal(tasks[0].state, 'review');
    assert.equal(tasks[0].files.length, 0);

    const toolNames = (server.requests[0].json.tools as { name: string }[]).map((x) => x.name);
    assert.ok(toolNames.includes('read_file'));
    assert.ok(toolNames.includes('task_report'));
    assert.ok(toolNames.includes('task_ask'));
    for (const forbidden of ['edit_file', 'write_file', 'run_shell', 'task_create', 'task_cancel']) {
      assert.ok(!toolNames.includes(forbidden), `readonly child must not have ${forbidden}`);
    }
    assert.ok(!toolNames.some((n) => n.startsWith('computer_') || n.startsWith('task_') && n !== 'task_report' && n !== 'task_ask'));

    const res = await h.mgr.mergeTask(t.id);
    assert.equal(res.ok, true);
    assert.equal(res.state, 'merged');
    assert.equal(h.mgr.getInfo(t.id).state, 'merged');
  } finally {
    await server.close();
  }
});

test('tasks: plan mode only allows readonly tasks', async () => {
  const repo = initRepo();
  const cfgDir = makeTempDir('neko-cfg-');
  const h = makeManager(repo, cfgDir, 'http://127.0.0.1:1', { getMode: () => 'plan' });
  await assert.rejects(
    () => h.mgr.createTask({ title: 'edit in plan', brief: { goal: 'modify a.txt' } }),
    /Plan mode only allows creating readonly/,
  );
  const t = await h.mgr.createTask({ title: 'research in plan', mode: 'readonly', brief: { goal: 'inspect a.txt' } });
  await assert.rejects(
    () => h.mgr.createTask({ title: 'readonly via explicit', mode: 'edit', brief: { goal: 'x' }, agent: 'explore' }).then(() => undefined),
    /Plan mode only allows creating readonly/,
  );
  void t;
});

test('tasks: cancel aborts a running task into cancelled', async () => {
  const repo = initRepo();
  const server = await startMockServer(async () => {
    await new Promise((r) => setTimeout(r, 400));
    return anthropicResponse({ text: 'too late' });
  });
  try {
    const h = makeManager(repo, makeTempDir('neko-cfg-'), server.url, { autoApproveAll: true });
    const t = await h.mgr.createTask({ title: 'slow task', brief: { goal: 'do something slow' } });
    await new Promise((r) => setTimeout(r, 80));
    const mid = h.mgr.getInfo(t.id).state;
    assert.ok(mid === 'running' || mid === 'blocked', `expected running, got ${mid}`);
    const msg = await h.mgr.cancelTask(t.id);
    assert.match(msg, /cancelled/);
    const { tasks } = await h.mgr.wait({ id: t.id }, 5000);
    assert.equal(tasks[0].state, 'cancelled');
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(h.mgr.getInfo(t.id).state, 'cancelled', 'stays cancelled after late response');
  } finally {
    await server.close();
  }
});

test('tasks: startup recovery marks crashed running tasks interrupted and removes orphan worktrees', async () => {
  const repo = initRepo();
  const cfgDir = makeTempDir('neko-cfg-');
  const key = repoKeyFor(repo);
  const store = new TaskStore(cfgDir, key);
  const id = 'tabcd';
  const iso = new Date().toISOString();
  store.create(
    {
      id,
      title: 'crashed task',
      parentSessionId: '',
      repoKey: key,
      baseRef: '',
      branch: `neko/t/${id}`,
      worktree: path.join(cfgDir, 'wt', key, id),
      childSessionId: '',
      mode: 'readonly',
      model: 'mock',
      createdAt: iso,
      repoRoot: repo,
    },
    { goal: 'was running when process died', context: '', acceptance: [] },
  );
  store.append(id, { type: 'state', ts: iso, from: 'queued', to: 'running' });
  const orphan = path.join(cfgDir, 'wt', key, 'tffff');
  fs.mkdirSync(orphan, { recursive: true });
  fs.writeFileSync(path.join(orphan, 'junk.txt'), 'junk');

  const h = makeManager(repo, cfgDir, 'http://127.0.0.1:1');
  await h.mgr.recover();
  const info = h.mgr.getInfo(id);
  assert.equal(info.state, 'interrupted');
  assert.equal(fs.existsSync(orphan), false, 'orphan worktree removed');
  const updates = h.mgr.takeUpdatesText();
  assert.ok(updates && updates.includes('<task_updates>') && updates.includes(id), 'interrupted surfaced in updates');
});

test('tasks: child usage accumulates into main session stats, /cost summary and survives resume replay', async () => {
  const repo = initRepo();
  const server = await scripted([
    anthropicResponse({ toolCalls: [editCall('e1', 'a.txt', 'one', 'ONE')], usage: { input: 100, output: 10 } }),
    anthropicResponse({ toolCalls: [reportCall('r1', { summary: 'edited' })], usage: { input: 120, output: 20 } }),
  ]);
  try {
    const cfgDir = makeTempDir('neko-cfg-');
    const cfg = mockConfig(cfgDir, server.url);
    const { loop } = await AgentLoop.fromConfig({ cwd: repo, config: cfg });
    const mgr = new TaskManager({
      config: cfg,
      configDir: cfgDir,
      mainCwd: repo,
      autoApproveAll: true,
      onTaskUsage: (_id, usage, cost) => loop.recordChildUsage(usage, cost, _id),
    });
    loop.setTaskApi(mgr.mainToolApi());
    loop.taskUpdatesProvider = () => mgr.takeUpdatesText();
    loop.taskCostProvider = () => mgr.taskCostLines();
    const info = await mgr.createTask({ title: 'cost task', brief: { goal: 'edit a.txt' } });
    await mgr.wait({ id: info.id }, 15_000);
    assert.equal(mgr.getInfo(info.id).state, 'review');

    assert.equal(loop.stats.tasks.usage.inputTokens, 220);
    assert.equal(loop.stats.tasks.usage.outputTokens, 30);
    assert.ok(loop.stats.tasks.costUsd > 0);
    const summary = loop.getCostSummary();
    assert.ok(summary.tasks && summary.tasks.items.length === 1);
    assert.equal(summary.tasks!.items[0].id, info.id);
    assert.ok(Math.abs(summary.tasks!.costUsd - loop.stats.tasks.costUsd) < 1e-9);
    const text = formatCostSummary(summary).join('\n');
    assert.match(text, /Delegated tasks/);
    assert.ok(text.includes(info.id));

    // Resume replay restores task usage from the main session JSONL.
    const loaded = SessionStore.open(cfgDir, loop.sessionId).load();
    assert.equal(loaded.stats.tasks.usage.inputTokens, 220);
    assert.ok(loaded.stats.tasks.costUsd > 0);

    // <task_updates> is produced once and consumed by the next main turn.
    const upd = mgr.takeUpdatesText();
    assert.ok(upd && upd.includes('<task_updates>') && upd.includes(info.id) && upd.includes('review'));
    assert.equal(mgr.takeUpdatesText(), null);
    const historyBefore = loop.history.length;
    void historyBefore;
    await loop.dispose();
  } finally {
    await server.close();
  }
});

test('tasks: request changes appends <review round=N> to the same child session, round 2 interdiff, outdated comments', async () => {
  const repo = initRepo();
  const server = await scripted([
    anthropicResponse({ toolCalls: [editCall('e1', 'a.txt', 'one', 'ONE')], usage: { input: 100, output: 10 } }),
    anthropicResponse({ toolCalls: [reportCall('r1', { summary: 'round 1: changed one' })] }),
    anthropicResponse({ toolCalls: [editCall('e2', 'a.txt', 'two', 'TWO')] }),
    anthropicResponse({ toolCalls: [reportCall('r2', { summary: 'round 2: changed two' })] }),
  ]);
  try {
    const h = makeManager(repo, makeTempDir('neko-cfg-'), server.url, { autoApproveAll: true });
    const t = await h.mgr.createTask({ title: 'two rounds', brief: { goal: 'update a.txt' } });
    await h.mgr.wait({ id: t.id }, 15_000);
    assert.equal(h.mgr.getInfo(t.id).state, 'review');

    // Nothing to send yet → requestChanges rejects with a helpful message.
    await assert.rejects(() => h.mgr.requestChanges(t.id), /没有未解决的评论/);

    const cmsg = await h.mgr.addComment(t.id, { file: 'a.txt', line: 2, body: 'change two to TWO' });
    assert.match(cmsg, /Comment c/);
    const res = await h.mgr.requestChanges(t.id);
    assert.match(res, /Round 2/);
    const { tasks } = await h.mgr.wait({ id: t.id }, 15_000);
    assert.equal(tasks[0].state, 'review');
    assert.equal(tasks[0].round, 2);

    // The review message was appended to the SAME child session as a user message.
    const childStore = SessionStore.open(h.cfgDir, t.childSessionId);
    const childText = JSON.stringify(childStore.load().messages);
    assert.ok(childText.includes('<review round=\\"1\\">'), 'review block in the same child session');
    assert.ok(childText.includes('change two to TWO'));
    assert.ok(childText.includes('file=\\"a.txt\\"'));

    // Round patches: round-1 = one→ONE, round-2 = interdiff two→TWO, cumulative has both.
    const store = new TaskStore(h.cfgDir, repoKeyFor(repo));
    const r1 = store.readPatch(t.id, 1);
    const r2 = store.readPatch(t.id, 2);
    assert.match(r1, /\+ONE/);
    assert.ok(!r2.includes('+ONE'), 'interdiff only contains round 2 changes');
    assert.match(r2, /\+TWO/);
    const cumulative = (await h.mgr.getDiff(t.id)).patch;
    assert.match(cumulative, /\+ONE/);
    assert.match(cumulative, /\+TWO/);
    const inter = await h.mgr.getDiff(t.id, { interdiff: true, round: 2 });
    assert.match(inter.patch, /\+TWO/);
    assert.ok(!inter.patch.includes('+ONE'));
    assert.equal((await h.mgr.getDiff(t.id, { round: 1 })).patch, r1);

    // The round-1 comment on line 2 was touched in round 2 → outdated.
    const rec = store.loadRecord(t.id)!;
    assert.equal(rec.comments.length, 1);
    assert.equal(rec.comments[0].outdated, true);
    assert.equal(rec.reports.length, 2);
    assert.equal(rec.reports[1].round, 2);
    // Now there are no unresolved comments/rejections → nothing to request.
    await assert.rejects(() => h.mgr.requestChanges(t.id), /没有未解决的评论/);

    const merged = await h.mgr.mergeTask(t.id);
    assert.equal(merged.ok, true, merged.error);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'ONE\nTWO\n');
  } finally {
    await server.close();
  }
});

test('tasks: merge conflict marks task conflicted without touching main; followMainline + resolve + merge succeeds', async () => {
  const repo = initRepo();
  const server = await scripted([
    anthropicResponse({ toolCalls: [editCall('e1', 'a.txt', 'one', 'task-one')] }),
    anthropicResponse({ toolCalls: [reportCall('r1', { summary: 'set line 1 to task-one' })] }),
    anthropicResponse({ toolCalls: [{ id: 'w1', name: 'write_file', input: { path: 'a.txt', content: 'resolved-one\ntwo\n' } }] }),
    anthropicResponse({ toolCalls: [reportCall('r2', { summary: 'resolved conflict as resolved-one' })] }),
  ]);
  try {
    const h = makeManager(repo, makeTempDir('neko-cfg-'), server.url, { autoApproveAll: true });
    const t = await h.mgr.createTask({ title: 'conflicting edit', brief: { goal: 'change line 1' } });
    await h.mgr.wait({ id: t.id }, 15_000);

    // Mainline moves in a conflicting way.
    fs.writeFileSync(path.join(repo, 'a.txt'), 'main-one\ntwo\n', 'utf8');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'main changes line 1');
    const mainHead = git(repo, 'rev-parse', 'HEAD');

    const res = await h.mgr.mergeTask(t.id);
    assert.equal(res.ok, false);
    assert.equal(res.conflicted, true);
    assert.equal(res.state, 'conflicted');
    assert.deepEqual(res.conflictFiles, ['a.txt']);
    const info = h.mgr.getInfo(t.id);
    assert.equal(info.state, 'conflicted');
    assert.deepEqual(info.conflictFiles, ['a.txt']);
    // Main workspace is untouched and clean (no conflict markers).
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'main-one\ntwo\n');
    assert.equal(git(repo, 'status', '--porcelain'), '');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), mainHead);

    const follow = await h.mgr.followMainline(t.id);
    assert.match(follow, /冲突/);
    const { tasks } = await h.mgr.wait({ id: t.id }, 15_000);
    assert.equal(tasks[0].state, 'review');
    assert.equal(tasks[0].round, 1, 'follow-mainline keeps the round');

    // Diff is now relative to the new mainline commit: main-one → resolved-one.
    const diff = (await h.mgr.getDiff(t.id)).patch;
    assert.match(diff, /-main-one/);
    assert.match(diff, /\+resolved-one/);
    assert.ok(!diff.includes('task-one'), 'old worktree change was resolved away');

    const res2 = await h.mgr.mergeTask(t.id);
    assert.equal(res2.ok, true, res2.error);
    assert.equal(res2.state, 'merged');
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'resolved-one\ntwo\n');
  } finally {
    await server.close();
  }
});

test('tasks: merging one task marks another task touching the same files as stale', async () => {
  const repo = initRepo();
  const server = await scripted([
    anthropicResponse({ toolCalls: [editCall('e1', 'a.txt', 'one', 'ONE-1')] }),
    anthropicResponse({ toolCalls: [reportCall('r1', { summary: 'task 1 edits line 1' })] }),
    anthropicResponse({ toolCalls: [editCall('e2', 'a.txt', 'two', 'TWO-2')] }),
    anthropicResponse({ toolCalls: [reportCall('r2', { summary: 'task 2 edits line 2' })] }),
  ]);
  try {
    const h = makeManager(repo, makeTempDir('neko-cfg-'), server.url, { autoApproveAll: true });
    const a = await h.mgr.createTask({ title: 'task a', brief: { goal: 'edit line 1' } });
    await h.mgr.wait({ id: a.id }, 15_000);
    const b = await h.mgr.createTask({ title: 'task b', brief: { goal: 'edit line 2' } });
    await h.mgr.wait({ id: b.id }, 15_000);
    assert.equal(h.mgr.getInfo(b.id).stale, false);

    const res = await h.mgr.mergeTask(a.id);
    assert.equal(res.ok, true, res.error);
    const infoB = h.mgr.getInfo(b.id);
    assert.equal(infoB.stale, true);
    const store = new TaskStore(h.cfgDir, repoKeyFor(repo));
    assert.deepEqual(store.loadRecord(b.id)!.staleFiles, ['a.txt']);
    const upd = h.events.find((e) => e.type === 'task_update' && e.taskId === b.id && /mainline changed/.test(e.summary ?? ''));
    assert.ok(upd, 'stale notice emitted');
  } finally {
    await server.close();
  }
});

test('tasks: task tools are wired into the main loop (setTaskApi) and inject <task_updates> into the next turn', async () => {
  const repo = initRepo();
  let mainCalls = 0;
  let childCalls = 0;
  const server = await startMockServer(async (req) => {
    const body = req.body;
    if (body.includes('<task id=')) {
      // child requests (brief is the first user message)
      childCalls++;
      if (childCalls === 1) return anthropicResponse({ toolCalls: [editCall('e1', 'a.txt', 'one', 'ONE')] });
      return anthropicResponse({ toolCalls: [reportCall('r1', { summary: 'child finished' })] });
    }
    mainCalls++;
    if (mainCalls === 1) return anthropicResponse({ toolCalls: [{ id: 'tc1', name: 'task_status', input: {} }] });
    return anthropicResponse({ text: 'main done' });
  });
  try {
    const cfgDir = makeTempDir('neko-cfg-');
    const cfg = mockConfig(cfgDir, server.url);
    const { loop } = await AgentLoop.fromConfig({ cwd: repo, config: cfg, autoApproveAll: true });
    const mgr = new TaskManager({ config: cfg, configDir: cfgDir, mainCwd: repo, autoApproveAll: true });
    loop.setTaskApi(mgr.mainToolApi());
    loop.taskUpdatesProvider = () => mgr.takeUpdatesText();

    // Main agent uses task_create through the tool registry (auto-allowed L0).
    const info = await mgr.createTask({ title: 'bg edit', brief: { goal: 'change one' } });
    await mgr.wait({ id: info.id }, 15_000);
    assert.equal(mgr.getInfo(info.id).state, 'review');

    const stop = await loop.submit('check tasks');
    assert.equal(stop, 'end_turn');
    // Second main request (after tool result) carries the <task_updates> block? The block is
    // injected at submit start, so it must be in the first request of this turn.
    const mainReq = server.requests.find((r) => !r.body.includes('<task id='));
    assert.ok(mainReq);
    assert.match(mainReq.body, /<task_updates>/);
    assert.ok(mainReq.body.includes(info.id));
    // And the task_status tool ran and returned the review state.
    assert.ok(server.requests.some((r) => !r.body.includes('<task id=') && r.body.includes('"name":"task_status"')));
    // Main agent never gets a merge tool.
    const tools0 = (mainReq.json.tools as { name: string }[]).map((x) => x.name);
    assert.ok(tools0.includes('task_create'));
    assert.ok(tools0.includes('task_status'));
    assert.ok(!tools0.includes('task_merge'));
    assert.ok(!tools0.includes('task_report'));
    await loop.dispose();
  } finally {
    await server.close();
  }
});

test('tasks: swarm plan validation, confirmation gate, dependency gating, board, P2P messages and lead notes', async () => {
  const repo = initRepo();
  const counts: Record<string, number> = {};
  const server = await startMockServer(async (req) => {
    const first = JSON.stringify(req.json?.messages?.[0] ?? '');
    if (first.includes('alpha-goal')) {
      counts.alpha = (counts.alpha ?? 0) + 1;
      if (counts.alpha === 1) {
        return anthropicResponse({
          toolCalls: [
            { id: 'b1', name: 'board_post', input: { topic: 'findings', body: 'alpha board note' } },
            { id: 'm1', name: 'send_message', input: { to: 'beta', body: 'hello beta from alpha' } },
          ],
        });
      }
      return anthropicResponse({ toolCalls: [reportCall('ra', { summary: 'alpha done' })] });
    }
    if (first.includes('beta-goal')) {
      counts.beta = (counts.beta ?? 0) + 1;
      if (counts.beta === 1) return anthropicResponse({ toolCalls: [reportCall('rb', { summary: 'beta done' })] });
    }
    throw new Error('unexpected swarm request: ' + req.body.slice(0, 200));
  });
  try {
    const cfgDir = makeTempDir('neko-cfg-');
    let planSeen: { swarmId: string; goal: string; roles: { name: string }[] } | null = null;
    const h = makeManager(repo, cfgDir, server.url, {
      autoApproveAll: true,
      confirmSwarmPlan: async (plan) => {
        planSeen = plan;
        return true;
      },
    });

    // Validation: overlapping ownership without dependency is rejected.
    await assert.rejects(
      () =>
        h.mgr.planSwarm({
          goal: 'overlap',
          roles: [
            { name: 'a', brief: { goal: 'ga' }, owns: ['src/**'] },
            { name: 'b', brief: { goal: 'gb' }, owns: ['src/api/**'] },
          ],
        }),
      /overlapping owned scopes/,
    );
    // Validation: dependency cycle is rejected.
    await assert.rejects(
      () =>
        h.mgr.planSwarm({
          goal: 'cycle',
          roles: [
            { name: 'a', brief: { goal: 'ga' }, dependsOn: ['b'] },
            { name: 'b', brief: { goal: 'gb' }, dependsOn: ['a'] },
          ],
        }),
      /cycle/i,
    );
    assert.equal(planSeen, null, 'invalid plans never reach confirmation');
    assert.equal(h.mgr.list().length, 0);

    // Confirmation gate: a declined plan creates nothing.
    const denying = makeManager(repo, makeTempDir('neko-cfg-'), 'http://127.0.0.1:1', {
      confirmSwarmPlan: async () => false,
    });
    const declined = await denying.mgr.planSwarm({ goal: 'nope', roles: [{ name: 'only', brief: { goal: 'g' }, mode: 'readonly' }] });
    assert.match(declined, /尚未创建任何任务/);
    assert.equal(denying.mgr.list().length, 0);

    // Approved plan creates tasks with dependency mapping; beta waits for alpha to be merged.
    const out = await h.mgr.planSwarm({
      goal: 'ship feature',
      roles: [
        { name: 'alpha', title: 'Alpha research', brief: { goal: 'alpha-goal' }, owns: ['docs/**'], mode: 'readonly' },
        { name: 'beta', title: 'Beta research', brief: { goal: 'beta-goal' }, dependsOn: ['alpha'], owns: ['src/**'], mode: 'readonly' },
      ],
    });
    assert.ok(planSeen, 'confirmSwarmPlan called');
    assert.match(out, /蜂群已启动/);
    const list = h.mgr.list();
    assert.equal(list.length, 2);
    const alpha = list.find((t) => t.role === 'alpha')!;
    const beta = list.find((t) => t.role === 'beta')!;
    assert.ok(alpha.swarmId && beta.swarmId === alpha.swarmId);
    assert.deepEqual(beta.dependsOn, [alpha.id]);
    assert.deepEqual(alpha.scope, ['docs/**']);

    const wa = await h.mgr.wait({ id: alpha.id }, 15_000);
    assert.equal(wa.tasks[0].state, 'review');
    // beta stays queued (depends on merged); wait on the swarm returns promptly instead of hanging.
    const wb0 = await h.mgr.wait({ swarmId: alpha.swarmId }, 2000);
    assert.equal(wb0.timedOut, false, 'dep-blocked queued task counts as settled for waiting');
    assert.equal(h.mgr.getInfo(beta.id).state, 'queued');

    // Board + inbox persisted.
    const board = h.mgr.getBoard(alpha.swarmId!);
    assert.ok(board.some((p) => p.topic === 'findings' && p.body === 'alpha board note' && p.from === 'alpha'));
    assert.match(h.mgr.boardRead('findings', undefined, alpha.swarmId), /alpha board note/);
    const inbox = new TaskStore(cfgDir, repoKeyFor(repo)).readInbox(beta.id);
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].from, 'alpha');
    assert.equal(inbox[0].body, 'hello beta from alpha');

    // Merging alpha (readonly → trivial) unblocks beta, which receives the queued P2P message in its first prompt.
    const ma = await h.mgr.mergeTask(alpha.id);
    assert.equal(ma.ok, true);
    assert.equal(ma.state, 'merged');
    const wb = await h.mgr.wait({ id: beta.id }, 15_000);
    assert.equal(wb.tasks[0].state, 'review');
    assert.ok(
      server.requests.some((r) => JSON.stringify(r.json?.messages?.[0] ?? '').includes('beta-goal') && r.body.includes('hello beta from alpha')),
      'P2P message delivered at the start of the receiver turn',
    );

    // Completion notes to the lead + task updates are consumed by the next main turn.
    const lead = h.mgr.getLeadInbox();
    assert.ok(lead.some((m) => m.from === 'alpha' && m.body.includes('alpha done')));
    assert.ok(lead.some((m) => m.from === 'beta' && m.body.includes('beta done')));
    const updates = h.mgr.takeUpdatesText();
    assert.ok(updates && updates.includes('<task_updates>') && updates.includes('<messages') && updates.includes('alpha done'));
    assert.equal(h.mgr.takeUpdatesText(), null);
  } finally {
    await server.close();
  }
});

test('tasks: editing outside an owned scope records a risk and auto-posts to the swarm board', async () => {
  const repo = initRepo();
  const server = await scripted([
    anthropicResponse({ toolCalls: [editCall('e1', 'a.txt', 'one', 'ONE')] }),
    anthropicResponse({ toolCalls: [reportCall('r1', { summary: 'edited a.txt' })] }),
  ]);
  try {
    const cfgDir = makeTempDir('neko-cfg-');
    const h = makeManager(repo, cfgDir, server.url, { autoApproveAll: true });
    const t = await h.mgr.createTask({
      title: 'scoped edit',
      brief: { goal: 'edit a.txt' },
      scope: ['src/**'],
      swarmId: 'sw1',
      role: 'api',
    });
    await h.mgr.wait({ id: t.id }, 15_000);
    const rec = new TaskStore(cfgDir, repoKeyFor(repo)).loadRecord(t.id)!;
    const risks = rec.reports[rec.reports.length - 1].report.risks;
    assert.ok(risks.some((r) => /scope:/.test(r) && /a\.txt/.test(r)), 'risk mentions the out-of-scope file: ' + JSON.stringify(risks));
    const board = h.mgr.getBoard('sw1');
    assert.ok(board.some((p) => p.topic === 'scope-warning' && p.from === 'api' && p.body.includes('a.txt')));
  } finally {
    await server.close();
  }
});

test('tasks: verify command result is stored as a badge on the task info and in report tests', async () => {
  const repo = initRepo();
  const server = await scripted([
    anthropicResponse({ toolCalls: [editCall('e1', 'a.txt', 'one', 'ONE')] }),
    anthropicResponse({ toolCalls: [reportCall('r1', { summary: 'first' })] }),
    anthropicResponse({ toolCalls: [editCall('e2', 'a.txt', 'two', 'TWO')] }),
    anthropicResponse({ toolCalls: [reportCall('r2', { summary: 'second' })] }),
  ]);
  try {
    const cfgDir = makeTempDir('neko-cfg-');
    const cfg = mockConfig(cfgDir, server.url);
    cfg.tasks.verify = 'node -v';
    const events: AgentEvent[] = [];
    const mgr = new TaskManager({ config: cfg, configDir: cfgDir, mainCwd: repo, autoApproveAll: true, emit: (e) => events.push(e) });
    const t1 = await mgr.createTask({ title: 'verify pass', brief: { goal: 'edit one' } });
    await mgr.wait({ id: t1.id }, 15_000);
    const i1 = mgr.getInfo(t1.id);
    assert.equal(i1.verify?.command, 'node -v');
    assert.equal(i1.verify?.result, 'pass');
    const rec1 = new TaskStore(cfgDir, repoKeyFor(repo)).loadRecord(t1.id)!;
    assert.equal(rec1.reports[0].report.tests.find((x) => x.note === 'verify')?.result, 'pass');

    cfg.tasks.verify = 'node --definitely-not-a-real-flag';
    const t2 = await mgr.createTask({ title: 'verify fail', brief: { goal: 'edit two' } });
    await mgr.wait({ id: t2.id }, 15_000);
    const i2 = mgr.getInfo(t2.id);
    assert.equal(i2.verify?.result, 'fail');
    assert.equal(i2.state, 'review', 'verify failure does not block review');
  } finally {
    await server.close();
  }
});

test('tasks: maxConcurrent queues extra tasks until a slot frees up', async () => {
  const repo = initRepo();
  let n = 0;
  const server = await startMockServer(async (req) => {
    const first = JSON.stringify(req.json?.messages?.[0] ?? '');
    if (first.includes('first-goal')) {
      n++;
      if (n === 1) {
        await new Promise((r) => setTimeout(r, 120));
        return anthropicResponse({ toolCalls: [editCall('e1', 'a.txt', 'one', 'ONE')] });
      }
      return anthropicResponse({ toolCalls: [reportCall('r1', { summary: 'first done' })] });
    }
    if (first.includes('second-goal')) {
      return anthropicResponse({ toolCalls: [reportCall('r2', { summary: 'second done' })] });
    }
    throw new Error('unexpected request');
  });
  try {
    const cfgDir = makeTempDir('neko-cfg-');
    const cfg = mockConfig(cfgDir, server.url);
    cfg.tasks.maxConcurrent = 1;
    const mgr = new TaskManager({ config: cfg, configDir: cfgDir, mainCwd: repo, autoApproveAll: true });
    const a = await mgr.createTask({ title: 'first', brief: { goal: 'first-goal' } });
    const b = await mgr.createTask({ title: 'second', brief: { goal: 'second-goal' } });
    assert.equal(mgr.getInfo(a.id).state, 'running');
    assert.equal(mgr.getInfo(b.id).state, 'queued');
    await mgr.wait({ ids: [a.id, b.id] }, 15_000);
    assert.equal(mgr.getInfo(a.id).state, 'review');
    assert.equal(mgr.getInfo(b.id).state, 'review');
  } finally {
    await server.close();
  }
});

test('tasks: non-git workspace uses a shadow repository and applies patches without git', async () => {
  const dir = makeTempDir('neko-plain-');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\n', 'utf8');
  const server = await scripted([
    anthropicResponse({ toolCalls: [editCall('e1', 'a.txt', 'one', 'ONE')] }),
    anthropicResponse({ toolCalls: [reportCall('r1', { summary: 'edited in shadow repo' })] }),
  ]);
  try {
    const cfgDir = makeTempDir('neko-cfg-');
    const h = makeManager(dir, cfgDir, server.url, { autoApproveAll: true });
    const t = await h.mgr.createTask({ title: 'shadow edit', brief: { goal: 'edit a.txt in a non-git dir' } });
    assert.ok(t.worktree && t.worktree.includes(`${path.sep}wt${path.sep}`));
    const { tasks } = await h.mgr.wait({ id: t.id }, 15_000);
    assert.equal(tasks[0].state, 'review');
    assert.equal(tasks[0].files[0]?.path, 'a.txt');
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'one\ntwo\n');
    const res = await h.mgr.mergeTask(t.id, { strategy: 'apply' });
    assert.equal(res.ok, true, res.error);
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'ONE\ntwo\n');
    assert.equal(fs.existsSync(t.worktree!), false);
  } finally {
    await server.close();
  }
});

test('tasks: clean removes worktrees and expires terminal task records older than cleanupDays', async () => {
  const repo = initRepo();
  const server = await scripted([
    anthropicResponse({ toolCalls: [editCall('e1', 'a.txt', 'one', 'ONE')] }),
    anthropicResponse({ toolCalls: [reportCall('r1', { summary: 'done' })] }),
  ]);
  try {
    const cfgDir = makeTempDir('neko-cfg-');
    const cfg = mockConfig(cfgDir, server.url);
    cfg.tasks.cleanupDays = 0;
    const mgr = new TaskManager({ config: cfg, configDir: cfgDir, mainCwd: repo, autoApproveAll: true });
    const t = await mgr.createTask({ title: 'expire me', brief: { goal: 'edit one' } });
    await mgr.wait({ id: t.id }, 15_000);
    assert.equal(mgr.getInfo(t.id).state, 'review');
    await mgr.rejectTask(t.id);
    await new Promise((r) => setTimeout(r, 5));
    const msg = await mgr.clean();
    assert.match(msg, /deleted/);
    assert.equal(mgr.list().length, 0);
    const store = new TaskStore(cfgDir, repoKeyFor(repo));
    assert.equal(fs.existsSync(store.taskDir(t.id)), false);
  } finally {
    await server.close();
  }
});

test('tasks: hasGitRedirectArgs / commandReferencesDir unit checks', () => {
  assert.equal(hasGitRedirectArgs('git status'), false);
  assert.equal(hasGitRedirectArgs('git -C /repo status'), true);
  assert.equal(hasGitRedirectArgs('git --git-dir=.git status'), true);
  assert.equal(hasGitRedirectArgs('GIT_DIR=.git git status'), true);
  assert.equal(hasGitRedirectArgs('echo git -C foo'), true);
  assert.equal(commandReferencesDir('cat "C:\\Repo\\Main\\a.txt"', 'c:/repo/main'), true);
  assert.equal(commandReferencesDir('cat ./a.txt', 'c:/repo/main'), false);
});
