import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { AgentLoop, SessionStore, STATIC_SYSTEM_PROMPT } from '../src/index.ts';
import type { AgentEvent, PermissionRequest, PermissionResponse, StopReason } from '../src/index.ts';
import { makeTempDir, mockConfig, startMockServer, anthropicResponse, anthropicSSE, type MockResponse, type RecordedRequest } from './helpers.ts';

function writeFileAt(root: string, rel: string, content: string): string {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

async function scriptedServer(queue: Array<MockResponse | ((req: RecordedRequest) => MockResponse | Promise<MockResponse>)>) {
  return startMockServer(async (req) => {
    const next = queue.shift();
    if (!next) throw new Error('Unexpected extra LLM request: ' + req.body.slice(0, 400));
    return typeof next === 'function' ? next(req) : next;
  });
}

const CANONICAL = [
  'read_file',
  'glob',
  'grep',
  'edit_file',
  'write_file',
  'run_shell',
  'spawn_subagent',
  'todo_write',
  'load_skill',
  'task_create',
  'task_status',
  'task_wait',
  'task_message',
  'task_cancel',
  'task_diff',
  'task_comment',
  'swarm_plan',
  'board_post',
  'board_read',
  'send_message',
];

test('loop: read_file → final answer, session persistence, cost & context stats', async () => {
  const ws = makeTempDir('neko-ws-');
  writeFileAt(ws, 'hello.txt', 'alpha\nbeta\n');
  const server = await scriptedServer([
    anthropicResponse({
      text: 'Let me read it.',
      thinking: 'I should read hello.txt',
      toolCalls: [{ id: 'toolu_r1', name: 'read_file', input: { path: 'hello.txt' } }],
      usage: { input: 50, output: 10, cacheRead: 1500, cacheWrite: 200 },
    }),
    anthropicResponse({ text: 'The file contains alpha and beta.', usage: { input: 60, output: 12, cacheRead: 1600, cacheWrite: 0 } }),
  ]);
  try {
    const cfgDir = makeTempDir('neko-cfg-');
    const cfg = mockConfig(cfgDir, server.url);
    const events: AgentEvent[] = [];
    const { loop, resumed } = await AgentLoop.fromConfig({ cwd: ws, config: cfg, emit: (e) => events.push(e) });
    assert.equal(resumed, false);
    assert.equal(loop.modelAlias, 'mock');
    assert.equal(loop.mode, 'normal');

    const stop = await loop.submit('What is in hello.txt?');
    assert.equal(stop, 'end_turn');
    assert.equal(loop.stopReason, 'end_turn');

    // history: env, user, assistant(tool_use), tool_result, assistant(final)
    assert.deepEqual(
      loop.history.map((m) => m.role),
      ['user', 'user', 'assistant', 'user', 'assistant'],
    );
    assert.equal(loop.history[0].meta?.kind, 'environment');
    const envText = (loop.history[0].content[0] as { text: string }).text;
    assert.match(envText, /<environment_context>/);
    assert.match(envText, /mode: NORMAL/);
    assert.match(envText, /computer_use: disabled/);
    assert.equal(loop.history[1].content[0].type, 'text');
    const tr = loop.history[3].content[0] as { type: string; toolUseId: string; content: string; isError?: boolean };
    assert.equal(tr.type, 'tool_result');
    assert.equal(tr.toolUseId, 'toolu_r1');
    assert.match(tr.content, /^ +1\talpha$/m);
    assert.match(tr.content, /^ +2\tbeta$/m);
    assert.equal(tr.isError, false);

    // events sequence
    const kinds = events.map((e) => e.type);
    for (const k of ['turn_start', 'llm_start', 'thinking_delta', 'text_delta', 'tool_start', 'tool_end', 'assistant_message', 'usage', 'turn_end']) {
      assert.ok(kinds.includes(k as never), `missing event ${k}`);
    }
    const ts = events.find((e) => e.type === 'tool_start') as Extract<AgentEvent, { type: 'tool_start' }>;
    assert.equal(ts.name, 'read_file');
    assert.equal(ts.level, 'L0');
    assert.equal(ts.summary, 'hello.txt');
    const te = events.find((e) => e.type === 'tool_end') as Extract<AgentEvent, { type: 'tool_end' }>;
    assert.equal(te.ok, true);
    assert.equal(te.name, 'read_file');
    assert.match(te.resultText, /1\talpha/);
    const thinking = events.filter((e) => e.type === 'thinking_delta').map((e) => (e as { text: string }).text).join('');
    assert.equal(thinking, 'I should read hello.txt');
    const assistantEvents = events.filter((e) => e.type === 'assistant_message').length;
    assert.equal(assistantEvents, 2);
    const turnEnd = events.find((e) => e.type === 'turn_end') as Extract<AgentEvent, { type: 'turn_end' }>;
    assert.equal(turnEnd.stopReason, 'end_turn');
    assert.equal(turnEnd.aborted, undefined);
    assert.equal(kinds.filter((k) => k === 'turn_start').length, 2, 'two LLM turns: tool call then final');

    // requests: canonical tool schemas + system layout
    assert.equal(server.requests.length, 2);
    const b1 = server.requests[0].json;
    assert.deepEqual(b1.tools.map((t: { name: string }) => t.name), CANONICAL);
    assert.equal(b1.system[0].text, STATIC_SYSTEM_PROMPT);
    // no rules/skills → L1 carries the static-prefix breakpoint itself
    assert.equal(b1.system.length, 1);
    assert.deepEqual(b1.system[0].cache_control, { type: 'ephemeral' });
    assert.deepEqual(b1.tools[b1.tools.length - 1].cache_control, { type: 'ephemeral' });
    assert.match(JSON.stringify(b1.messages[0]), /<environment_context>/);
    assert.ok(!server.requests[1].body.includes('Context usage is at'), 'no soft reminder in the green zone');
    const b2 = server.requests[1].json;
    const toolResultMsg = b2.messages[b2.messages.length - 1];
    assert.equal(toolResultMsg.role, 'user');
    assert.equal(toolResultMsg.content[0].type, 'tool_result');
    assert.match(toolResultMsg.content[0].content, /1\talpha/);

    // usage / stats / cost
    assert.equal(loop.stats.requests, 2);
    assert.equal(loop.stats.inputTokens, 110);
    assert.equal(loop.stats.outputTokens, 22);
    assert.equal(loop.stats.cacheReadTokens, 3100);
    assert.equal(loop.stats.cacheWriteTokens, 200);
    // cost: request1 in 50*3 + out 10*15 + read 1500*0.3 + write 200*3.75 = 150+150+450+750 = 1500 (per M)
    // request2: 60*3 + 12*15 + 1600*0.3 = 180+180+480 = 840 → total 2340 per M = 0.00234
    assert.ok(Math.abs(loop.stats.costUsd - 0.00234) < 1e-9, `cost ${loop.stats.costUsd}`);

    const info = loop.getContextInfo();
    assert.equal(info.limit, 400_000);
    // calibrated estimate: the mock usage is smaller than the local estimate, so the ratio drifts below 1
    assert.ok(info.tokens > 1500 && info.tokens < 4000, `tokens=${info.tokens}`);
    assert.equal(info.zone, 'green');
    const usageEv = events.find((e) => e.type === 'usage') as Extract<AgentEvent, { type: 'usage' }>;
    assert.equal(usageEv.context.limit, 400_000);

    const cost = loop.getCostSummary();
    assert.ok(cost.byModel['mock-model']);
    assert.equal(cost.byModel['mock-model'].requests, 2);
    assert.equal(cost.pricingKnown, true);
    assert.ok(Math.abs(cost.cacheHitRate - 3100 / 3410) < 1e-6);

    // JSONL persistence round trip
    const reloaded = SessionStore.open(cfgDir, loop.sessionId).load();
    assert.equal(reloaded.messages.length, loop.history.length);
    assert.deepEqual(reloaded.messages, loop.history);
    assert.equal(reloaded.stats.requests, 2);
    assert.equal(reloaded.meta?.cwd, ws);
    await loop.dispose();
  } finally {
    await server.close();
  }
});

test('loop: permission gate — allow_once, deny, edit feedback, allow_session auto-approves edits, plan mode blocks', async () => {
  const ws = makeTempDir('neko-ws-');
  const hello = writeFileAt(ws, 'hello.txt', 'alpha\nbeta\ngamma\ndelta\n');
  const server = await scriptedServer([
    // 1: allow_once
    anthropicResponse({ toolCalls: [{ id: 'e1', name: 'edit_file', input: { path: 'hello.txt', old_string: 'alpha', new_string: 'ALPHA' } }] }),
    // 2: deny
    anthropicResponse({ text: 'Trying again.', toolCalls: [{ id: 'e2', name: 'edit_file', input: { path: 'hello.txt', old_string: 'beta', new_string: 'BETA' } }] }),
    // 3: edit + feedback
    anthropicResponse({ toolCalls: [{ id: 'e3', name: 'edit_file', input: { path: 'hello.txt', old_string: 'beta', new_string: 'BETA' } }] }),
    // 4: final
    anthropicResponse({ text: 'Understood.' }),
    // 5: allow_session on an edit
    anthropicResponse({ toolCalls: [{ id: 'e4', name: 'edit_file', input: { path: 'hello.txt', old_string: 'beta', new_string: 'BETA' } }] }),
    // 6: follow-up edit must be auto-approved by the session switch
    anthropicResponse({ toolCalls: [{ id: 'e5', name: 'edit_file', input: { path: 'hello.txt', old_string: 'gamma', new_string: 'GAMMA' } }] }),
    // 7: final
    anthropicResponse({ text: 'Edits applied.' }),
    // 8: plan mode — three tool calls in one response
    anthropicResponse({
      toolCalls: [
        { id: 'p1', name: 'edit_file', input: { path: 'hello.txt', old_string: 'ALPHA', new_string: 'X' } },
        { id: 'p2', name: 'run_shell', input: { command: 'echo plan-ok-echo' } },
        { id: 'p3', name: 'run_shell', input: { command: 'node -e "console.log(1)"' } },
      ],
    }),
    // 9: final plan
    anthropicResponse({ text: 'Here is my plan.' }),
  ]);
  try {
    const cfg = mockConfig(makeTempDir(), server.url);
    const events: AgentEvent[] = [];
    const prompts: PermissionRequest[] = [];
    const decisions: PermissionResponse[] = [{ decision: 'allow_once' }, { decision: 'deny' }, { decision: 'edit', feedback: 'keep lowercase' }, { decision: 'allow_session' }];
    const { loop } = await AgentLoop.fromConfig({
      cwd: ws,
      config: cfg,
      emit: (e) => events.push(e),
      askPermission: async (req) => {
        prompts.push(req);
        return decisions.shift() ?? { decision: 'deny' };
      },
    });

    // submit 1 spans requests 1..4
    const stop1 = await loop.submit('Update hello.txt to uppercase.');
    assert.equal(stop1, 'end_turn');
    assert.equal(prompts.length, 3);
    // prompt 1: diff preview + L1 + summary
    assert.equal(prompts[0].toolName, 'edit_file');
    assert.equal(prompts[0].level, 'L1');
    assert.equal(prompts[0].summary, 'edit hello.txt (+1 / -1)');
    assert.match(prompts[0].diff ?? '', /-alpha/);
    assert.match(prompts[0].diff ?? '', /\+ALPHA/);
    const ts1 = events.find((e) => e.type === 'tool_start' && e.id === 'e1') as Extract<AgentEvent, { type: 'tool_start' }>;
    assert.match(ts1.diff ?? '', /\+ALPHA/);
    const te1 = events.find((e) => e.type === 'tool_end' && e.id === 'e1') as Extract<AgentEvent, { type: 'tool_end' }>;
    assert.equal(te1.ok, true);
    assert.match(te1.diff ?? '', /\+ALPHA/);
    assert.equal(fs.readFileSync(hello, 'utf8'), 'ALPHA\nbeta\ngamma\ndelta\n');

    // deny: error result sent back to the model, file untouched
    const te2 = events.find((e) => e.type === 'tool_end' && e.id === 'e2') as Extract<AgentEvent, { type: 'tool_end' }>;
    assert.equal(te2.ok, false);
    assert.match(te2.resultText, /User denied this action/);
    const b3 = server.requests[2].json; // request 3 follows the denied call
    const deniedResult = b3.messages[b3.messages.length - 1].content.find((c: { type: string }) => c.type === 'tool_result');
    assert.equal(deniedResult.is_error, true);
    assert.match(deniedResult.content, /User denied this action/);

    // edit feedback: rejection carries the feedback, and it is forwarded to the model
    const te3 = events.find((e) => e.type === 'tool_end' && e.id === 'e3') as Extract<AgentEvent, { type: 'tool_end' }>;
    assert.equal(te3.ok, false);
    assert.match(te3.resultText, /User feedback: keep lowercase/);
    const b4 = server.requests[3].json;
    const feedbackResult = b4.messages[b4.messages.length - 1].content.find((c: { type: string }) => c.type === 'tool_result');
    assert.equal(feedbackResult.is_error, true);
    assert.match(feedbackResult.content, /User rejected this call and gave feedback/);
    assert.match(feedbackResult.content, /User feedback: keep lowercase/);
    assert.equal(fs.readFileSync(hello, 'utf8'), 'ALPHA\nbeta\ngamma\ndelta\n');

    // submit 2 spans requests 5..7: allow_session → autoApproveEdits for the rest of the session
    const stop2 = await loop.submit('Now uppercase the rest.');
    assert.equal(stop2, 'end_turn');
    assert.equal(prompts.length, 4, 'second edit must not prompt after allow_session');
    assert.equal(loop.gate.autoApproveEdits, true);
    assert.equal(fs.readFileSync(hello, 'utf8'), 'ALPHA\nBETA\nGAMMA\ndelta\n');
    const te5 = events.find((e) => e.type === 'tool_end' && e.id === 'e5') as Extract<AgentEvent, { type: 'tool_end' }>;
    assert.equal(te5.ok, true);

    // plan mode
    loop.setMode('plan');
    assert.equal(loop.mode, 'plan');
    assert.ok(events.some((e) => e.type === 'mode_change' && e.mode === 'plan'));
    const stop3 = await loop.submit('Make a plan.');
    assert.equal(stop3, 'end_turn');
    assert.equal(prompts.length, 4, 'plan mode blocks before asking');
    const te = (id: string) => events.find((e) => e.type === 'tool_end' && e.id === id) as Extract<AgentEvent, { type: 'tool_end' }>;
    assert.equal(te('p1').ok, false);
    assert.match(te('p1').resultText, /Plan mode is read-only/);
    assert.equal(te('p2').ok, true, 'whitelisted read-only shell still runs in plan mode');
    assert.match(te('p2').resultText, /^exit_code: 0/);
    assert.match(te('p2').resultText, /plan-ok-echo/);
    assert.equal(te('p3').ok, false);
    assert.match(te('p3').resultText, /Plan mode is read-only/);
    assert.equal(fs.readFileSync(hello, 'utf8'), 'ALPHA\nBETA\nGAMMA\ndelta\n');
    // environment snapshot refreshed with PLAN mode after setMode (appended at the tail, merged into the next user turn)
    const lastReqBody = server.requests[server.requests.length - 1].body;
    assert.match(lastReqBody, /mode: PLAN/);
    assert.ok(lastReqBody.includes('Make a plan.'));
    await loop.dispose();
  } finally {
    await server.close();
  }
});

test('loop: L7 soft-limit reminder is injected into the request but never persisted', async () => {
  const ws = makeTempDir('neko-ws-');
  const server = await scriptedServer([anthropicResponse({ text: 'First answer.' }), anthropicResponse({ text: 'Second answer.' })]);
  try {
    const cfgDir = makeTempDir('neko-cfg-');
    // base system+tools ≈ 1.95k tokens → soft zone from the very first turn
    const cfg = mockConfig(cfgDir, server.url, { context: { softLimit: 500, hardLimit: 100_000, hotTailTokens: 36_000, keepRecentScreenshots: 3 } });
    const events: AgentEvent[] = [];
    const { loop } = await AgentLoop.fromConfig({ cwd: ws, config: cfg, emit: (e) => events.push(e) });
    await loop.submit('hello');
    assert.equal(server.requests.length, 1);
    const b = server.requests[0].json;
    const lastMsg = b.messages[b.messages.length - 1];
    assert.equal(lastMsg.role, 'user');
    const texts = lastMsg.content.map((c: { type: string; text?: string }) => c.text ?? '');
    assert.ok(
      texts.some((t: string) => /Context usage is at [\d.]+k \/ 100k tokens/.test(t)),
      'soft warning must be appended as an ephemeral trailing user block',
    );
    // cache breakpoint goes on the last non-reminder block, not on the reminder
    const reminderBlock = lastMsg.content.find((c: { type: string; text?: string }) => c.type === 'text' && /Context usage is at/.test(c.text ?? ''));
    assert.equal(reminderBlock.cache_control, undefined);
    // reminder is not in history and not in the JSONL
    assert.ok(!loop.history.some((m) => m.meta?.kind === 'reminder'));
    assert.ok(!JSON.stringify(loop.history).includes('Context usage is at'));
    const raw = fs.readFileSync(SessionStore.open(cfgDir, loop.sessionId).filePath, 'utf8');
    assert.ok(!raw.includes('Context usage is at'), 'ephemeral reminder must never be written to the session log');
    assert.equal(loop.getContextInfo().zone, 'soft');

    await loop.submit('again');
    const b2 = server.requests[1].json;
    assert.ok(JSON.stringify(b2.messages).includes('Context usage is at'), 'reminder re-injected on the next request');
    await loop.dispose();
  } finally {
    await server.close();
  }
});

test('loop: auto-compaction at the hard limit — summarize call, rebuilt history, JSONL replay equality', async () => {
  const ws = makeTempDir('neko-ws-');
  const user1 = '任务开始 ' + '测'.repeat(1000);
  const bigAssistant = '字'.repeat(1200);
  const reqLog: RecordedRequest[] = [];
  let chatCount = 0;
  const server = await startMockServer((req) => {
    reqLog.push(req);
    const sysText = String(req.json?.system?.[0]?.text ?? '');
    if (sysText.includes('compacting a long')) {
      return anthropicResponse({ text: '<goal_and_constraints>\nGoal: compaction test\n</goal_and_constraints>\n<next_steps>\nContinue.\n</next_steps>', usage: { input: 300, output: 30 } });
    }
    const idx = chatCount++;
    // real usage close to the local estimate keeps the calibration ratio ≈ 1
    if (idx === 0) return anthropicResponse({ text: bigAssistant, usage: { input: 2500, output: 1200, cacheRead: 0, cacheWrite: 600 } });
    if (idx === 1) return anthropicResponse({ text: 'Compacted and continued.', usage: { input: 100, output: 10, cacheRead: 2000, cacheWrite: 0 } });
    throw new Error('unexpected chat request #' + idx);
  });
  try {
    const cfgDir = makeTempDir('neko-cfg-');
    // base ≈ 1.95k; after turn 1 history ≈ 2.27k → ~4.2k total > hardLimit 4000
    const cfg = mockConfig(cfgDir, server.url, { context: { softLimit: 3600, hardLimit: 4000, hotTailTokens: 300, keepRecentScreenshots: 3 } });
    const events: AgentEvent[] = [];
    const { loop } = await AgentLoop.fromConfig({ cwd: ws, config: cfg, emit: (e) => events.push(e) });
    // Keep the base request small so the tight token budget below isolates compaction behavior.
    loop.tasksEnabled = false;

    const stop1 = await loop.submit(user1);
    assert.equal(stop1, 'end_turn');
    assert.ok(!events.some((e) => e.type === 'compaction_start'), 'no compaction during turn 1');
    assert.equal(loop.getContextInfo().zone, 'hard', 'turn 1 usage lands in the hard zone → next submit must auto-compact');
    assert.ok(!reqLog[0].body.includes('Context usage is at'), 'turn 1 starts below the soft limit');

    const stop2 = await loop.submit('next');
    assert.equal(stop2, 'end_turn');

    // requests: chat#1, compaction summarize, chat#2
    assert.equal(reqLog.length, 3, 'one chat, one summarize call, one post-compaction chat');
    const summarizeReq = reqLog[1].json;
    assert.equal(summarizeReq.tools, undefined);
    assert.match(summarizeReq.system[0].text, /compacting a long/);
    assert.equal(summarizeReq.temperature, 0);
    assert.equal(summarizeReq.max_tokens, 4096);
    const transcript = summarizeReq.messages[0].content[0].text as string;
    assert.ok(transcript.includes('任务开始'), 'cold prefix user text is in the transcript');
    assert.ok(!transcript.includes('字字字'), 'assistant1 (1204 tokens) is kept raw in the hot tail, not summarized');
    assert.ok(!transcript.includes('Compacted and continued'), 'final answer not yet sent');

    // events
    assert.ok(events.some((e) => e.type === 'compaction_start' && e.reason === 'auto'));
    const ce = events.find((e) => e.type === 'compaction_end') as Extract<AgentEvent, { type: 'compaction_end' }>;
    assert.ok(ce);
    assert.equal(ce.reason, 'auto');
    assert.equal(ce.usedFallback, false);
    assert.ok(ce.tokensBefore > 4000);
    assert.ok(ce.tokensAfter < 3600);
    assert.match(ce.summary, /Goal: compaction test/);

    // rebuilt history: [summary, assistant1, user2, re-injected env, final assistant]
    const kinds = loop.history.map((m) => `${m.role}:${m.meta?.kind ?? 'plain'}`);
    assert.equal(kinds[0], 'user:compaction');
    assert.equal(kinds[1], 'assistant:plain');
    assert.equal(kinds[2], 'user:user');
    assert.equal(kinds[3], 'user:environment');
    assert.equal(kinds[4], 'assistant:plain');
    const summaryText = (loop.history[0].content[0] as { text: string }).text;
    assert.match(summaryText, /<handoff_summary>\n<goal_and_constraints>\nGoal: compaction test/);
    assert.ok(!JSON.stringify(loop.history.slice(0, 3)).includes('任务开始'), 'cold text is gone from the live history');

    // post-compaction request
    const chat2 = reqLog[2].body;
    assert.ok(chat2.includes('<handoff_summary>'));
    assert.ok(!chat2.includes('任务开始'), 'cold prefix is not resent after compaction');
    assert.ok(chat2.includes('next'));
    const chat2json = reqLog[2].json;
    assert.equal(chat2json.messages[0].role, 'user');
    assert.equal(chat2json.messages[1].role, 'assistant');
    assert.equal(chat2json.messages[2].role, 'user');
    assert.ok(JSON.stringify(chat2json.messages[2]).includes('Compacted and continued.') === false);
    assert.ok(!JSON.stringify(chat2json).includes('Context usage is at'), 'post-compaction estimate is green again');

    // JSONL replay reproduces the live history exactly
    const store = SessionStore.open(cfgDir, loop.sessionId);
    const loaded = store.load();
    assert.equal(loaded.compactions.length, 1);
    assert.equal(loaded.compactions[0].reason, 'auto');
    assert.deepEqual(loaded.messages, loop.history, 'replayed session must equal in-memory history');
    // stats include compaction usage (requests: chat1 + summarize + chat2)
    assert.equal(loop.stats.requests, 3);
    assert.equal(loop.stats.cacheWriteTokens, 600);
    assert.equal(loop.stats.cacheReadTokens, 2000);
    const cost = loop.getCostSummary();
    assert.ok(cost.byModel['mock-model:compaction'], 'compaction usage attributed to <model>:compaction');
    assert.equal(cost.byModel['mock-model:compaction'].requests, 1);
    await loop.dispose();
  } finally {
    await server.close();
  }
});

test('loop: overflow guard shrinks an oversized tool result before it hits the hard limit', async () => {
  const ws = makeTempDir('neko-ws-');
  // 600 lines × 80 chars = 48KB → read_file caps at 40KB (~10k tokens estimated)
  writeFileAt(ws, 'big.txt', Array.from({ length: 600 }, (_, i) => `${String(i + 1).padStart(4, '0')}-${'x'.repeat(75)}`).join('\n'));
  const server = await scriptedServer([
    anthropicResponse({ toolCalls: [{ id: 'r1', name: 'read_file', input: { path: 'big.txt' } }], usage: { input: 2230, output: 20, cacheRead: 0, cacheWrite: 0 } }),
    anthropicResponse({ text: 'I see only a truncated excerpt.' }),
  ]);
  try {
    const cfgDir = makeTempDir('neko-cfg-');
    const cfg = mockConfig(cfgDir, server.url, { context: { softLimit: 2400, hardLimit: 2650, hotTailTokens: 200, keepRecentScreenshots: 3 } });
    const events: AgentEvent[] = [];
    const { loop } = await AgentLoop.fromConfig({ cwd: ws, config: cfg, emit: (e) => events.push(e) });
    loop.tasksEnabled = false;
    const stop = await loop.submit('read big.txt');
    assert.equal(stop, 'end_turn');

    const te = events.find((e) => e.type === 'tool_end' && e.name === 'read_file') as Extract<AgentEvent, { type: 'tool_end' }>;
    assert.ok(te);
    assert.equal(te.ok, true);
    assert.match(te.resultText, /Output truncated by the overflow guard/);
    assert.equal(te.meta?.overflowGuarded, true);
    assert.ok(te.resultText.length < 2500, `guarded result should be small (${te.resultText.length} chars)`);
    const req2 = server.requests[1].json;
    const trBlock = req2.messages[req2.messages.length - 1].content.find((c: { type: string }) => c.type === 'tool_result');
    assert.match(trBlock.content, /Output truncated by the overflow guard/);
    assert.ok(trBlock.content.length < 2500);
    // no auto-compaction happened — the guard kept the request under the hard limit
    assert.ok(!events.some((e) => e.type === 'compaction_start'));
    // the shrunk request landed in the soft zone → L7 reminder on the follow-up request
    assert.ok(server.requests[1].body.includes('Context usage is at'));
    // persisted tool result is the guarded one
    const loaded = SessionStore.open(cfgDir, loop.sessionId).load();
    assert.deepEqual(loaded.messages, loop.history);
    await loop.dispose();
  } finally {
    await server.close();
  }
});

test('loop: Esc abort mid-stream persists partial text; queued correction continues cleanly', async () => {
  const ws = makeTempDir('neko-ws-');
  let count = 0;
  const bodies: Record<string, unknown>[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      count++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (count === 1) {
        const send = (event: string, data: object) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        send('message_start', { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: 'mock', content: [], usage: { input_tokens: 10, output_tokens: 0 } } });
        send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Partial ' } });
        const timer = setTimeout(() => {
          try {
            send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'never-arrives' } });
            res.end();
          } catch {
            // socket already closed
          }
        }, 5000);
        res.on('close', () => clearTimeout(timer));
      } else {
        res.end(anthropicSSE({ text: 'Full answer after correction.', usage: { input: 20, output: 8, cacheRead: 500, cacheWrite: 0 } }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const cfgDir = makeTempDir('neko-cfg-');
    const cfg = mockConfig(cfgDir, url);
    const events: AgentEvent[] = [];
    let loop!: AgentLoop;
    let abortedOnce = false;
    loop = (
      await AgentLoop.fromConfig({
        cwd: ws,
        config: cfg,
        emit: (e) => {
          events.push(e);
          if (e.type === 'text_delta' && e.text.includes('Partial') && !abortedOnce) {
            abortedOnce = true;
            setTimeout(() => loop.abort(), 30);
          }
        },
      })
    ).loop;

    const stop1 = await loop.submit('Start a long answer');
    assert.equal(stop1, 'aborted');
    assert.equal(loop.stopReason, 'aborted');
    const tev = events.find((e) => e.type === 'turn_end') as Extract<AgentEvent, { type: 'turn_end' }>;
    assert.equal(tev.stopReason, 'aborted');
    assert.equal(tev.aborted, true);
    const last = loop.history[loop.history.length - 1];
    assert.equal(last.role, 'assistant');
    assert.equal(last.meta?.partial, true);
    assert.equal((last.content[0] as { text: string }).text, 'Partial ');

    // queued correction continues on the same loop
    const stop2 = await loop.submit('Actually, answer fully.');
    assert.equal(stop2, 'end_turn');
    assert.equal(loop.stopReason, 'end_turn');
    assert.equal(count, 2);
    const b2 = bodies[1] as { messages: Array<{ role: string; content: unknown }> };
    const json2 = JSON.stringify(b2.messages);
    assert.ok(json2.includes('Partial '), 'partial assistant text is part of the continued history');
    assert.ok(json2.includes('Actually, answer fully.'));
    assert.ok(!events.some((e) => e.type === 'error'), 'an abort is not reported as an error');
    const finalMsg = loop.history[loop.history.length - 1];
    assert.equal((finalMsg.content[0] as { text: string }).text, 'Full answer after correction.');

    // JSONL replay matches
    const loaded = SessionStore.open(cfgDir, loop.sessionId).load();
    assert.deepEqual(loaded.messages, loop.history);
    await loop.dispose();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('loop: abort cancels a running shell tool and skips remaining tool calls', async () => {
  const ws = makeTempDir('neko-ws-');
  const server = await scriptedServer([
    anthropicResponse({
      toolCalls: [
        { id: 's1', name: 'run_shell', input: { command: 'Start-Sleep -Seconds 30' } },
        { id: 's2', name: 'run_shell', input: { command: 'Write-Output should-not-run' } },
      ],
    }),
  ]);
  try {
    const cfg = mockConfig(makeTempDir(), server.url);
    const events: AgentEvent[] = [];
    let loop!: AgentLoop;
    let aborted = false;
    loop = (
      await AgentLoop.fromConfig({
        cwd: ws,
        config: cfg,
        autoApproveAll: true,
        emit: (e) => {
          events.push(e);
          if (e.type === 'tool_start' && e.id === 's1' && !aborted) {
            aborted = true;
            setTimeout(() => loop.abort(), 900);
          }
        },
      })
    ).loop;
    const started = Date.now();
    const stop = await loop.submit('sleep');
    const elapsed = Date.now() - started;
    assert.equal(stop, 'aborted');
    assert.ok(elapsed < 15_000, `abort should kill the shell quickly (took ${elapsed}ms)`);
    const ends = events.filter((e) => e.type === 'tool_end') as Array<Extract<AgentEvent, { type: 'tool_end' }>>;
    assert.equal(ends.length, 2);
    assert.equal(ends.find((e) => e.id === 's1')!.ok, false);
    assert.match(ends.find((e) => e.id === 's1')!.resultText, /aborted/i);
    assert.match(ends.find((e) => e.id === 's2')!.resultText, /Aborted by user before execution/);
    const tev = events.find((e) => e.type === 'turn_end') as Extract<AgentEvent, { type: 'turn_end' }>;
    assert.equal(tev.stopReason, 'aborted');
    await loop.dispose();
  } finally {
    await server.close();
  }
});

test('loop: resume reloads history and continues the same session', async () => {
  const ws = makeTempDir('neko-ws-');
  writeFileAt(ws, 'hello.txt', 'alpha\n');
  const server = await scriptedServer([
    anthropicResponse({ toolCalls: [{ id: 't1', name: 'read_file', input: { path: 'hello.txt' } }], usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 } }),
    anthropicResponse({ text: 'First session done.', usage: { input: 110, output: 15, cacheRead: 1000, cacheWrite: 0 } }),
    anthropicResponse({ text: 'Resumed answer.', usage: { input: 120, output: 12, cacheRead: 1500, cacheWrite: 0 } }),
  ]);
  try {
    const cfgDir = makeTempDir('neko-cfg-');
    const cfg = mockConfig(cfgDir, server.url);
    const { loop: loop1 } = await AgentLoop.fromConfig({ cwd: ws, config: cfg });
    const stop1 = await loop1.submit('read hello.txt then finish');
    assert.equal(stop1, 'end_turn');
    const sessionId = loop1.sessionId;
    const history1 = loop1.history.slice();
    const stats1 = { ...loop1.stats };
    assert.equal(history1.length, 5);
    await loop1.dispose();

    const events2: AgentEvent[] = [];
    const { loop: loop2, resumed } = await AgentLoop.fromConfig({ cwd: ws, config: cfg, resume: true, emit: (e) => events2.push(e) });
    assert.equal(resumed, true);
    assert.equal(loop2.sessionId, sessionId);
    assert.deepEqual(loop2.history, history1);
    assert.equal(loop2.stats.requests, stats1.requests);
    assert.equal(loop2.stats.cacheReadTokens, stats1.cacheReadTokens);
    assert.equal(loop2.modelAlias, 'mock');

    const stop2 = await loop2.submit('follow up');
    assert.equal(stop2, 'end_turn');
    assert.equal(server.requests.length, 3);
    const b3 = server.requests[2].json;
    assert.match(JSON.stringify(b3.messages), /First session done\./);
    assert.match(JSON.stringify(b3.messages), /follow up/);
    assert.match(JSON.stringify(b3.messages), /1\\talpha/);
    // resumed session keeps accumulating stats in the same session
    assert.equal(loop2.stats.requests, 3);
    assert.equal(loop2.history.length, history1.length + 2, 'user follow-up + assistant answer');
    const loaded = SessionStore.open(cfgDir, sessionId).load();
    assert.deepEqual(loaded.messages, loop2.history);
    // listing sees a single session
    assert.equal(SessionStore.list(cfgDir).length, 1);
    await loop2.dispose();
  } finally {
    await server.close();
  }
});

test('loop: non-interactive mode denies non-auto tools; autoApproveAll (--yolo) allows them', async () => {
  const ws = makeTempDir('neko-ws-');
  const file = writeFileAt(ws, 'a.txt', 'one\n');
  const server = await scriptedServer([
    anthropicResponse({ toolCalls: [{ id: 'w1', name: 'edit_file', input: { path: 'a.txt', old_string: 'one', new_string: 'two' } }] }),
    anthropicResponse({ text: 'blocked, ok.' }),
    anthropicResponse({ toolCalls: [{ id: 'w2', name: 'edit_file', input: { path: 'a.txt', old_string: 'one', new_string: 'two' } }] }),
    anthropicResponse({ text: 'applied.' }),
  ]);
  try {
    const cfg = mockConfig(makeTempDir(), server.url);
    // non-interactive: no askPermission wired → denied
    const events: AgentEvent[] = [];
    const { loop: loop1 } = await AgentLoop.fromConfig({ cwd: ws, config: cfg, nonInteractive: true, emit: (e) => events.push(e) });
    assert.equal(await loop1.submit('edit a.txt'), 'end_turn');
    const te1 = events.find((e) => e.type === 'tool_end') as Extract<AgentEvent, { type: 'tool_end' }>;
    assert.equal(te1.ok, false);
    assert.match(te1.resultText, /Permission denied: running non-interactively/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'one\n');
    await loop1.dispose();

    // autoApproveAll: approved without asking
    const events2: AgentEvent[] = [];
    const { loop: loop2 } = await AgentLoop.fromConfig({ cwd: ws, config: cfg, autoApproveAll: true, emit: (e) => events2.push(e) });
    assert.equal(await loop2.submit('edit a.txt'), 'end_turn');
    const te2 = events2.find((e) => e.type === 'tool_end') as Extract<AgentEvent, { type: 'tool_end' }>;
    assert.equal(te2.ok, true);
    assert.equal(fs.readFileSync(file, 'utf8'), 'two\n');
    await loop2.dispose();
  } finally {
    await server.close();
  }
});

test('loop: spawn_subagent runs a nested loop with restricted tools and returns its report', async () => {
  const ws = makeTempDir('neko-ws-');
  writeFileAt(ws, 'notes.txt', 'sub-agent-needs-this\n');
  const seenTools: string[][] = [];
  let calls = 0;
  const server = await startMockServer((req) => {
    calls++;
    seenTools.push((req.json.tools ?? []).map((t: { name: string }) => t.name));
    if (calls === 1) return anthropicResponse({ toolCalls: [{ id: 'sub1', name: 'spawn_subagent', input: { role: 'explorer', prompt: 'Find the secret in notes.txt' } }] });
    if (calls === 2) return anthropicResponse({ toolCalls: [{ id: 'cr1', name: 'read_file', input: { path: 'notes.txt' } }] });
    if (calls === 3) return anthropicResponse({ text: 'The secret is: sub-agent-needs-this', usage: { input: 30, output: 9, cacheRead: 0, cacheWrite: 0 } });
    return anthropicResponse({ text: 'Done after sub-agent report.' });
  });
  try {
    const cfg = mockConfig(makeTempDir(), server.url);
    const events: AgentEvent[] = [];
    const { loop } = await AgentLoop.fromConfig({ cwd: ws, config: cfg, emit: (e) => events.push(e) });
    const stop = await loop.submit('Use a sub-agent to find the secret.');
    assert.equal(stop, 'end_turn');
    // child request only has read-only tools (no spawn_subagent, no mutations)
    assert.deepEqual(seenTools[1], ['read_file', 'glob', 'grep', 'todo_write', 'load_skill']);
    // parent was told the child's report
    const b4 = server.requests[3].json;
    assert.match(JSON.stringify(b4.messages), /The secret is: sub-agent-needs-this/);
    const te = events.find((e) => e.type === 'tool_end' && e.name === 'spawn_subagent') as Extract<AgentEvent, { type: 'tool_end' }>;
    assert.equal(te.ok, true);
    assert.match(te.resultText, /sub-agent-needs-this/);
    assert.ok(events.some((e) => e.type === 'notice' && /Sub-agent "explorer" started/.test(e.text)));
    await loop.dispose();
  } finally {
    await server.close();
  }
});

test('loop: aborting the parent cancels a running sub-agent promptly', { timeout: 20000 }, async () => {
  const ws = makeTempDir('neko-ws-');
  const sseEv = (event: string, data: object): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  let childStartedResolve!: () => void;
  const childStarted = new Promise<void>((r) => (childStartedResolve = r));
  let childClosedResolve!: () => void;
  const childClosed = new Promise<void>((r) => (childClosedResolve = r));
  const timers: NodeJS.Timeout[] = [];
  let requests = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      requests++;
      if (requests === 1) {
        const out = anthropicResponse({ toolCalls: [{ id: 'sub1', name: 'spawn_subagent', input: { role: 'worker', prompt: 'investigate slowly' } }] });
        res.writeHead(out.status ?? 200, { 'content-type': 'application/json', ...(out.headers ?? {}) });
        res.end(out.body ?? '');
        return;
      }
      if (requests === 2) {
        // Child request: stream a partial answer and stay open until the client aborts.
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          sseEv('message_start', { type: 'message_start', message: { id: 'msg_child', type: 'message', role: 'assistant', model: 'mock', content: [], usage: { input_tokens: 20, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }) +
            sseEv('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) +
            sseEv('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'child partial' } }),
        );
        childStartedResolve();
        const t = setInterval(() => {
          try {
            res.write(': keep-alive\n\n');
          } catch {
            // ignore
          }
        }, 100);
        timers.push(t);
        res.on('close', () => {
          clearInterval(t);
          childClosedResolve();
        });
        return;
      }
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('unexpected request');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const cfg = mockConfig(makeTempDir(), url);
    const events: AgentEvent[] = [];
    const { loop } = await AgentLoop.fromConfig({ cwd: ws, config: cfg, emit: (e) => events.push(e) });
    const submitP = loop.submit('delegate to a sub-agent');
    await childStarted;
    const abortedAt = Date.now();
    loop.abort();
    const stop = await Promise.race([submitP, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 6000))]);
    const elapsed = Date.now() - abortedAt;
    assert.notEqual(stop, 'timeout', 'parent submit must finish after abort');
    assert.equal(stop, 'aborted');
    assert.ok(elapsed < 4000, `sub-agent should abort promptly (took ${elapsed}ms)`);
    // the child's in-flight HTTP stream is closed by the propagated abort signal
    const closed = await Promise.race([childClosed.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 4000))]);
    assert.equal(closed, true, 'child stream should be aborted');
    assert.equal(loop.busy, false);
    const te = events.find((e) => e.type === 'tool_end' && e.name === 'spawn_subagent') as Extract<AgentEvent, { type: 'tool_end' }> | undefined;
    assert.ok(te);
    assert.equal(te.ok, false);
    assert.match(te.resultText, /abort/i);
    await loop.dispose();
  } finally {
    for (const t of timers) clearInterval(t);
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
