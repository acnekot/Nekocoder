import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  anthropicMessagesUrl,
  applyProjectSettings,
  buildCompactionTranscript,
  MAX_TRANSCRIPT_CHARS,
  findSensitivePathInCommand,
  buildEnvironmentMessage,
  buildReminderMessage,
  collectImages,
  compactMessages,
  computeCost,
  ContextManager,
  createUnifiedDiff,
  diffStats,
  discoverSkills,
  estimateRequestTokens,
  estimateTextTokens,
  fallbackSummary,
  formatTokens,
  loadConfig,
  loadRules,
  loadSkillBody,
  parseFrontmatter,
  PermissionGate,
  PromptAssembler,
  renderL3,
  resolvePricing,
  shrinkToTokenBudget,
  STATIC_SYSTEM_PROMPT,
  COMPACTION_PROMPT,
  truncateReadOutput,
  truncateShellOutput,
  detectDangerousCommand,
  isWhitelistedCommand,
  isOutsideWorkspace,
  isSensitivePath,
  createDefaultTools,
  ToolRegistry,
  CANONICAL_TOOL_ORDER,
  estimateMessagesTokens,
  SessionStore,
  loadProjectSettings,
  emptyUsage,
  accumulateStats,
} from '../src/index.ts';
import type { Message, NekoConfig, PermissionRequest, ToolDefinition } from '../src/index.ts';
import { makeTempDir, mockConfig } from './helpers.ts';

test('diff: createUnifiedDiff + diffStats', () => {
  const a = 'line1\nline2\nline3\nline4\n';
  const b = 'line1\nline2 changed\nline3\nline4\nline5\n';
  const d = createUnifiedDiff(a, b, { fileName: 'src/a.txt' });
  assert.match(d, /^--- a\/src\/a\.txt/);
  assert.match(d, /^\+\+\+ b\/src\/a\.txt/m);
  assert.match(d, /@@ -1,4 \+1,5 @@/);
  assert.match(d, /^-line2$/m);
  assert.match(d, /^\+line2 changed$/m);
  assert.match(d, /^\+line5$/m);
  const stats = diffStats(d);
  assert.equal(stats.additions, 2);
  assert.equal(stats.deletions, 1);
  assert.equal(createUnifiedDiff('same\n', 'same\n'), '');
  const created = createUnifiedDiff(null, 'hello\nworld\n', { fileName: 'new.txt' });
  assert.match(created, /^--- \/dev\/null/);
  assert.equal(diffStats(created).additions, 2);
});

test('anthropic endpoint URL: bare host, /v1 gateway, full endpoint', () => {
  assert.equal(anthropicMessagesUrl(undefined), 'https://api.anthropic.com/v1/messages');
  assert.equal(anthropicMessagesUrl(''), 'https://api.anthropic.com/v1/messages');
  assert.equal(anthropicMessagesUrl('https://api.anthropic.com'), 'https://api.anthropic.com/v1/messages');
  assert.equal(anthropicMessagesUrl('https://api.anthropic.com/'), 'https://api.anthropic.com/v1/messages');
  assert.equal(anthropicMessagesUrl('http://127.0.0.1:3425'), 'http://127.0.0.1:3425/v1/messages');
  assert.equal(anthropicMessagesUrl('http://127.0.0.1:3425/v1'), 'http://127.0.0.1:3425/v1/messages');
  assert.equal(anthropicMessagesUrl('http://127.0.0.1:3425/v1/'), 'http://127.0.0.1:3425/v1/messages');
  assert.equal(anthropicMessagesUrl('http://127.0.0.1:3425/v1/messages'), 'http://127.0.0.1:3425/v1/messages');
  assert.equal(anthropicMessagesUrl('http://127.0.0.1:3425/api/v1'), 'http://127.0.0.1:3425/api/v1/messages');
});

test('tokens: CJK-aware estimator and formatting', () => {
  assert.equal(formatTokens(423), '423');
  assert.equal(formatTokens(42300), '42.3k');
  assert.equal(formatTokens(1_500_000), '1.5m');
  const en = estimateTextTokens('hello world '.repeat(38)); // 456 chars
  assert.ok(en > 100 && en < 140, `en estimate ${en}`);
  const zh = estimateTextTokens('你好世界'.repeat(250)); // 1000 CJK chars
  assert.ok(zh >= 990 && zh <= 1010, `zh estimate ${zh}`);
  assert.ok(estimateTextTokens('') === 0);
});

test('truncate: read/shell/shrink limits', () => {
  const text = Array.from({ length: 1200 }, (_, i) => `line ${i + 1}`).join('\n');
  const r = truncateReadOutput(text);
  assert.equal(r.truncated, true);
  assert.equal(r.returnedLines, 800);
  assert.equal(r.totalLines, 1200);
  const big = truncateReadOutput('x'.repeat(100) + '\n' + 'y'.repeat(50_000) + '\n' + 'z'.repeat(10));
  assert.equal(big.truncated, true);
  assert.ok(Buffer.byteLength(big.text, 'utf8') <= 40 * 1024);

  const shellOut = Array.from({ length: 500 }, (_, i) => `row ${i}`).join('\n');
  const s = truncateShellOutput(shellOut);
  assert.equal(s.truncated, true);
  assert.equal(s.keptHead, 60);
  assert.equal(s.keptTail, 100);
  assert.equal(s.omitted, 340);
  const lines = s.text.split('\n');
  assert.equal(lines[0], 'row 0');
  assert.match(lines[60], /340 lines omitted/);
  assert.equal(lines[lines.length - 1], 'row 499');
  assert.equal(truncateShellOutput('a\nb\nc').truncated, false);

  const shrunk = shrinkToTokenBudget('word '.repeat(5000), 200);
  assert.ok(estimateTextTokens(shrunk) < 400);
  assert.match(shrunk, /truncated to fit context budget/);
});

test('config: defaults merged with file + env overrides + project settings', () => {
  const dir = makeTempDir();
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({
      defaultModel: 'm2',
      models: { m2: { provider: 'p1', model: 'upstream-2', maxTokens: 1234 } },
      providers: { p1: { type: 'openai', baseUrl: 'http://x', apiKey: 'k' } },
      context: { hardLimit: 111 },
      gui: { humanMoveThresholdPx: 28 },
    }),
  );
  const cfg = loadConfig(dir);
  assert.equal(cfg.gui.humanMoveThresholdPx, 28);
  assert.equal(loadConfig(makeTempDir()).gui.humanMoveThresholdPx, 20, 'default human move threshold');
  assert.equal(cfg.defaultModel, 'm2');
  assert.equal(cfg.models.m2.model, 'upstream-2');
  assert.equal(cfg.models['claude-sonnet'].model, 'claude-sonnet-4-5');
  assert.equal(cfg.providers.p1.type, 'openai');
  assert.equal(cfg.context.hardLimit, 111);
  assert.equal(cfg.context.softLimit, 320_000);
  assert.ok(cfg.permissions.shellWhitelist.includes('git status*'));

  const prevModel = process.env.NEKOCODER_MODEL;
  const prevBase = process.env.NEKOCODER_BASE_URL;
  try {
    process.env.NEKOCODER_MODEL = 'some-upstream';
    process.env.NEKOCODER_BASE_URL = 'http://127.0.0.1:9999';
    const cfg2 = loadConfig(dir);
    assert.equal(cfg2.defaultModel, 'custom');
    assert.equal(cfg2.models.custom.model, 'some-upstream');
    assert.equal(cfg2.providers.p1.baseUrl, 'http://127.0.0.1:9999');
  } finally {
    if (prevModel === undefined) delete process.env.NEKOCODER_MODEL;
    else process.env.NEKOCODER_MODEL = prevModel;
    if (prevBase === undefined) delete process.env.NEKOCODER_BASE_URL;
    else process.env.NEKOCODER_BASE_URL = prevBase;
  }

  const proj = makeTempDir();
  fs.mkdirSync(path.join(proj, '.nekocoder'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.nekocoder', 'settings.json'), JSON.stringify({ shellWhitelist: ['cargo test*'], model: 'claude-opus', autoApproveEdits: true, mcpServers: { s: { command: 'node', args: ['x.js'] } } }));
  const ps = loadProjectSettings(proj);
  assert.deepEqual(ps.shellWhitelist, ['cargo test*']);
  const merged = applyProjectSettings(cfg, proj);
  assert.ok(merged.permissions.shellWhitelist.includes('cargo test*'));
  assert.equal(merged.permissions.autoApproveEdits, true);
  assert.equal(merged.defaultModel, 'claude-opus');
  assert.equal(merged.mcpServers.s.command, 'node');
});

test('rules: frontmatter, NEKO.md precedence, skills discovery', () => {
  const dir = makeTempDir();
  const cfgDir = path.join(dir, 'home');
  const proj = path.join(dir, 'proj');
  fs.mkdirSync(path.join(cfgDir, 'skills', 'pdf-review'), { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'NEKO.md'), 'Global rule A');
  fs.writeFileSync(path.join(cfgDir, 'skills', 'pdf-review', 'SKILL.md'), '---\nname: pdf-review\ndescription: Use when analyzing PDFs.\n---\n# Body\nStep 1');
  fs.mkdirSync(path.join(proj, '.nekocoder', 'skills', 'deploy'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.nekocoder', 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: Deploy helper\n---\nDeploy body');
  fs.writeFileSync(path.join(proj, 'AGENTS.md'), 'Project agents rule');
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), 'Claude rule');

  const rules = loadRules(proj, cfgDir);
  assert.equal(rules.globalRules, 'Global rule A');
  assert.equal(rules.projectRulesSource, 'AGENTS.md');
  assert.equal(rules.projectRules, 'Project agents rule');

  const skills = discoverSkills(proj, cfgDir);
  assert.deepEqual(skills.map((s) => s.name), ['deploy', 'pdf-review']);
  assert.equal(skills.find((s) => s.name === 'pdf-review')!.source, 'global');
  assert.equal(loadSkillBody(skills.find((s) => s.name === 'pdf-review')!), '# Body\nStep 1');
  const fm = parseFrontmatter('---\na: "b"\nc: d\n---\nbody');
  assert.deepEqual(fm.attrs, { a: 'b', c: 'd' });
  assert.equal(fm.body, 'body');
});

test('prompt assembler: L1/L3 system, L6 env, L7 ephemeral reminder, canonical tool order', () => {
  const dir = makeTempDir();
  const cfg: NekoConfig = mockConfig(dir, 'http://127.0.0.1:1');
  const registry = new ToolRegistry(createDefaultTools());
  const coding = registry.list({ guiEnabled: false });
  const all = registry.list({ guiEnabled: true });
  assert.deepEqual(coding.map((t) => t.name), CANONICAL_TOOL_ORDER.filter((n) => !n.startsWith('computer_')));
  assert.deepEqual(all.map((t) => t.name), CANONICAL_TOOL_ORDER);
  assert.equal(coding.length, 22);
  assert.equal(all.length, 27);

  const asm = new PromptAssembler(
    { globalRules: 'G rule', projectRules: 'P rule', projectRulesSource: 'NEKO.md', skills: [{ name: 'deploy', description: 'Deploy helper', path: '/x/SKILL.md', source: 'global' }] },
    cfg,
  );
  const l3 = renderL3({ ...asm.init });
  assert.match(l3, /<global_rules source="~\/\.nekocoder\/NEKO\.md">/);
  assert.match(l3, /<project_rules source="NEKO\.md">\nP rule\n<\/project_rules>/);
  assert.match(l3, /- deploy: Deploy helper Path: \/x\/SKILL\.md/);

  const system = asm.systemSections();
  assert.equal(system.length, 2);
  assert.equal(system[0].id, 'L1');
  assert.equal(system[0].text, STATIC_SYSTEM_PROMPT);
  assert.equal(system[1].id, 'L3');
  assert.equal(system[1].cacheBreakpoint, true);

  const history: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'hi' }], meta: { kind: 'user' } }];
  const schemas = registry.schemas({ guiEnabled: false });
  const assembled = asm.assemble({ history, tools: schemas, modelAlias: 'mock', reminderText: 'Context usage is high' });
  assert.equal(history.length, 1, 'history must not be mutated by the ephemeral reminder');
  assert.equal(assembled.messages.length, 2);
  assert.match((assembled.messages[1].content[0] as { text: string }).text, /^<system_reminder>\n  Context usage is high\n<\/system_reminder>$/);
  assert.equal(assembled.messages[1].meta?.kind, 'reminder');
  assert.deepEqual(assembled.cacheBreakpoints.system, [1]);
  assert.deepEqual(assembled.cacheBreakpoints.tools, [schemas.length - 1]);
  assert.deepEqual(assembled.cacheBreakpoints.messages, [0]);

  const env = buildEnvironmentMessage({ cwd: 'D:\\projects\\demo', os: 'Windows 11 (PowerShell)', gitBranch: 'main', gitDirty: '2 modified', mode: 'normal', guiEnabled: true, displayInfo: 'primary display 1280x720 logical / 2560x1440 physical, dpi=200%' });
  const envText = (env.content[0] as { text: string }).text;
  assert.match(envText, /<environment_context>/);
  assert.match(envText, /os: Windows 11 \(PowerShell\)/);
  assert.match(envText, /git_branch: main \(dirty: 2 modified\)/);
  assert.match(envText, /mode: NORMAL/);
  assert.match(envText, /computer_use: enabled \(primary display 1280x720 logical/);
  assert.equal(env.meta?.kind, 'environment');
  assert.match((buildReminderMessage('wrap up').content[0] as { text: string }).text, /wrap up/);
  assert.ok(COMPACTION_PROMPT.includes('<goal_and_constraints>'));
});

test('context manager: calibration, zones, L7 reminder', () => {
  const cm = new ContextManager({ softLimit: 320_000, hardLimit: 400_000 });
  assert.equal(cm.zone(100), 'green');
  assert.equal(cm.zone(320_000), 'soft');
  assert.equal(cm.zone(400_000), 'hard');
  assert.equal(cm.reminderText(100), null);
  const txt = cm.reminderText(345_000)!;
  assert.match(txt, /345k \/ 400k tokens/);
  assert.match(txt, /auto-compaction triggers at 400k/);

  cm.recordUsage({ inputTokens: 1000, outputTokens: 10, cacheReadTokens: 9000, cacheWriteTokens: 0 }, 8000);
  assert.equal(cm.lastActualPromptTokens, 10_000);
  assert.equal(cm.calibrated(8000), 10_000);
  const info = cm.info(8000);
  assert.equal(info.tokens, 10_000);
  assert.ok(Math.abs(info.cacheHitRate - 0.9) < 1e-9);
  cm.reset();
  assert.equal(cm.calibrated(8000), 8000);
});

test('cost: pricing resolution and computation', () => {
  const dir = makeTempDir();
  const cfg = mockConfig(dir, 'http://127.0.0.1:1', { pricing: { mock: { inputPerM: 1, outputPerM: 2, cacheReadPerM: 0.1 } } });
  const pricing = resolvePricing(cfg, cfg.models.mock, 'mock')!;
  assert.equal(pricing.inputPerM, 1); // config.pricing[alias] overrides model.pricing
  const u = { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const cost = computeCost(u, pricing);
  assert.ok(Math.abs(cost - 2) < 1e-9, `cost ${cost}`);
  const stats = accumulateStats(
    { ...emptyUsage(), requests: 0, costUsd: 0, lastPromptTokens: 0, lastCacheHitRate: 0, startedAt: 0, updatedAt: 0, tasks: { usage: emptyUsage(), costUsd: 0 } },
    u,
    cost,
    5,
  );
  assert.equal(stats.requests, 1);
  assert.equal(stats.lastPromptTokens, 1_000_000);
});

test('permissions: whitelist, dangerous commands, paths, gate flow', async () => {
  assert.equal(isWhitelistedCommand('git status', ['git status*']), true);
  assert.equal(isWhitelistedCommand('git status --short', ['git status*']), true);
  assert.equal(isWhitelistedCommand('git status && rm -rf /', ['git status*']), false);
  assert.equal(isWhitelistedCommand('echo hi', ['echo *']), true);
  assert.equal(isWhitelistedCommand('npm install evil', ['npm test*', 'git status*']), false);
  // shell control syntax must never match the read-only whitelist
  assert.equal(isWhitelistedCommand('echo hi > out.txt', ['echo *']), false, 'redirection');
  assert.equal(isWhitelistedCommand('echo hi >> out.txt', ['echo *']), false);
  assert.equal(isWhitelistedCommand('echo hi < secret.txt', ['echo *']), false);
  assert.equal(isWhitelistedCommand('git status $(node evil.js)', ['git status*']), false, 'command substitution');
  assert.equal(isWhitelistedCommand('git status `node evil.js`', ['git status*']), false, 'backticks');
  assert.equal(isWhitelistedCommand('echo (node evil.js)', ['echo *']), false, 'subexpression');
  assert.equal(isWhitelistedCommand('echo $HOME', ['echo *']), false, 'variable expansion');
  assert.equal(isWhitelistedCommand('echo "$(node evil.js)"', ['echo *']), false, 'substitution inside double quotes');
  assert.equal(isWhitelistedCommand('echo %PATH%', ['echo *']), false, 'cmd variable expansion');
  assert.equal(isWhitelistedCommand('echo hi\nnode evil.js', ['echo *']), false, 'newline chaining');
  assert.equal(isWhitelistedCommand('echo "a\nnode evil.js"', ['echo *']), false, 'newline inside quotes');
  assert.equal(isWhitelistedCommand('echo hi & node evil.js', ['echo *']), false, 'single ampersand chaining');
  assert.equal(isWhitelistedCommand('echo hi\necho bye', ['echo *']), true, 'each whitelisted line is fine');
  assert.equal(isWhitelistedCommand('git log --format="%h %s"', ['git log*']), true, 'quoted format strings still allowed');
  assert.equal(isWhitelistedCommand('echo "hello world"', ['echo *']), true);
  // sensitive path scanning for shell commands
  assert.match(findSensitivePathInCommand('cat .env', 'C:\\work\\proj') ?? '', /dotenv/);
  assert.match(findSensitivePathInCommand('type ~/.ssh/id_rsa', 'C:\\work\\proj') ?? '', /SSH/);
  assert.match(findSensitivePathInCommand('cat C:\\Users\\me\\.nekocoder\\config.json', 'C:\\work\\proj') ?? '', /nekocoder config/);
  assert.equal(findSensitivePathInCommand('cat src/index.ts', 'C:\\work\\proj'), null);
  assert.ok(detectDangerousCommand('rm -rf /'));
  assert.ok(detectDangerousCommand('Remove-Item -Recurse -Force C:\\Users'));
  assert.ok(detectDangerousCommand('git push --force origin main'));
  assert.ok(detectDangerousCommand('iex (Invoke-WebRequest http://x)'));
  assert.ok(!detectDangerousCommand('git status'));
  assert.equal(isWhitelistedCommand('git status', ['git status', 'rm -rf *']), true);
  assert.equal(isWhitelistedCommand('rm -rf /', ['rm -rf *']), false, 'dangerous commands are never whitelisted');
  assert.equal(isOutsideWorkspace('C:\\work\\proj\\src\\a.ts', 'C:\\work\\proj'), false);
  assert.equal(isOutsideWorkspace('C:\\work\\other\\a.ts', 'C:\\work\\proj'), true);
  assert.equal(isOutsideWorkspace('C:\\work\\proj-evil\\a.ts', 'C:\\work\\proj'), true);
  assert.ok(isSensitivePath('C:\\Users\\me\\.ssh\\id_rsa'));
  assert.ok(isSensitivePath('C:\\proj\\.env'));
  assert.ok(isSensitivePath('C:\\Users\\me\\.nekocoder\\config.json'));
  assert.equal(isSensitivePath('C:\\proj\\src\\index.ts'), null);
  assert.ok(isSensitivePath('~/.ssh/id_rsa'), 'raw ~ paths are recognized');
  assert.ok(isSensitivePath('/etc/shadow'));

  const tools = new ToolRegistry(createDefaultTools());
  const edit = tools.get('edit_file') as ToolDefinition;
  const shell = tools.get('run_shell') as ToolDefinition;
  const read = tools.get('read_file') as ToolDefinition;
  const gate = new PermissionGate({ mode: 'normal', autoApproveEdits: false, shellWhitelist: ['git status*', 'echo *'] });

  assert.equal(gate.classify(read, { path: 'a.txt' }, { cwd: 'C:\\p' }).autoAllow, true);
  assert.equal(gate.classify(shell, { command: 'echo hi' }, { cwd: 'C:\\p' }).autoAllow, true);
  assert.equal(gate.classify(shell, { command: 'node app.js' }, { cwd: 'C:\\p' }).autoAllow, false);
  // sensitive reads ask for approval even though read_file is L0
  const envRead = gate.classify(read, { path: '.env' }, { cwd: 'C:\\work\\proj' });
  assert.equal(envRead.autoAllow, false);
  assert.match(envRead.warning ?? '', /Sensitive path: dotenv/);
  assert.equal(gate.classify(read, { path: '~/.ssh/id_rsa' }, { cwd: 'C:\\work\\proj' }).autoAllow, false);
  // whitelisted shell reads touching sensitive paths also require approval
  const gate2 = new PermissionGate({ mode: 'normal', autoApproveEdits: false, shellWhitelist: ['cat *', 'type *', 'echo *'] });
  const catEnv = gate2.classify(shell, { command: 'cat .env' }, { cwd: 'C:\\work\\proj' });
  assert.equal(catEnv.autoAllow, false);
  assert.match(catEnv.warning ?? '', /Sensitive path referenced: dotenv/);
  assert.equal(gate2.classify(shell, { command: 'type ~/.ssh/id_rsa' }, { cwd: 'C:\\work\\proj' }).autoAllow, false);
  assert.equal(gate2.classify(shell, { command: 'cat src\\a.ts' }, { cwd: 'C:\\work\\proj' }).autoAllow, true);
  const redirected = gate2.classify(shell, { command: 'echo hi > notes.txt' }, { cwd: 'C:\\work\\proj' });
  assert.equal(redirected.autoAllow, false, 'redirected echo is not auto-approved');
  const danger = gate.classify(shell, { command: 'rm -rf /' }, { cwd: 'C:\\p' });
  assert.equal(danger.level, 'L3');
  assert.equal(danger.autoAllow, false);
  assert.ok(danger.warning);

  // outer-workspace edit is never auto approved even with autoApproveEdits
  gate.setAutoApproveEdits(true);
  const outside = gate.classify(edit, { path: '..\\..\\other.txt' }, { cwd: 'C:\\work\\proj' });
  assert.equal(outside.autoAllow, false);
  assert.match(outside.warning ?? '', /outside the workspace/);
  const inside = gate.classify(edit, { path: 'src\\a.ts' }, { cwd: 'C:\\work\\proj' });
  assert.equal(inside.autoAllow, true);
  gate.setAutoApproveEdits(false);

  // plan mode blocks mutations but allows whitelisted read-only shell
  gate.setMode('plan');
  assert.equal(gate.classify(edit, { path: 'a.ts' }, { cwd: 'C:\\work\\proj' }).blocked, true);
  assert.equal(gate.classify(shell, { command: 'echo hi' }, { cwd: 'C:\\work\\proj' }).autoAllow, true);
  assert.equal(gate.classify(shell, { command: 'node x.js' }, { cwd: 'C:\\work\\proj' }).blocked, true);
  // sensitive paths are blocked in plan mode (no approval UI there)
  assert.equal(gate.classify(shell, { command: 'cat .env' }, { cwd: 'C:\\work\\proj' }).blocked, true);
  assert.equal(gate.classify(read, { path: '.env' }, { cwd: 'C:\\work\\proj' }).blocked, true);
  gate.setMode('normal');

  // authorize: ask flow
  const askedRef: { req?: PermissionRequest; diff?: string } = {};
  const deny = await gate.authorize({ tool: edit, input: { path: 'a.ts' }, cwd: 'C:\\work\\proj', summary: 'edit a.ts', diff: '-a\n+b' }, async (r) => {
    askedRef.req = r;
    askedRef.diff = r.diff;
    return { decision: 'deny' };
  });
  assert.equal(deny.allowed, false);
  assert.ok(askedRef.req);
  assert.equal(askedRef.diff, '-a\n+b');
  assert.equal(deny.auto, false);

  const editFeedback = await gate.authorize({ tool: edit, input: { path: 'a.ts' }, cwd: 'C:\\work\\proj', summary: 'edit a.ts' }, async () => ({ decision: 'edit', feedback: 'rename it instead' }));
  assert.equal(editFeedback.allowed, false);
  assert.equal(editFeedback.feedback, 'rename it instead');

  const allowSession = await gate.authorize({ tool: edit, input: { path: 'a.ts' }, cwd: 'C:\\work\\proj', summary: 'edit a.ts' }, async () => ({ decision: 'allow_session' }));
  assert.equal(allowSession.allowed, true);
  assert.equal(gate.autoApproveEdits, true, 'allow_session on an edit turns on session auto-approve');
  const after = await gate.authorize({ tool: edit, input: { path: 'b.ts' }, cwd: 'C:\\work\\proj', summary: 'edit b.ts' }, async () => ({ decision: 'deny' }));
  assert.equal(after.allowed, true);
  assert.equal(after.auto, true);

  // session command whitelist
  gate.setAutoApproveEdits(false);
  const s1 = await gate.authorize({ tool: shell, input: { command: 'npm run lint' }, cwd: 'C:\\work\\proj', summary: 'npm run lint' }, async () => ({ decision: 'allow_session' }));
  assert.equal(s1.allowed, true);
  const s2 = await gate.authorize({ tool: shell, input: { command: 'npm run lint -- --fix' }, cwd: 'C:\\work\\proj', summary: 'npm run lint -- --fix' }, async () => ({ decision: 'deny' }));
  assert.equal(s2.allowed, true, 'session pattern npm run* allows follow-up calls');
  const s3 = await gate.authorize({ tool: shell, input: { command: 'npm publish' }, cwd: 'C:\\work\\proj', summary: 'npm publish' }, async () => ({ decision: 'deny' }));
  assert.equal(s3.allowed, false);

  // blocked in plan mode never calls ask
  gate.setMode('plan');
  let called = 0;
  const blocked = await gate.authorize({ tool: edit, input: { path: 'a.ts' }, cwd: 'C:\\work\\proj', summary: 'edit a.ts' }, async () => {
    called++;
    return { decision: 'allow_once' };
  });
  assert.equal(blocked.allowed, false);
  assert.equal(called, 0);
});

test('compaction: hot tail, cold prefix summary, screenshot collapse, preserved screenshots', async () => {
  const img = (caption: string): { type: 'image'; mediaType: 'image/png'; dataBase64: string; width: number; height: number; caption: string } => ({
    type: 'image',
    mediaType: 'image/png',
    dataBase64: 'AAAA',
    width: 1280,
    height: 720,
    caption,
  });
  const messages: Message[] = [];
  // 10 turns; each turn ~ 300 tokens (CJK text 1 token per char)
  for (let i = 0; i < 10; i++) {
    messages.push({ role: 'user', content: [{ type: 'text', text: `任务${i} ` + '测试'.repeat(150) }], meta: { kind: 'user' } });
    messages.push({
      role: 'assistant',
      content: [
        { type: 'text', text: `步骤${i}` },
        { type: 'tool_use', id: `t${i}`, name: 'computer_mouse', input: { action: 'click', x: 512, y: 340 } },
      ],
    });
    messages.push({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          toolUseId: `t${i}`,
          content: [
            { type: 'text', text: `mouse done ${i} ` + '结果'.repeat(60) },
            img(`settings opened ${i}`),
          ],
        },
      ],
      meta: { kind: 'tool_result' },
    });
  }
  // transcript collapses images to single lines
  const tr = buildCompactionTranscript(messages);
  assert.equal(tr.totalScreenshots, 10);
  assert.match(tr.transcript, /\[Step 1\] settings opened 0 -> screenshot \(1280x720\)/);
  assert.match(tr.transcript, /\[Step 10\] settings opened 9 -> screenshot \(1280x720\)/);
  assert.ok(!tr.transcript.includes('click (512, 340)'), 'caption overrides derived action');

  // derived action without caption
  const derived = buildCompactionTranscript([
    { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'computer_mouse', input: { action: 'click', x: 512, y: 340 } }] },
    { role: 'user', content: [{ type: 'tool_result', toolUseId: 'a', content: [{ type: 'image', mediaType: 'image/png', dataBase64: 'A', width: 800, height: 600 }] }] },
  ]);
  assert.match(derived.transcript, /\[Step 1\] click \(512, 340\) -> screenshot \(800x600\)/);

  let receivedTranscript = '';
  const out = await compactMessages({
    messages,
    systemTokens: 1000,
    guiActive: true,
    reason: 'auto',
    focus: 'keep auth work',
    hotTailTokens: 900,
    keepRecentScreenshots: 3,
    summarize: async (transcript) => {
      receivedTranscript = transcript;
      return { text: '<goal_and_constraints>demo</goal_and_constraints>', usage: { inputTokens: 500, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 } };
    },
  });
  assert.ok(out.coldMessageCount > 0 && out.coldMessageCount < messages.length);
  assert.ok(receivedTranscript.includes('Additional user focus for this compaction: keep auth work'));
  assert.ok(!receivedTranscript.includes('步骤9'), 'hot tail must not be part of the cold transcript');
  assert.ok(receivedTranscript.includes('任务8'), 'older turns belong to the cold prefix');
  assert.equal(out.preservedScreenshots, 2, 'only cold screenshots not already in the hot tail are preserved');
  assert.equal(out.collapsedScreenshots, 7);
  // total real images kept after rebuild = 3 (2 preserved + 1 already in hot tail)
  assert.equal(collectImages(out.newMessages).length, 3);
  const first = out.newMessages[0];
  assert.equal(first.meta?.kind, 'compaction');
  assert.match((first.content[0] as { text: string }).text, /<handoff_summary>\n<goal_and_constraints>demo/);
  // preserved screenshots sit right after the summary, before the hot tail (chronological order)
  const carriedMsg = out.newMessages[1];
  assert.equal(carriedMsg.meta?.kind, 'screenshot');
  const imgsInTail = carriedMsg.content.filter((b) => b.type === 'image');
  assert.equal(imgsInTail.length, 2);
  assert.deepEqual(imgsInTail.map((b) => (b as { caption?: string }).caption), ['settings opened 7', 'settings opened 8']);
  assert.equal(out.preservedImages.length, 2);
  assert.deepEqual(collectImages(out.newMessages).map((r) => r.block.caption), ['settings opened 7', 'settings opened 8', 'settings opened 9']);
  assert.equal(out.newMessages[2].role, 'assistant', 'hot tail follows the carried screenshots');
  // hot tail boundary aligned: first hot tail message is not a pure tool_result that lost its assistant call
  assert.notEqual(out.newMessages[1].meta?.kind, 'tool_result');
  assert.ok(out.tokensAfter < out.tokensBefore);
  // no tool_use without its tool_result inside the rebuilt history
  const rebuilt = out.newMessages;
  for (let i = 0; i < rebuilt.length; i++) {
    const m = rebuilt[i];
    if (m.role === 'assistant') {
      const uses = m.content.filter((b) => b.type === 'tool_use');
      if (uses.length) {
        const next = rebuilt[i + 1];
        assert.ok(next && next.role === 'user' && next.content.some((b) => b.type === 'tool_result'), 'tool_use must be followed by its tool_result');
      }
    }
  }

  // fallback summary when summarize throws
  const out2 = await compactMessages({ messages, systemTokens: 0, guiActive: false, reason: 'manual', hotTailTokens: 600, summarize: async () => { throw new Error('boom'); } });
  assert.equal(out2.usedFallback, true);
  assert.match(out2.summary, /<goal_and_constraints>/);
  assert.equal(out2.preservedScreenshots, 0);
  assert.match(fallbackSummary(messages), /computer_mouse x/);

  // nothing to compact
  const out3 = await compactMessages({ messages: messages.slice(0, 2), systemTokens: 0, guiActive: false, reason: 'manual', hotTailTokens: 100_000, summarize: async () => ({ text: 'x' }) });
  assert.equal(out3.coldMessageCount, 0);
  assert.equal(out3.newMessages.length, 2);
});

test('compactor: transcript total length is capped while preserving head and tail', () => {
  const huge: Message[] = [];
  for (let i = 0; i < 60; i++) {
    huge.push({ role: 'user', content: [{ type: 'text', text: `MARK-USER-${i} ` + 'u'.repeat(5000) }], meta: { kind: 'user' } });
    huge.push({ role: 'assistant', content: [{ type: 'text', text: `MARK-ASSIST-${i} ` + 'a'.repeat(5000) }] });
  }
  const capped = buildCompactionTranscript(huge);
  assert.ok(capped.transcript.length <= MAX_TRANSCRIPT_CHARS, `transcript length ${capped.transcript.length} exceeds cap`);
  const m = /transcript truncated: (\d+) chars omitted/.exec(capped.transcript);
  assert.ok(m, 'omission marker present');
  assert.ok(Number(m[1]) > 100_000, 'most of the transcript was omitted');
  assert.ok(capped.transcript.includes('MARK-USER-0'), 'head (original goal) kept');
  assert.ok(capped.transcript.includes('MARK-ASSIST-59'), 'tail (most recent cold context) kept');
  assert.ok(!capped.transcript.includes('MARK-ASSIST-30'), 'middle omitted');
  const small = buildCompactionTranscript(huge.slice(0, 2), undefined, 200);
  assert.ok(small.transcript.length <= 200);
  assert.match(small.transcript, /transcript truncated/);
});

test('session store: append, screenshots, replay with compaction, list', () => {
  const dir = makeTempDir();
  const store = SessionStore.create({ configDir: dir, cwd: dir, model: 'mock' });
  assert.ok(fs.existsSync(store.filePath));
  const userMsg: Message = { role: 'user', content: [{ type: 'text', text: 'Fix the login bug please' }], meta: { kind: 'user' } };
  store.appendMessage(userMsg);
  for (let i = 0; i < 4; i++) store.appendMessage({ role: 'assistant', content: [{ type: 'text', text: `reply ${i}` }] });
  const shot = store.saveScreenshot(Buffer.from('fakepng').toString('base64'));
  assert.ok(fs.existsSync(shot.path));
  store.appendMessage({ role: 'user', content: [{ type: 'image', mediaType: 'image/png', dataBase64: 'ZmFrZXBuZw==', path: shot.path, width: 10, height: 10 }] });
  const onDisk = fs.readFileSync(store.filePath, 'utf8');
  assert.ok(!onDisk.includes('ZmFrZXBuZw=='), 'base64 stripped from JSONL when a path exists');

  const loaded = store.load();
  assert.equal(loaded.messages.length, 6);
  const imgBlock = loaded.messages[5].content[0] as { dataBase64?: string };
  assert.equal(imgBlock.dataBase64, Buffer.from('fakepng').toString('base64'), 'image rehydrated from disk on load');

  // compaction record replay
  const summaryMessage: Message = { role: 'user', content: [{ type: 'text', text: '<handoff_summary>s</handoff_summary>' }], meta: { kind: 'compaction' } };
  store.appendCompaction({ ts: Date.now(), summary: 's', coldMessageCount: 4, hotTailStart: 4, tokensBefore: 1000, tokensAfter: 300, reason: 'auto', collapsedScreenshots: 1, summaryMessage });
  store.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'after compaction' }] });
  store.appendUsage({ inputTokens: 100, outputTokens: 50, cacheReadTokens: 900, cacheWriteTokens: 0 }, 'mock-model', { costUsd: 0.01 });
  const loaded2 = store.load();
  assert.equal(loaded2.messages.length, 4, 'summary + hot tail (2 msgs) + post-compaction message');
  assert.equal(loaded2.messages[0].meta?.kind, 'compaction');
  assert.equal((loaded2.messages[3].content[0] as { text: string }).text, 'after compaction');
  assert.equal(loaded2.compactions.length, 1);
  assert.equal(loaded2.stats.requests, 1);
  assert.ok(Math.abs(loaded2.stats.costUsd - 0.01) < 1e-9);
  assert.equal(loaded2.stats.lastCacheHitRate, 0.9);

  const reopened = SessionStore.open(dir, store.id);
  assert.equal(reopened.id, store.id);
  const list = SessionStore.list(dir);
  assert.equal(list.length, 1);
  assert.equal(list[0].id, store.id);
  assert.equal(list[0].title, 'Fix the login bug please');
  assert.equal(list[0].model, 'mock');
  assert.throws(() => SessionStore.open(dir, '../evil'));
});
