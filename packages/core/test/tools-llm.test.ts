import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createDefaultTools,
  createGuiTools,
  createSkillTools,
  LLMGateway,
  GuiDriverClient,
  APIError,
  normalizeAnthropicUsage,
  normalizeOpenAIUsage,
  normalizeGeminiUsage,
  cleanGeminiSchema,
  buildAnthropicRequest,
  buildOpenAIRequest,
  buildGeminiRequest,
  fetchRemoteModels,
  modelsUrl,
  modelAliasForRemote,
  modelConfigForRemote,
  findRemoteModel,
  resolveProviderForAlias,
} from '../src/index.ts';
import type { AgentEvent, GuiDriverLike, LLMRequest, NekoConfig, SystemSection, ToolContext, ToolDefinition, ToolPreview, ToolSchema } from '../src/index.ts';
import { makeTempDir, mockConfig, startMockServer, anthropicResponse, openaiResponse, geminiResponse } from './helpers.ts';

function toolMap(): Map<string, ToolDefinition> {
  return new Map(createDefaultTools().map((t) => [t.name, t]));
}

function makeCtx(workspace: string, config: NekoConfig, extra: Partial<ToolContext> = {}): ToolContext {
  const scratch = makeTempDir('neko-scratch-');
  return {
    cwd: workspace,
    signal: new AbortController().signal,
    config,
    sessionId: 'test-session',
    tempDir: path.join(scratch, 'tmp'),
    screenshotsDir: path.join(scratch, 'shots'),
    mode: 'normal',
    gui: null,
    todo: [],
    emit: () => {},
    ...extra,
  };
}

function writeFile(root: string, rel: string, content: string): string {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

// ───────────────────────────── coding tools ─────────────────────────────

test('tools: read_file, glob, grep', async () => {
  const ws = makeTempDir('neko-ws-');
  const cfg = mockConfig(makeTempDir(), 'http://127.0.0.1:1');
  const ctx = makeCtx(ws, cfg);
  const tools = toolMap();
  writeFile(ws, 'src/a.ts', 'export const a = 1;\nexport const b = 2;\n// TODO fix a\n');
  writeFile(ws, 'src/b.ts', 'export const c = 3;\n// TODO other\n');
  writeFile(ws, 'README.md', '# Demo\nTODO readme\n');
  writeFile(ws, 'node_modules/pkg/index.ts', '// TODO ignored\n');
  writeFile(ws, 'dist/out.ts', '// TODO ignored too\n');

  // read_file: numbered output
  const r1 = await tools.get('read_file')!.execute({ path: 'src/a.ts' }, ctx);
  assert.equal(r1.isError, undefined);
  const text1 = String(r1.content);
  assert.match(text1, /^ {5}1\texport const a = 1;$/m);
  assert.match(text1, /^ {5}3\t\/\/ TODO fix a$/m);
  assert.equal(r1.meta?.totalLines, 3);
  assert.equal(r1.meta?.truncated, false);

  // read_file: explicit range returns only that range without a truncation notice
  const r2 = await tools.get('read_file')!.execute({ path: 'src/a.ts', start_line: 2, end_line: 2 }, ctx);
  const text2 = String(r2.content);
  assert.match(text2, /^ {5}2\texport const b = 2;$/m);
  assert.ok(!text2.includes('export const a = 1;'));
  assert.equal(r2.meta?.truncated, false);

  // read_file: > 800 lines → truncation notice with continuation hint
  writeFile(ws, 'big.txt', Array.from({ length: 900 }, (_, i) => `line ${i + 1}`).join('\n'));
  const rBig = await tools.get('read_file')!.execute({ path: 'big.txt' }, ctx);
  const textBig = String(rBig.content);
  assert.match(textBig, /^ +800\tline 800$/m);
  assert.ok(!textBig.includes('\tline 801'));
  assert.match(textBig, /showing lines 1-800 of 900\. Call read_file again with start_line=801 to continue\./);
  assert.equal(rBig.meta?.truncated, true);
  const rNext = await tools.get('read_file')!.execute({ path: 'big.txt', start_line: 801 }, ctx);
  assert.match(String(rNext.content), /^ +801\tline 801$/m);
  assert.match(String(rNext.content), /^ +900\tline 900$/m);
  assert.equal(rNext.meta?.truncated, false);

  // read_file: missing file
  const r3 = await tools.get('read_file')!.execute({ path: 'nope.txt' }, ctx);
  assert.equal(r3.isError, true);
  assert.match(String(r3.content), /not found/i);

  // glob: recursive ts files, skips node_modules & dist
  const g1 = await tools.get('glob')!.execute({ pattern: '**/*.ts' }, ctx);
  const files = String(g1.content).split('\n').map((s) => s.replace(/\\/g, '/'));
  assert.ok(files.includes('src/a.ts'));
  assert.ok(files.includes('src/b.ts'));
  assert.ok(!files.some((f) => f.includes('node_modules')));
  assert.ok(!files.some((f) => f.includes('dist/')));

  // glob: basename match without slash
  const g2 = await tools.get('glob')!.execute({ pattern: '*.md' }, ctx);
  assert.match(String(g2.content), /README\.md/);
  const g3 = await tools.get('glob')!.execute({ pattern: '*.zzz' }, ctx);
  assert.match(String(g3.content), /No files matched/);

  // grep: regex over files with include filter
  const p1 = await tools.get('grep')!.execute({ pattern: 'TODO', include: '*.ts' }, ctx);
  const hits = String(p1.content).split('\n').map((s) => s.replace(/\\/g, '/'));
  assert.ok(hits.some((h) => h.startsWith('src/a.ts:3:')));
  assert.ok(hits.some((h) => h.startsWith('src/b.ts:2:')));
  assert.ok(!hits.some((h) => h.includes('README')));
  assert.ok(!hits.some((h) => h.includes('node_modules')));
  assert.equal(p1.meta?.matches, 2);

  // grep: no match + max_results truncation
  const p2 = await tools.get('grep')!.execute({ pattern: 'TODO', max_results: 2 }, ctx);
  assert.equal(p2.meta?.truncated, true, 'matches capped at max_results=2');
  assert.equal(p2.meta?.matches, 2);
  assert.match(String(p2.content), /Results truncated at 2 matches/);
  const p2all = await tools.get('grep')!.execute({ pattern: 'TODO' }, ctx);
  assert.equal(p2all.meta?.matches, 3, 'README + src/a + src/b; node_modules and dist are skipped');
  const p3 = await tools.get('grep')!.execute({ pattern: 'ZZZ_NOPE', path: 'src' }, ctx);
  assert.match(String(p3.content), /No matches found/);
  const p4 = await tools.get('grep')!.execute({ pattern: '[' }, ctx);
  assert.equal(p4.isError, true);

  // run_shell via gate input etc. not here
});

test('tools: edit_file, write_file previews and application', async () => {
  const ws = makeTempDir('neko-ws-');
  const cfg = mockConfig(makeTempDir(), 'http://127.0.0.1:1');
  const ctx = makeCtx(ws, cfg);
  const tools = toolMap();
  const edit = tools.get('edit_file')!;
  const write = tools.get('write_file')!;
  writeFile(ws, 'src/a.ts', 'const x = 1;\nconst y = x + 1;\nconsole.log(x);\nconsole.log(x);\n');

  // preview produces diff + counts without touching disk
  const pv = (await edit.preview!({ path: 'src/a.ts', old_string: 'const y = x + 1;', new_string: 'const y = x + 2;' }, ctx)) as ToolPreview;
  assert.match(pv.summary!, /^edit src\/a\.ts \(\+1 \/ -1\)$/);
  assert.match(pv.diff!, /-const y = x \+ 1;/);
  assert.match(pv.diff!, /\+const y = x \+ 2;/);
  assert.ok(fs.readFileSync(path.join(ws, 'src/a.ts'), 'utf8').includes('x + 1'), 'preview must not apply changes');

  // apply
  const e1 = await edit.execute({ path: 'src/a.ts', old_string: 'const y = x + 1;', new_string: 'const y = x + 2;' }, ctx);
  assert.equal(e1.isError, undefined);
  assert.match(String(e1.content), /^Edited src\/a\.ts \(\+1 \/ -1\)/);
  assert.match(String(e1.meta?.diff), /\+const y = x \+ 2;/);
  assert.ok(fs.readFileSync(path.join(ws, 'src/a.ts'), 'utf8').includes('const y = x + 2;'));

  // ambiguous match without replace_all
  const e2 = await edit.execute({ path: 'src/a.ts', old_string: 'console.log(x);', new_string: 'console.log(y);' }, ctx);
  assert.equal(e2.isError, true);
  assert.match(String(e2.content), /2 occurrences/);

  // replace_all
  const e3 = await edit.execute({ path: 'src/a.ts', old_string: 'console.log(x);', new_string: 'console.log(y);', replace_all: true }, ctx);
  assert.equal(e3.isError, undefined);
  assert.match(String(e3.content), /replace_all/);
  const after = fs.readFileSync(path.join(ws, 'src/a.ts'), 'utf8');
  assert.ok(!after.includes('console.log(x);'));
  assert.equal(after.split('console.log(y);').length - 1, 2);

  // not found / missing file
  const e4 = await edit.execute({ path: 'src/a.ts', old_string: 'does-not-exist', new_string: 'x' }, ctx);
  assert.equal(e4.isError, true);
  const e5 = await edit.execute({ path: 'src/missing.ts', old_string: 'a', new_string: 'b' }, ctx);
  assert.equal(e5.isError, true);

  // write_file: preview for a new file
  const wpv = (await write.preview!({ path: 'notes/new.txt', content: 'line1\nline2\n' }, ctx)) as ToolPreview;
  assert.match(wpv.summary!, /^write notes\/new\.txt \(\+2 \/ -0, new file\)$/);
  assert.ok(!fs.existsSync(path.join(ws, 'notes/new.txt')));
  const w1 = await write.execute({ path: 'notes/new.txt', content: 'line1\nline2\n' }, ctx);
  assert.equal(w1.isError, undefined);
  assert.match(String(w1.content), /^Created notes\/new\.txt \(2 lines, \+2\)/);
  assert.equal(fs.readFileSync(path.join(ws, 'notes/new.txt'), 'utf8'), 'line1\nline2\n');

  // overwrite existing
  const w2 = await write.execute({ path: 'notes/new.txt', content: 'line1\nline2 changed\nline3\n' }, ctx);
  assert.match(String(w2.content), /^Overwrote notes\/new\.txt \(\+2 \/ -1\)/);
  // identical content = no-op
  const w3 = await write.execute({ path: 'notes/new.txt', content: 'line1\nline2 changed\nline3\n' }, ctx);
  assert.match(String(w3.content), /unchanged/);
});

test('tools: todo_write, skills, spawn_subagent stub', async () => {
  const ws = makeTempDir('neko-ws-');
  const cfgDir = makeTempDir('neko-cfg-');
  const cfg = mockConfig(cfgDir, 'http://127.0.0.1:1');
  const events: AgentEvent[] = [];
  const ctx = makeCtx(ws, cfg, { emit: (e) => events.push(e) });
  const tools = toolMap();

  const t = await tools.get('todo_write')!.execute(
    { items: [{ id: '1', title: 'Read code', status: 'completed' }, { id: '2', title: 'Fix bug', status: 'in_progress' }, { id: '3', title: 'Test', status: 'pending' }] },
    ctx,
  );
  assert.equal(ctx.todo.length, 3);
  assert.equal(ctx.todo[1].status, 'in_progress');
  assert.match(String(t.content), /1\/3 completed/);
  assert.match(String(t.content), /\[x\] 1\. Read code/);
  assert.match(String(t.content), /\[~\] 2\. Fix bug/);
  assert.ok(events.some((e) => e.type === 'todo_update' && e.items.length === 3));

  // skill loading from global skills dir
  fs.mkdirSync(path.join(cfgDir, 'skills', 'demo-skill'), { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'skills', 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo skill\n---\n\n# Demo\nFollow these steps.\n', 'utf8');
  const skillTool = createSkillTools().find((s) => s.name === 'load_skill')!;
  const s1 = await skillTool.execute({ name: 'demo-skill' }, ctx);
  assert.equal(s1.isError, undefined);
  assert.match(String(s1.content), /^# Skill: demo-skill/);
  assert.match(String(s1.content), /Follow these steps\./);
  const s2 = await skillTool.execute({ name: 'missing-skill' }, ctx);
  assert.equal(s2.isError, true);

  // spawn_subagent: stub wiring
  let seen: unknown = null;
  const ctx2 = makeCtx(ws, cfg, {
    spawnSubagent: async (req) => {
      seen = req;
      return { text: 'sub-agent says hi', ok: true };
    },
  });
  const sub = tools.get('spawn_subagent')!;
  const r1 = await sub.execute({ role: 'explorer', prompt: 'find things' }, ctx2);
  assert.equal(r1.isError, false);
  assert.equal(String(r1.content), 'sub-agent says hi');
  assert.deepEqual(seen, { role: 'explorer', prompt: 'find things', readonly: true });
  const r2 = await tools.get('spawn_subagent')!.execute({ role: 'x', prompt: 'y' }, ctx);
  assert.equal(r2.isError, true, 'no spawnSubagent wired → error');
});

test('tools: run_shell (powershell) success, failure, truncation + full log', async () => {
  const ws = makeTempDir('neko-ws-');
  const cfg = mockConfig(makeTempDir(), 'http://127.0.0.1:1');
  const ctx = makeCtx(ws, cfg);
  const shell = toolMap().get('run_shell')!;

  const ok = await shell.execute({ command: 'Write-Output "hello-neko"' }, ctx);
  assert.equal(ok.isError, false);
  assert.match(String(ok.content), /^exit_code: 0 · \d+ms/);
  assert.match(String(ok.content), /hello-neko/);
  assert.equal(ok.meta?.exitCode, 0);
  assert.ok(typeof ok.meta?.fullLogPath === 'string' && fs.existsSync(ok.meta!.fullLogPath as string));

  const bad = await shell.execute({ command: 'Write-Output "partial"; exit 3' }, ctx);
  assert.equal(bad.isError, true);
  assert.match(String(bad.content), /^exit_code: 3/);
  assert.match(String(bad.content), /partial/);

  const big = await shell.execute({ command: '1..250 | ForEach-Object { "row-$_" }' }, ctx);
  assert.equal(big.isError, false);
  const text = String(big.content);
  assert.equal(big.meta?.truncated, true);
  assert.equal(big.meta?.totalLines, 250);
  assert.match(text, /row-1\r?\n/);
  assert.match(text, /row-250/);
  assert.ok(!text.includes('row-150') && !text.includes('row-100\n'), 'middle lines omitted');
  assert.match(text, /\.\.\. \[90 lines omitted — full log: .+\.log\]/);
  const logPath = big.meta?.fullLogPath as string;
  assert.ok(fs.existsSync(logPath));
  assert.equal(fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter((l) => l.startsWith('row-')).length, 250);

  // cd / cwd respected
  const cwdRes = await shell.execute({ command: 'Write-Output (Get-Location).Path' }, ctx);
  assert.ok(String(cwdRes.content).toLowerCase().includes(path.basename(ws).toLowerCase()));
});

// ───────────────────────────── LLM adapters ─────────────────────────────

const L1: SystemSection = { id: 'l1', text: 'SYSTEM ONE' };
const L3: SystemSection = { id: 'l3', text: 'RULES', cacheBreakpoint: true };
const TOOLS: ToolSchema[] = [
  { name: 'read_file', description: 'Read a file', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'glob', description: 'Find files', inputSchema: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] } },
];

test('anthropic adapter: request layout (cache breakpoints, tools, tool_result) + SSE stream', async () => {
  const server = await startMockServer(() =>
    anthropicResponse({
      text: 'Hello from mock',
      thinking: 'pondering',
      toolCalls: [{ id: 'toolu_1', name: 'read_file', input: { path: 'a.ts' } }],
      usage: { input: 12, output: 7, cacheRead: 80, cacheWrite: 30 },
    }),
  );
  try {
    const cfg = mockConfig(makeTempDir(), server.url);
    const gw = new LLMGateway({ config: cfg, maxRetries: 0 });
    const req: LLMRequest = {
      model: 'mock',
      system: [L1, L3],
      tools: TOOLS,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hmm', signature: 'sig-1' },
            { type: 'text', text: 'calling' },
            { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'x.ts' } },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              toolUseId: 'toolu_1',
              content: [
                { type: 'text', text: 'file body' },
                { type: 'image', mediaType: 'image/png', dataBase64: 'iVBORw0KGgo=' },
              ],
            },
          ],
          meta: { kind: 'tool_result' },
        },
        { role: 'user', content: [{ type: 'text', text: '<system_reminder>soft limit</system_reminder>' }], meta: { kind: 'reminder' } },
      ],
      maxTokens: 500,
    };
    const events = [];
    for await (const ev of gw.stream(req)) events.push(ev);

    // request verification
    assert.equal(server.requests.length, 1);
    const r = server.requests[0];
    assert.equal(r.method, 'POST');
    assert.match(r.url, /\/v1\/messages$/);
    assert.equal(r.headers['x-api-key'], 'test-key');
    assert.ok(typeof r.headers['anthropic-version'] === 'string');
    const body = r.json;
    assert.equal(body.model, 'mock-model');
    assert.equal(body.stream, true);
    assert.equal(body.max_tokens, 500);
    // system: L1 plain, L3 with cache breakpoint
    assert.equal(body.system.length, 2);
    assert.equal(body.system[0].text, 'SYSTEM ONE');
    assert.equal(body.system[0].cache_control, undefined);
    assert.equal(body.system[1].text, 'RULES');
    assert.deepEqual(body.system[1].cache_control, { type: 'ephemeral' });
    // tools: last tool carries the breakpoint
    assert.equal(body.tools.length, 2);
    assert.equal(body.tools[0].name, 'read_file');
    assert.equal(body.tools[0].cache_control, undefined);
    assert.deepEqual(body.tools[1].cache_control, { type: 'ephemeral' });
    assert.equal(body.tools[1].input_schema.type, 'object');
    // messages: thinking with signature preserved, tool_result with image, sliding breakpoint on last non-reminder msg
    // (the trailing reminder is merged into the same user turn by the API's consecutive-role merging)
    assert.equal(body.messages.length, 3);
    assert.equal(body.messages[0].role, 'user');
    assert.equal(body.messages[1].role, 'assistant');
    assert.deepEqual(body.messages[1].content[0], { type: 'thinking', thinking: 'hmm', signature: 'sig-1' });
    const lastUser = body.messages[2];
    assert.equal(lastUser.role, 'user');
    const tr = lastUser.content[0];
    assert.equal(tr.type, 'tool_result');
    assert.equal(tr.tool_use_id, 'toolu_1');
    assert.equal(tr.content[0].text, 'file body');
    assert.equal(tr.content[1].type, 'image');
    assert.deepEqual(tr.content[1].source, { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' });
    assert.deepEqual(tr.cache_control, { type: 'ephemeral' }, 'B3 breakpoint on the last non-reminder block');
    const reminder = lastUser.content[1];
    assert.equal(reminder.type, 'text');
    assert.match(reminder.text, /system_reminder/);
    assert.equal(reminder.cache_control, undefined, 'ephemeral reminder is never cached');

    // stream events
    const text = events.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text).join('');
    assert.equal(text, 'Hello from mock');
    const thinking = events.filter((e) => e.type === 'thinking_delta').map((e) => (e as { text: string }).text).join('');
    assert.equal(thinking, 'pondering');
    const tcEnd = events.find((e) => e.type === 'tool_call_end') as { id: string; name: string; input: Record<string, unknown> } | undefined;
    assert.ok(tcEnd);
    assert.equal(tcEnd.name, 'read_file');
    assert.deepEqual(tcEnd.input, { path: 'a.ts' });
    assert.ok(events.some((e) => e.type === 'tool_call_start' && e.name === 'read_file'));
    assert.ok(events.some((e) => e.type === 'tool_call_delta'));
    const done = events[events.length - 1] as Extract<(typeof events)[number], { type: 'done' }>;
    assert.equal(done.type, 'done');
    assert.equal(done.stopReason, 'tool_use');
    assert.deepEqual(done.usage, { inputTokens: 12, outputTokens: 7, cacheReadTokens: 80, cacheWriteTokens: 30 });
    assert.equal(done.message.role, 'assistant');
    const types = done.message.content.map((b) => b.type);
    assert.deepEqual(types, ['thinking', 'text', 'tool_use']);
    assert.equal((done.message.content[2] as { id: string }).id, tcEnd.id);
    assert.equal((done.message.content[0] as { signature?: string }).signature, 'sig_mock');
  } finally {
    await server.close();
  }
});

test('anthropic adapter: usage normalization, error mapping, retry policy', async () => {
  assert.deepEqual(
    normalizeAnthropicUsage({ input_tokens: 5, output_tokens: 9, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 }),
    { inputTokens: 5, outputTokens: 9, cacheReadTokens: 100, cacheWriteTokens: 20 },
  );
  assert.deepEqual(normalizeAnthropicUsage(null), { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });

  let call = 0;
  const server = await startMockServer((req) => {
    call++;
    const lastMsg = JSON.stringify(req.json?.messages ?? []);
    if (lastMsg.includes('FAIL_401')) {
      return { status: 401, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'bad key' } }) };
    }
    if (call === 1) {
      return { status: 500, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'server exploded' } }) };
    }
    return anthropicResponse({ text: 'recovered' });
  });
  try {
    const cfg = mockConfig(makeTempDir(), server.url);
    const gw = new LLMGateway({ config: cfg, maxRetries: 2, retryDelayMs: 10 });
    // first request 500 → retried → 200 recovered
    const res = await gw.complete({ model: 'mock', system: [L1], tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] });
    assert.equal((res.message.content[0] as { text: string }).text, 'recovered');
    assert.equal(server.requests.length, 2, 'one retry after a 500');

    // non-retryable 401 → immediate error event, no retry
    const before = server.requests.length;
    let err: { type?: string; status?: number; message: string; retryable?: boolean } | undefined;
    for await (const ev of gw.stream({ model: 'mock', system: [L1], tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'FAIL_401' }] }] })) {
      if (ev.type === 'error') err = ev.error;
    }
    assert.ok(err);
    assert.equal(err!.status, 401);
    assert.equal(err!.retryable, false);
    assert.equal(server.requests.length, before + 1, '401 must not be retried');

    // complete() throws APIError
    await assert.rejects(
      () => gw.complete({ model: 'mock', system: [L1], tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'FAIL_401' }] }] }),
      (e: unknown) => e instanceof APIError && e.status === 401,
    );

    // unknown alias → helpful error listing aliases
    await assert.rejects(
      () => gw.complete({ model: 'nope', system: [L1], tools: [], messages: [] }),
      /nope/,
    );
  } finally {
    await server.close();
  }
});

test('anthropic request builder: first assistant history gets a user prelude, empty text blocks dropped', () => {
  const cfg = mockConfig(makeTempDir(), 'http://x');
  const resolved = new LLMGateway({ config: cfg }).resolveModel('mock');
  const body = buildAnthropicRequest(
    resolved,
    {
      model: 'mock',
      system: [L1],
      tools: [],
      messages: [
        { role: 'assistant', content: [{ type: 'text', text: '' }, { type: 'text', text: 'I continue' }] },
        { role: 'user', content: [{ type: 'text', text: 'ok' }, { type: 'text', text: '   ' }] },
        { role: 'user', content: [{ type: 'text', text: 'same role merged' }] },
      ],
    },
  );
  const msgs = body.messages as Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
  assert.equal(msgs[0].role, 'user');
  assert.equal(msgs[0].content[0].text, '(continue)');
  assert.equal(msgs[1].role, 'assistant');
  assert.equal(msgs[1].content.length, 1);
  assert.equal(msgs[2].role, 'user');
  assert.equal(msgs[2].content.length, 2, 'merged consecutive user messages, dropped whitespace-only text');
});

test('openai adapter: request layout + SSE stream (reasoning, tool calls, cached usage)', async () => {
  const server = await startMockServer(() =>
    openaiResponse({
      text: 'Hi there',
      reasoning: 'let me think',
      toolCalls: [{ id: 'call_2', name: 'glob', arguments: '{"pattern":"**/*.ts"}' }],
      usage: { prompt: 100, completion: 20, cached: 40 },
    }),
  );
  try {
    const cfg = mockConfig(makeTempDir(), server.url, { providers: { mock: { type: 'openai', baseUrl: server.url, apiKey: 'sk-test' } } });
    const gw = new LLMGateway({ config: cfg, maxRetries: 0 });
    const req: LLMRequest = {
      model: 'mock',
      system: [{ id: 'l1', text: 'You are a coding agent.' }],
      tools: [TOOLS[0]],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'read a.ts' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'sure' }, { type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a.ts' } }] },
        { role: 'user', content: [{ type: 'tool_result', toolUseId: 'call_1', content: 'file text' }], meta: { kind: 'tool_result' } },
      ],
      maxTokens: 300,
    };
    const events = [];
    for await (const ev of gw.stream(req)) events.push(ev);

    assert.equal(server.requests.length, 1);
    const r = server.requests[0];
    assert.match(r.url, /\/chat\/completions$/);
    assert.equal(r.headers.authorization, 'Bearer sk-test');
    const body = r.json;
    assert.equal(body.model, 'mock-model');
    assert.equal(body.stream, true);
    assert.deepEqual(body.stream_options, { include_usage: true });
    assert.equal(body.messages[0].role, 'system');
    assert.equal(body.messages[0].content, 'You are a coding agent.');
    assert.equal(body.messages[1].role, 'user');
    assert.equal(body.messages[2].role, 'assistant');
    assert.equal(body.messages[2].tool_calls[0].id, 'call_1');
    assert.equal(body.messages[2].tool_calls[0].type, 'function');
    assert.equal(body.messages[2].tool_calls[0].function.name, 'read_file');
    assert.equal(body.messages[2].tool_calls[0].function.arguments, '{"path":"a.ts"}');
    assert.equal(body.messages[3].role, 'tool');
    assert.equal(body.messages[3].tool_call_id, 'call_1');
    assert.equal(body.messages[3].content, 'file text');
    assert.equal(body.tools[0].type, 'function');
    assert.equal(body.tools[0].function.name, 'read_file');
    assert.equal(body.tools[0].function.parameters.type, 'object');

    const text = events.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text).join('');
    assert.equal(text, 'Hi there');
    const thinking = events.filter((e) => e.type === 'thinking_delta').map((e) => (e as { text: string }).text).join('');
    assert.equal(thinking, 'let me think');
    const tcEnd = events.find((e) => e.type === 'tool_call_end') as { id: string; name: string; input: Record<string, unknown> } | undefined;
    assert.ok(tcEnd);
    assert.equal(tcEnd.id, 'call_2');
    assert.equal(tcEnd.name, 'glob');
    assert.deepEqual(tcEnd.input, { pattern: '**/*.ts' });
    const done = events[events.length - 1] as Extract<(typeof events)[number], { type: 'done' }>;
    assert.equal(done.type, 'done');
    assert.equal(done.stopReason, 'tool_use');
    assert.deepEqual(done.usage, { inputTokens: 60, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 0 });
    const toolBlock = done.message.content.find((b) => b.type === 'tool_use') as { id: string; name: string; input: Record<string, unknown> } | undefined;
    assert.ok(toolBlock);
    assert.equal(toolBlock.id, tcEnd.id);
    assert.equal(toolBlock.name, 'glob');
    assert.ok(done.message.content.some((b) => b.type === 'thinking'));
  } finally {
    await server.close();
  }
});

test('openai adapter: request builder details (user images, extra tool images, max_completion_tokens)', () => {
  assert.deepEqual(normalizeOpenAIUsage({ prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 } }), {
    inputTokens: 60,
    outputTokens: 20,
    cacheReadTokens: 40,
    cacheWriteTokens: 0,
  });
  const cfg = mockConfig(makeTempDir(), 'http://x', { providers: { mock: { type: 'openai', baseUrl: 'http://x', apiKey: 'k' } } });
  const resolved = new LLMGateway({ config: cfg }).resolveModel('mock');
  const body = buildOpenAIRequest(
    resolved,
    {
      model: 'mock',
      system: [L1],
      tools: [],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look at this' },
            { type: 'image', mediaType: 'image/png', dataBase64: 'AAAA' },
          ],
        },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'a.ts' } }] },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              toolUseId: 't1',
              content: [
                { type: 'text', text: 'shot' },
                { type: 'image', mediaType: 'image/png', dataBase64: 'BBBB' },
              ],
            },
          ],
          meta: { kind: 'tool_result' },
        },
      ],
      maxTokens: 123,
    },
  );
  const msgs = body.messages as Array<{ role: string; content: unknown; tool_call_id?: string }>;
  const userMsgs = msgs.filter((m) => m.role === 'user');
  assert.equal(userMsgs.length, 2, 'one user message for the prompt text+image, one follow-up for the tool-result image');
  const parts = userMsgs[0].content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
  assert.ok(Array.isArray(parts));
  assert.equal(parts[0].type, 'text');
  assert.equal(parts[0].text, 'look at this');
  assert.ok(parts.some((p) => p.type === 'image_url' && p.image_url!.url === 'data:image/png;base64,AAAA'));
  const toolMsg = msgs.find((m) => m.role === 'tool')!;
  assert.equal(toolMsg.tool_call_id, 't1');
  assert.equal(toolMsg.content, 'shot');
  const followUp = userMsgs[1].content as Array<{ type: string; image_url?: { url: string } }>;
  assert.ok(Array.isArray(followUp) && followUp.some((p) => p.type === 'image_url' && p.image_url!.url === 'data:image/png;base64,BBBB'), 'extra images follow the tool message as a user message');
  assert.equal(body.max_tokens, 123);
  // max_completion_tokens via extraBody drops max_tokens
  const body2 = buildOpenAIRequest({ ...resolved, extra: { ...resolved.extra, extraBody: { max_completion_tokens: 2048 } } }, { model: 'mock', system: [], tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] });
  assert.equal(body2.max_completion_tokens, 2048);
  assert.equal(body2.max_tokens, undefined);
});

test('gemini adapter: URL, headers, functionCall → tool_result round-trip', async () => {
  const server = await startMockServer(() =>
    geminiResponse({
      text: 'Gemini says hi',
      functionCalls: [{ name: 'read_file', args: { path: 'x.ts' } }],
      usage: { prompt: 50, candidates: 10, cached: 5 },
    }),
  );
  try {
    const cfg = mockConfig(makeTempDir(), server.url, { providers: { mock: { type: 'gemini', baseUrl: server.url, apiKey: 'gm-key' } } });
    const gw = new LLMGateway({ config: cfg, maxRetries: 0 });
    const req: LLMRequest = {
      model: 'mock',
      system: [L1],
      tools: [TOOLS[0]],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      maxTokens: 256,
    };
    const events = [];
    for await (const ev of gw.stream(req)) events.push(ev);

    assert.equal(server.requests.length, 1);
    const r = server.requests[0];
    assert.match(r.url, /\/v1beta\/models\/mock-model:streamGenerateContent\?alt=sse$/);
    assert.equal(r.headers['x-goog-api-key'], 'gm-key');
    const body = r.json;
    assert.equal(body.systemInstruction.parts[0].text, 'SYSTEM ONE');
    assert.equal(body.contents[0].role, 'user');
    assert.equal(body.contents[0].parts[0].text, 'hi');
    assert.equal(body.generationConfig.maxOutputTokens, 256);
    assert.equal(body.tools[0].functionDeclarations[0].name, 'read_file');
    assert.equal(body.tools[0].functionDeclarations[0].parameters.additionalProperties, undefined, 'unsupported JSON-schema keywords stripped');

    const text = events.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text).join('');
    assert.equal(text, 'Gemini says hi');
    const tcEnd = events.find((e) => e.type === 'tool_call_end') as { id: string; name: string; input: Record<string, unknown> } | undefined;
    assert.ok(tcEnd);
    assert.equal(tcEnd.name, 'read_file');
    assert.deepEqual(tcEnd.input, { path: 'x.ts' });
    assert.match(tcEnd.id, /^gemini_call_/);
    const done = events[events.length - 1] as Extract<(typeof events)[number], { type: 'done' }>;
    assert.equal(done.type, 'done');
    assert.equal(done.stopReason, 'tool_use');
    assert.deepEqual(done.usage, { inputTokens: 45, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 0 });

    // second request: assistant tool_call + tool_result round trip
    const req2: LLMRequest = {
      model: 'mock',
      system: [L1],
      tools: [TOOLS[0]],
      messages: [...req.messages, done.message, { role: 'user', content: [{ type: 'tool_result', toolUseId: tcEnd.id, content: 'file body' }], meta: { kind: 'tool_result' } }],
    };
    for await (const _ev of gw.stream(req2)) {
      // drain
    }
    const body2 = server.requests[1].json;
    assert.equal(body2.contents.length, 3);
    assert.equal(body2.contents[1].role, 'model');
    const fcPart = body2.contents[1].parts.find((p: { functionCall?: unknown }) => p.functionCall);
    assert.deepEqual(fcPart.functionCall, { name: 'read_file', args: { path: 'x.ts' } });
    assert.equal(body2.contents[2].role, 'user');
    assert.equal(body2.contents[2].parts[0].functionResponse.name, 'read_file');
    assert.deepEqual(body2.contents[2].parts[0].functionResponse.response, { result: 'file body' });
  } finally {
    await server.close();
  }
});

test('gemini adapter: helpers', () => {
  assert.deepEqual(normalizeGeminiUsage({ promptTokenCount: 50, candidatesTokenCount: 10, thoughtsTokenCount: 4, cachedContentTokenCount: 5 }), {
    inputTokens: 45,
    outputTokens: 14,
    cacheReadTokens: 5,
    cacheWriteTokens: 0,
  });
  assert.deepEqual(cleanGeminiSchema({ type: 'object', additionalProperties: false, properties: { a: { type: ['string', 'null'], default: 'x' } }, required: ['a'] }), {
    type: 'object',
    properties: { a: { type: 'string', nullable: true } },
    required: ['a'],
  });
  const cfg = mockConfig(makeTempDir(), 'http://x', { providers: { mock: { type: 'gemini', baseUrl: 'http://x', apiKey: 'k' } } });
  const resolved = new LLMGateway({ config: cfg }).resolveModel('mock');
  const body = buildGeminiRequest(resolved, {
    model: 'mock',
    system: [],
    tools: [],
    messages: [{ role: 'assistant', content: [{ type: 'text', text: 'leading assistant' }] }],
  });
  const contents = body.contents as Array<{ role: string; parts: Array<{ text?: string }> }>;
  assert.equal(contents[0].role, 'user');
  assert.equal(contents[0].parts[0].text, '(continue)');
});

// ───────────────────────────── GUI tools + driver client ─────────────────────────────

class FakeGuiDriver implements GuiDriverLike {
  paused = false;
  requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  handlers = new Set<(method: string, params: Record<string, unknown>) => void>();
  responses = new Map<string, (params: Record<string, unknown>) => Record<string, unknown>>();
  async ensureStarted(): Promise<void> {}
  isRunning(): boolean {
    return true;
  }
  async request<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.requests.push({ method, params });
    const fn = this.responses.get(method);
    return (fn ? fn(params) : { ok: true }) as T;
  }
  onNotification(handler: (method: string, params: Record<string, unknown>) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
  async stop(): Promise<void> {}
  emit(method: string, params: Record<string, unknown>): void {
    for (const h of this.handlers) h(method, params);
  }
}

test('gui tools: screenshot, mouse, keyboard, window, wait against a fake driver', async () => {
  const ws = makeTempDir('neko-ws-');
  const cfg = mockConfig(makeTempDir(), 'http://127.0.0.1:1');
  const driver = new FakeGuiDriver();
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
  driver.responses.set('screenshot', () => ({
    ok: true,
    image_base64: png,
    mime: 'image/png',
    width: 1280,
    height: 720,
    display: 0,
    scale: 1.5,
    logical_width: 1280,
    logical_height: 720,
    engine: 'dxgi',
    uia: 'Window "Notepad" [Edit "Text"]',
  }));
  driver.responses.set('mouse', () => ({ ok: true, visual_changed: true, settle_ms: 350 }));
  driver.responses.set('keyboard', () => ({ ok: true, method: 'unicode' }));
  driver.responses.set('window', (params) => {
    if (params.action === 'list') {
      return {
        ok: true,
        windows: [{ hwnd: 0x1a2b, title: 'Notepad', process: 'notepad.exe', pid: 42, x: 0, y: 0, width: 800, height: 600, minimized: false, elevated: false, foreground: true }],
      };
    }
    return { ok: true, window: { hwnd: 0x1a2b, title: 'Notepad', process: 'notepad.exe', pid: 42, x: 0, y: 0, width: 800, height: 600 } };
  });
  driver.responses.set('wait', () => ({ ok: true }));
  const ctx = makeCtx(ws, cfg, { gui: driver });
  const tools = new Map(createGuiTools().map((t) => [t.name, t]));

  // computer_screenshot
  const s1 = await tools.get('computer_screenshot')!.execute({ with_uia: true }, ctx);
  assert.equal(s1.isError, undefined);
  assert.ok(Array.isArray(s1.content));
  const blocks = s1.content as unknown as Array<Record<string, unknown>>;
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, 'text');
  assert.match(String(blocks[0].text), /1280x720/);
  assert.match(String(blocks[0].text), /UI Automation tree/);
  assert.match(String(blocks[0].text), /Notepad/);
  const img = blocks[1] as { type: string; mediaType: string; dataBase64: string; path: string; width: number; height: number; caption: string };
  assert.equal(img.type, 'image');
  assert.equal(img.mediaType, 'image/png');
  assert.equal(img.dataBase64, png);
  assert.equal(img.width, 1280);
  assert.equal(img.height, 720);
  assert.match(img.caption, /screenshot display 0 \(1280x720\)/);
  assert.ok(fs.existsSync(img.path), 'screenshot png written to disk');
  assert.deepEqual(fs.readFileSync(img.path), Buffer.from(png, 'base64'));
  const shotReq = driver.requests.find((r) => r.method === 'screenshot')!;
  assert.equal(shotReq.params.max_long_edge, cfg.gui.maxLongEdge);
  assert.equal(shotReq.params.coord_space, 'logical');
  assert.equal(shotReq.params.with_uia, true);

  // computer_mouse
  const m1 = await tools.get('computer_mouse')!.execute({ action: 'click', x: 500, y: 500 }, ctx);
  assert.equal(m1.isError, undefined);
  assert.match(String(m1.content), /visual_changed: true/);
  const mReq = driver.requests.find((r) => r.method === 'mouse')!;
  assert.equal(mReq.params.action, 'click');
  assert.equal(mReq.params.coord_space, 'norm_1000');
  assert.equal(mReq.params.settle_ms, cfg.gui.settleMs);

  // no visual change hint
  driver.responses.set('mouse', () => ({ ok: true, visual_changed: false, settle_ms: 350 }));
  const m2 = await tools.get('computer_mouse')!.execute({ action: 'click', x: 1, y: 1 }, ctx);
  assert.match(String(m2.content), /No visual change/);
  // interrupted / elevated_blocked errors
  driver.responses.set('mouse', () => ({ ok: false, interrupted: true, error: 'human_mouse_move' }));
  const m3 = await tools.get('computer_mouse')!.execute({ action: 'move', x: 1, y: 1 }, ctx);
  assert.equal(m3.isError, true);
  assert.match(String(m3.content), /human input was detected/);
  driver.responses.set('mouse', () => ({ ok: false, elevated_blocked: true }));
  const m4 = await tools.get('computer_mouse')!.execute({ action: 'click', x: 1, y: 1 }, ctx);
  assert.equal(m4.isError, true);
  assert.match(String(m4.content), /UIPI/);
  // invalid action
  const m5 = await tools.get('computer_mouse')!.execute({ action: 'fly', x: 1, y: 1 }, ctx);
  assert.equal(m5.isError, true);

  // computer_keyboard
  const k1 = await tools.get('computer_keyboard')!.execute({ action: 'type', text: '你好 hello' }, ctx);
  assert.equal(k1.isError, undefined);
  assert.match(String(k1.content), /Typed 8 char\(s\)/);
  assert.equal(driver.requests.filter((r) => r.method === 'keyboard').pop()!.params.text, '你好 hello');
  const k2 = await tools.get('computer_keyboard')!.execute({ action: 'hotkey', keys: ['ctrl', 'c'] }, ctx);
  assert.match(String(k2.content), /Hotkey ctrl\+c/);
  const k3 = await tools.get('computer_keyboard')!.execute({ action: 'type' }, ctx);
  assert.equal(k3.isError, true);

  // computer_window
  const wl = await tools.get('computer_window')!.execute({ action: 'list' }, ctx);
  assert.match(String(wl.content), /1 window\(s\)/);
  assert.match(String(wl.content), /"Notepad" \[notepad\.exe\] pid=42/);
  assert.match(String(wl.content), /foreground/);
  const wf = await tools.get('computer_window')!.execute({ action: 'focus', title_pattern: 'Note' }, ctx);
  assert.match(String(wf.content), /Window focus ok/);
  assert.equal(driver.requests.filter((r) => r.method === 'window').pop()!.params.title_pattern, 'Note');

  // computer_wait: default returns screenshot; false skips it
  const shotsBefore = driver.requests.filter((r) => r.method === 'screenshot').length;
  const wait1 = await tools.get('computer_wait')!.execute({ ms: 10, screenshot_after: false }, ctx);
  assert.match(String(wait1.content), /Waited 10ms/);
  assert.equal(driver.requests.filter((r) => r.method === 'screenshot').length, shotsBefore);
  const wait2 = await tools.get('computer_wait')!.execute({ ms: 999999 }, ctx);
  assert.ok(Array.isArray(wait2.content));
  const wait2Blocks = wait2.content as unknown as Array<Record<string, unknown>>;
  assert.equal(wait2Blocks[0].type, 'text');
  assert.match(String(wait2Blocks[0].text), /Waited 60000ms/);
  assert.equal(driver.requests.filter((r) => r.method === 'screenshot').length, shotsBefore + 1);

  // GUI disabled → helpful error
  const ctxNoGui = makeCtx(ws, cfg);
  const off = await tools.get('computer_screenshot')!.execute({}, ctxNoGui);
  assert.equal(off.isError, true);
  assert.match(String(off.content), /disabled/);
});

test('GuiDriverClient: NDJSON JSON-RPC round trip, notifications, pause/resume, stop', async () => {
  const dir = makeTempDir('neko-driver-');
  const script = path.join(dir, 'fake-driver.mjs');
  fs.writeFileSync(
    script,
    `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: { ok: true, version: 'fake-0.1' } });
  if (method === 'status') return send({ jsonrpc: '2.0', id, result: { ok: true, paused: false } });
  if (method === 'mouse') {
    send({ jsonrpc: '2.0', method: 'event.user_interrupt', params: { reason: 'human_mouse_move', delta_px: 4 } });
    return send({ jsonrpc: '2.0', id, result: { ok: false, interrupted: true, error: 'human_mouse_move' } });
  }
  if (method === 'resume') return send({ jsonrpc: '2.0', id, result: { ok: true } });
  if (method === 'fail') return send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'boom' } });
  if (method === 'shutdown') {
    send({ jsonrpc: '2.0', id, result: { ok: true } });
    setTimeout(() => process.exit(0), 10);
    return;
  }
  return send({ jsonrpc: '2.0', id, result: { ok: true, echo: method, params } });
});
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'event.ready', params: {} }) + '\\n');
`,
    'utf8',
  );
  const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  const client = new GuiDriverClient({
    driverPath: path.join(dir, 'nonexistent.exe'),
    requestTimeoutMs: 5000,
    spawnOverride: { command: process.execPath, args: [script] },
    notify: (method, params) => notifications.push({ method, params }),
  });
  const viaHandler: string[] = [];
  client.onNotification((m) => viaHandler.push(m));
  try {
    assert.equal(client.isRunning(), false);
    await client.ensureStarted();
    assert.equal(client.isRunning(), true);
    const pong = await client.request<{ ok: boolean; version: string }>('ping');
    assert.equal(pong.ok, true);
    assert.equal(pong.version, 'fake-0.1');

    const echo = await client.request<{ echo: string; params: Record<string, unknown> }>('window', { a: 1 });
    assert.equal(echo.echo, 'window');
    assert.deepEqual(echo.params, { a: 1 });

    // notification flips paused flag and reaches both notify + handlers
    const res = await client.request<{ ok: boolean; interrupted: boolean }>('mouse', { action: 'move' });
    assert.equal(res.interrupted, true);
    assert.equal(client.paused, true);
    assert.ok(notifications.some((n) => n.method === 'event.user_interrupt' && n.params.reason === 'human_mouse_move'));
    assert.ok(viaHandler.includes('event.user_interrupt'));

    await client.resume();
    assert.equal(client.paused, false);

    await assert.rejects(() => client.request('fail'), /boom/);

    await client.stop();
    assert.equal(client.isRunning(), false);
    await assert.rejects(() => client.request('ping'), /not running/);
  } finally {
    await client.stop();
  }
});

// ───────────────────────────── dynamic model discovery ─────────────────────────────

test('models: fetchRemoteModels parses Anthropic, OpenAI-compatible and Gemini model lists', async () => {
  // Anthropic-style gateway whose baseUrl already ends with /v1, paginated via has_more / last_id
  const seenAuth: Array<{ url: string; key: string; version: string }> = [];
  const anth = await startMockServer((req) => {
    seenAuth.push({ url: req.url, key: String(req.headers['x-api-key'] ?? ''), version: String(req.headers['anthropic-version'] ?? '') });
    if (req.url.includes('after_id=claude-a')) {
      return { body: JSON.stringify({ data: [{ type: 'model', id: 'claude-b', display_name: 'Claude B', context_window: 500_000, max_output_tokens: 32_000 }], has_more: false }) };
    }
    if (req.url.startsWith('/v1/models')) {
      return {
        body: JSON.stringify({
          data: [
            { type: 'model', id: 'claude-a', display_name: 'Claude A', max_input_tokens: 200_000, max_output_tokens: 8_192 },
            { type: 'model', id: 'claude-a' },
          ],
          has_more: true,
          last_id: 'claude-a',
        }),
      };
    }
    return { status: 404, body: JSON.stringify({ error: { message: 'not found' } }) };
  });
  try {
    const cfg = mockConfig(makeTempDir(), `${anth.url}/v1`);
    const models = await fetchRemoteModels(cfg);
    assert.deepEqual(models.map((m) => m.id), ['claude-a', 'claude-b']);
    assert.equal(models[0].displayName, 'Claude A');
    assert.equal(models[0].contextWindow, 200_000);
    assert.equal(models[0].maxOutputTokens, 8_192);
    assert.equal(models[1].contextWindow, 500_000);
    assert.equal(seenAuth.length, 2);
    assert.equal(seenAuth[0].url, '/v1/models?limit=1000');
    assert.equal(seenAuth[0].key, cfg.providers.mock!.apiKey);
    assert.equal(seenAuth[0].version, '2023-06-01');
    assert.ok(seenAuth[1].url.includes('after_id=claude-a'), seenAuth[1].url);
  } finally {
    await anth.close();
  }

  // OpenAI-compatible gateway: /v1/models with Bearer auth
  let oaAuth = '';
  const oa = await startMockServer((req) => {
    oaAuth = String(req.headers['authorization'] ?? '');
    if (req.url === '/v1/models') {
      return {
        body: JSON.stringify({
          object: 'list',
          data: [
            { id: 'gpt-x', owned_by: 'acme', context_length: 128_000, modalities: { input: ['text', 'image'] }, supported_parameters: ['tools', 'temperature'] },
            { id: 'gpt-y', owned_by: 'acme', supported_parameters: ['temperature'], tool_call: true },
          ],
        }),
      };
    }
    return { status: 404, body: '' };
  });
  try {
    const cfg = mockConfig(makeTempDir(), 'http://127.0.0.1:1', {
      providers: { mock: { type: 'openai', baseUrl: `${oa.url}/v1`, apiKey: 'sk-oa' } },
    });
    const models = await fetchRemoteModels(cfg);
    assert.equal(oaAuth, 'Bearer sk-oa');
    assert.deepEqual(models.map((m) => m.id), ['gpt-x', 'gpt-y']);
    assert.equal(models[0].contextWindow, 128_000);
    assert.equal(models[0].supportsTools, true);
    assert.equal(models[0].supportsImages, true);
    assert.equal(models[1].supportsTools, true);
    assert.equal(models[1].supportsImages, undefined);
  } finally {
    await oa.close();
  }

  // Gemini: /v1beta/models with x-goog-api-key, "models/" prefix stripped
  let gemKey = '';
  const gm = await startMockServer((req) => {
    gemKey = String(req.headers['x-goog-api-key'] ?? '');
    if (req.url.startsWith('/v1beta/models')) {
      return {
        body: JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', inputTokenLimit: 1_048_576, outputTokenLimit: 65_536 },
            { name: 'models/gemini-1.5-flash-8b', inputTokenLimit: 1_000_000 },
          ],
        }),
      };
    }
    return { status: 404, body: '' };
  });
  try {
    const cfg = mockConfig(makeTempDir(), 'http://127.0.0.1:1', {
      providers: { mock: { type: 'gemini', baseUrl: gm.url, apiKey: 'gm-key' } },
    });
    const models = await fetchRemoteModels(cfg);
    assert.equal(gemKey, 'gm-key');
    assert.deepEqual(models.map((m) => m.id), ['gemini-2.5-pro', 'gemini-1.5-flash-8b']);
    assert.equal(models[0].displayName, 'Gemini 2.5 Pro');
    assert.equal(models[0].contextWindow, 1_048_576);
    assert.equal(models[0].maxOutputTokens, 65_536);
  } finally {
    await gm.close();
  }

  // Error paths: HTTP error, non-JSON body, unreachable gateway
  const bad = await startMockServer((req) => {
    if (req.url.startsWith('/err')) return { status: 401, body: JSON.stringify({ error: { message: 'bad key' } }) };
    if (req.url.startsWith('/html')) return { status: 200, body: '<html>gateway</html>' };
    return { status: 404, body: '' };
  });
  try {
    const cfgErr = mockConfig(makeTempDir(), `${bad.url}/err/v1`);
    await assert.rejects(() => fetchRemoteModels(cfgErr), /HTTP 401: bad key/);
    const cfgHtml = mockConfig(makeTempDir(), `${bad.url}/html/v1`);
    await assert.rejects(() => fetchRemoteModels(cfgHtml), /非 JSON/);
    const cfgDead = mockConfig(makeTempDir(), 'http://127.0.0.1:1/v1');
    await assert.rejects(() => fetchRemoteModels(cfgDead, { timeoutMs: 2000 }), /无法连接模型网关|超时/);
  } finally {
    await bad.close();
  }
});

test('models: modelsUrl variants, alias/config helpers and name lookup', () => {
  assert.equal(modelsUrl('anthropic', 'https://api.anthropic.com'), 'https://api.anthropic.com/v1/models');
  assert.equal(modelsUrl('anthropic', 'http://127.0.0.1:3425'), 'http://127.0.0.1:3425/v1/models');
  assert.equal(modelsUrl('anthropic', 'http://127.0.0.1:3425/v1'), 'http://127.0.0.1:3425/v1/models');
  assert.equal(modelsUrl('anthropic', 'http://127.0.0.1:3425/v1/messages'), 'http://127.0.0.1:3425/v1/models');
  assert.equal(modelsUrl('anthropic', 'http://127.0.0.1:3425/v1/models'), 'http://127.0.0.1:3425/v1/models');
  assert.equal(modelsUrl('openai', 'https://api.openai.com/v1'), 'https://api.openai.com/v1/models');
  assert.equal(modelsUrl('openai', 'http://127.0.0.1:3425/v1/'), 'http://127.0.0.1:3425/v1/models');
  assert.equal(modelsUrl('openai', 'http://127.0.0.1:3425'), 'http://127.0.0.1:3425/v1/models');
  assert.equal(modelsUrl('gemini', 'https://generativelanguage.googleapis.com'), 'https://generativelanguage.googleapis.com/v1beta/models');
  assert.equal(modelsUrl('gemini', 'http://127.0.0.1:3425/v1beta'), 'http://127.0.0.1:3425/v1beta/models');

  const cfg = mockConfig(makeTempDir(), 'http://127.0.0.1:1', { models: { fast: { provider: 'mock', model: 'fast-model' } } });
  assert.deepEqual(modelAliasForRemote(cfg, 'mock', { id: 'fast-model' }), { alias: 'fast', existing: true });
  assert.deepEqual(modelAliasForRemote(cfg, 'mock', { id: 'new-model' }), { alias: 'new-model', existing: false });
  cfg.models['new-model'] = { provider: 'mock', model: 'other' };
  assert.deepEqual(modelAliasForRemote(cfg, 'mock', { id: 'new-model' }), { alias: 'new-model#2', existing: false });
  assert.deepEqual(modelAliasForRemote(cfg, 'other-provider', { id: 'fast-model' }), { alias: 'fast-model', existing: false });

  const big = modelConfigForRemote(cfg, 'mock', { id: 'new-x', contextWindow: 1_000_000, maxOutputTokens: 100_000 });
  assert.deepEqual(big, { provider: 'mock', model: 'new-x', maxTokens: 2048, contextWindow: 1_000_000 });
  const small = modelConfigForRemote(cfg, 'mock', { id: 'small', maxOutputTokens: 512 });
  assert.equal(small.maxTokens, 512);
  assert.equal(small.contextWindow, 100_000);
  const plain = modelConfigForRemote(cfg, 'mock', { id: 'plain' });
  assert.equal(plain.maxTokens, 2048);
  assert.equal(plain.contextWindow, 100_000);

  const list = [
    { id: 'Claude-Sonnet', displayName: 'Claude Sonnet' },
    { id: 'x', displayName: 'Special' },
  ];
  assert.equal(findRemoteModel(list, 'Claude-Sonnet')?.id, 'Claude-Sonnet');
  assert.equal(findRemoteModel(list, 'claude-sonnet')?.id, 'Claude-Sonnet');
  assert.equal(findRemoteModel(list, 'special')?.id, 'x');
  assert.equal(findRemoteModel(list, 'nope'), undefined);
  assert.equal(findRemoteModel(list, '  '), undefined);

  const lookup = resolveProviderForAlias(cfg, 'fast');
  assert.equal(lookup.providerName, 'mock');
  assert.equal(resolveProviderForAlias(cfg, 'no-such-alias').providerName, 'mock');
  assert.equal(resolveProviderForAlias(cfg, undefined, 'mock').providerName, 'mock');
});
