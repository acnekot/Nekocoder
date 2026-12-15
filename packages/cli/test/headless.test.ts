import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { anthropicResponse, makeTempDir, startMockServer } from '../../core/test/helpers.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const cliEntry = path.join(repoRoot, 'packages', 'cli', 'src', 'index.ts');

function writeConfig(home: string, baseUrl: string): void {
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify(
      {
        defaultModel: 'mock',
        models: { mock: { provider: 'mock', model: 'mock-model', maxTokens: 1024, pricing: { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75 } } },
        providers: { mock: { type: 'anthropic', baseUrl, apiKey: 'test-key' } },
        permissions: { mode: 'normal', autoApproveEdits: false, shellWhitelist: [] },
        context: { softLimit: 320000, hardLimit: 400000, hotTailTokens: 36000, keepRecentScreenshots: 3 },
      },
      null,
      2,
    ),
    'utf8',
  );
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

function runCli(args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; input?: string }): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, ...args], { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    if (opts.input !== undefined) child.stdin.write(opts.input);
    child.stdin.end();
  });
}

function setup(baseUrl: string): { home: string; work: string; env: NodeJS.ProcessEnv } {
  const home = makeTempDir('neko-home-');
  const work = makeTempDir('neko-work-');
  writeConfig(home, baseUrl);
  return { home, work, env: makeEnv(home) };
}

function sessionFiles(home: string): string[] {
  const dir = path.join(home, 'sessions');
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return [];
  }
}

test('CLI: --help, --version and unknown option', { timeout: 30000 }, async () => {
  const home = makeTempDir('neko-home-');
  const env = makeEnv(home);
  const help = await runCli(['--help'], { cwd: repoRoot, env });
  assert.equal(help.code, 0);
  assert.ok(help.stdout.includes('Usage:'));
  assert.ok(help.stdout.includes('--resume'));
  assert.ok(help.stdout.includes('-p, --print'));

  const ver = await runCli(['--version'], { cwd: repoRoot, env });
  assert.equal(ver.code, 0);
  assert.equal(ver.stdout.trim(), '0.1.0');

  const bad = await runCli(['--definitely-not-a-flag'], { cwd: repoRoot, env });
  assert.equal(bad.code, 2);
  assert.ok(bad.stderr.includes('Unknown option'));

  const missing = await runCli(['--cwd', path.join(home, 'does-not-exist-dir'), '-p', 'hi'], { cwd: repoRoot, env });
  assert.equal(missing.code, 1);
  assert.ok(missing.stderr.includes('工作区目录不存在'));
});

test('CLI: -p streams text, writes a JSONL session, and --resume continues it', { timeout: 45000 }, async () => {
  let n = 0;
  const server = await startMockServer(() => {
    n++;
    if (n === 1) return anthropicResponse({ text: 'Hello **from** nekocoder!', usage: { input: 100, output: 20, cacheRead: 50, cacheWrite: 10 } });
    return anthropicResponse({ text: 'Resumed and continued.' });
  });
  try {
    const { home, work, env } = setup(server.url);
    const r1 = await runCli(['-p', 'say hello'], { cwd: work, env });
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r1.stdout, 'Hello **from** nekocoder!\n');
    assert.ok(!r1.stderr.includes('✗'));

    // request shape: alias resolved by gateway, system blocks with cache breakpoint, env + user messages
    assert.equal(server.requests.length, 1);
    const req = server.requests[0];
    assert.ok(req.url.endsWith('/v1/messages'));
    assert.equal(req.json.model, 'mock-model');
    assert.ok(Array.isArray(req.json.system) && req.json.system.length >= 1);
    const lastSystem = req.json.system[req.json.system.length - 1];
    assert.deepEqual(lastSystem.cache_control, { type: 'ephemeral' });
    const firstMsgs = req.json.messages;
    assert.ok(firstMsgs.length >= 1);
    assert.equal(firstMsgs[0].role, 'user');
    assert.ok(JSON.stringify(firstMsgs).includes('say hello'));

    const files = sessionFiles(home);
    assert.equal(files.length, 1);
    const lines = fs
      .readFileSync(path.join(home, 'sessions', files[0]), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(lines[0].type, 'session_meta');
    assert.ok(lines.some((e) => e.type === 'message' && e.message.role === 'user' && JSON.stringify(e.message).includes('say hello')));
    assert.ok(lines.some((e) => e.type === 'message' && e.message.role === 'assistant' && JSON.stringify(e.message).includes('Hello **from** nekocoder!')));
    assert.ok(lines.some((e) => e.type === 'usage' && e.usage.inputTokens === 100 && e.usage.outputTokens === 20));
    assert.equal(lines.filter((e) => e.type === 'session_meta').length, 1);

    // --resume without id picks the latest session
    const r2 = await runCli(['-p', 'follow up please', '--resume'], { cwd: work, env });
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(r2.stdout, 'Resumed and continued.\n');
    assert.equal(server.requests.length, 2);
    const resumedBody = JSON.stringify(server.requests[1].json.messages);
    assert.ok(resumedBody.includes('say hello'), 'prior history is replayed');
    assert.ok(resumedBody.includes('Hello **from** nekocoder!'));
    assert.ok(resumedBody.includes('follow up please'));
    // same session file (still one), now with two usage entries
    assert.equal(sessionFiles(home).length, 1);
    const lines2 = fs
      .readFileSync(path.join(home, 'sessions', sessionFiles(home)[0]), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(lines2.filter((e) => e.type === 'usage').length, 2);
  } finally {
    await server.close();
  }
});

test('CLI: -p tool loop prints tool cards and feeds results back to the model', { timeout: 45000 }, async () => {
  let n = 0;
  const server = await startMockServer(() => {
    n++;
    if (n === 1) return anthropicResponse({ toolCalls: [{ id: 'toolu_1', name: 'read_file', input: { path: 'hello.txt' } }] });
    return anthropicResponse({ text: 'The file contains hello world.' });
  });
  try {
    const { work, env } = setup(server.url);
    fs.writeFileSync(path.join(work, 'hello.txt'), 'hello world');
    const r = await runCli(['-p', 'read hello.txt'], { cwd: work, env });
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stdout.trim().split('\n');
    assert.ok(lines[0].startsWith('▸ [read_file] hello.txt ··· ') && lines[0].endsWith('✓'), `tool card: ${lines[0]}`);
    assert.ok(lines[0].includes('ms'));
    assert.equal(lines[lines.length - 1], 'The file contains hello world.');
    assert.equal(server.requests.length, 2);
    const second = server.requests[1].json.messages;
    const toolResultMsg = second.find((m: any) => Array.isArray(m.content) && m.content.some((b: any) => b.type === 'tool_result'));
    assert.ok(toolResultMsg, 'tool_result sent back');
    assert.ok(JSON.stringify(toolResultMsg).includes('hello world'));
  } finally {
    await server.close();
  }
});

test('CLI: -p non-interactive denies edits unless -y is passed; --plan blocks them', { timeout: 60000 }, async () => {
  const makeHandler = () => {
    let n = 0;
    return () => {
      n++;
      if (n % 2 === 1) return anthropicResponse({ toolCalls: [{ id: `toolu_${n}`, name: 'edit_file', input: { path: 'hello.txt', old_string: 'hello', new_string: 'goodbye' } }] });
      return anthropicResponse({ text: `done-${n}` });
    };
  };
  const server = await startMockServer(makeHandler());
  try {
    const { work, env } = setup(server.url);
    const file = path.join(work, 'hello.txt');
    fs.writeFileSync(file, 'hello world');

    // default: denied
    const denied = await runCli(['-p', 'edit hello.txt'], { cwd: work, env });
    assert.equal(denied.code, 0, denied.stderr);
    assert.ok(denied.stdout.includes('✗'), denied.stdout);
    assert.ok(denied.stderr.includes('Permission denied'), denied.stderr);
    assert.ok(denied.stdout.includes('done-2'));
    assert.equal(fs.readFileSync(file, 'utf8'), 'hello world');

    // --plan: blocked with a plan-mode message
    const planned = await runCli(['-p', 'edit hello.txt', '--plan'], { cwd: work, env });
    assert.equal(planned.code, 0, planned.stderr);
    assert.ok(planned.stderr.includes('Plan mode is read-only'), planned.stderr);
    assert.equal(fs.readFileSync(file, 'utf8'), 'hello world');

    // -y: auto-approved, edit applied, diff card shown as ✓
    const allowed = await runCli(['-p', 'edit hello.txt', '-y'], { cwd: work, env });
    assert.equal(allowed.code, 0, allowed.stderr);
    assert.ok(allowed.stdout.includes('[edit_file]') && allowed.stdout.includes('✓'), allowed.stdout);
    assert.ok(allowed.stdout.includes('done-6'), allowed.stdout);
    assert.equal(fs.readFileSync(file, 'utf8'), 'goodbye world');
  } finally {
    await server.close();
  }
});

test('CLI: -p reads the task from stdin; empty stdin and non-TTY interactive fail cleanly', { timeout: 45000 }, async () => {
  const server = await startMockServer(() => anthropicResponse({ text: 'stdin handled' }));
  try {
    const { home, work, env } = setup(server.url);
    const r = await runCli(['-p'], { cwd: work, env, input: 'task from stdin\n' });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'stdin handled\n');
    assert.ok(JSON.stringify(server.requests[0].json.messages).includes('task from stdin'));

    const empty = await runCli(['-p'], { cwd: work, env, input: '   \n' });
    assert.equal(empty.code, 1);
    assert.ok(empty.stderr.includes('未提供任务内容'));

    const positional = await runCli(['summarize this'], { cwd: work, env });
    assert.equal(positional.code, 0, positional.stderr);
    assert.equal(positional.stdout, 'stdin handled\n');
    assert.ok(JSON.stringify(server.requests[1].json.messages).includes('summarize this'));

    const noTty = await runCli([], { cwd: work, env });
    assert.equal(noTty.code, 1);
    assert.ok(noTty.stderr.includes('TTY'));
    void home;
  } finally {
    await server.close();
  }
});

test('CLI: API errors produce a non-zero exit code and an error on stderr', { timeout: 45000 }, async () => {
  const server = await startMockServer(() => ({ status: 401, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid api key' } }) }));
  try {
    const { work, env } = setup(server.url);
    const r = await runCli(['-p', 'hi'], { cwd: work, env });
    assert.equal(r.code, 1);
    assert.ok(r.stderr.includes('✗'), r.stderr);
    assert.ok(/invalid api key|401|authentication/i.test(r.stderr), r.stderr);
    assert.equal(server.requests.length, 1, '401 is not retried');
  } finally {
    await server.close();
  }
});
