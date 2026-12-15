/**
 * Headless single-task runner (`nekocoder -p "<task>"`).
 * Streams plain text to stdout, tool events as one-line cards, diagnostics to stderr.
 * With `--tasks` / `--swarm` the main agent can delegate work and the runner waits
 * for background tasks, optionally auto-merges them and reports exit code 3 when
 * the main turn succeeded but some task failed or conflicted.
 */
import { AgentLoop, TaskManager, formatTokens, type AgentEvent, type Message, type NekoConfig } from '@nekocoder/core';
import { type Theme, defaultTheme } from './theme.ts';
import type { CliArgs } from './args.ts';
import { formatDuration } from './tui/app-tui.ts';

export interface HeadlessOptions {
  prompt: string;
  cwd: string;
  config: NekoConfig;
  args: CliArgs;
  theme?: Theme;
  stdout?: NodeJS.WriteStream;
  stderr?: NodeJS.WriteStream;
  stdin?: NodeJS.ReadStream;
}

function extractMessageText(message: Message): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
      continue;
    }
    if (block && typeof block === 'object') {
      const b = block as { type?: string; text?: unknown };
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    }
  }
  return parts.join('');
}

function streamRecord(ev: AgentEvent): Record<string, unknown> {
  if (ev.type === 'task_event') {
    const inner = { ...(ev.event as unknown as Record<string, unknown>) };
    // Never dump base64 screenshots into an NDJSON stream.
    delete inner.images;
    return { ...inner, taskId: ev.taskId };
  }
  const rec = { ...(ev as unknown as Record<string, unknown>) };
  delete rec.images;
  return rec;
}

export async function runHeadless(opts: HeadlessOptions): Promise<number> {
  const out = opts.stdout ?? process.stdout;
  const err = opts.stderr ?? process.stderr;
  const th = opts.theme ?? defaultTheme(out);
  const format = opts.args.outputFormat;
  const jsonMode = format !== 'text';

  let atLineStart = true;
  const outText = (s: string): void => {
    if (!s) return;
    out.write(s);
    atLineStart = s.endsWith('\n');
  };
  const outLine = (s = ''): void => {
    if (!atLineStart) out.write('\n');
    out.write(`${s}\n`);
    atLineStart = true;
  };
  const errLine = (s: string): void => {
    err.write(`${s}\n`);
  };

  let lastAssistantText = '';
  let mgr: TaskManager | undefined;

  const emit = (ev: AgentEvent): void => {
    if (ev.type === 'assistant_message') {
      const text = extractMessageText(ev.message);
      if (text.trim()) lastAssistantText = text;
    }
    if (jsonMode) {
      if (format === 'stream-json') out.write(`${JSON.stringify(streamRecord(ev))}\n`);
      return;
    }
    switch (ev.type) {
      case 'text_delta':
        outText(ev.text);
        break;
      case 'tool_end': {
        const dur = formatDuration(ev.durationMs);
        const mark = ev.ok ? th.green('✓') : th.red('✗');
        outLine(`${th.cyan('▸')} ${th.bold(`[${ev.name}]`)} ${ev.summary} ${th.gray('···')} ${dur} ${mark}`);
        if (!ev.ok && ev.resultText) {
          const first = ev.resultText.split(/\r?\n/).find((l) => l.trim() !== '') ?? '';
          errLine(th.red(`  ⎿ ${first.slice(0, 300)}`));
        }
        break;
      }
      case 'compaction_start':
        outLine(th.brightMagenta(`↻ 正在压缩上下文 (${ev.reason})…`));
        break;
      case 'compaction_end':
        outLine(th.brightMagenta(`↻ 上下文压缩完成 (${ev.reason}): ${formatTokens(ev.tokensBefore)} → ${formatTokens(ev.tokensAfter)} tokens`));
        break;
      case 'notice':
        if (ev.text.startsWith('Compaction ')) break;
        errLine(th.dim(`· ${ev.text}`));
        break;
      case 'error':
        errLine(th.red(`✗ ${ev.error}`));
        break;
      case 'gui_interrupt':
        errLine(th.yellow(`⚠ 检测到真人操作: ${ev.reason}`));
        break;
      case 'turn_end':
        if (ev.aborted) errLine(th.yellow('已中断'));
        break;
      case 'task_update': {
        const extra = ev.summary ? ` · ${ev.summary}` : '';
        errLine(th.dim(`· [task ${ev.taskId}] ${ev.state}${ev.title ? ` · ${ev.title}` : ''}${extra}`));
        break;
      }
      default:
        break;
    }
  };

  const { loop } = await AgentLoop.fromConfig({
    cwd: opts.cwd,
    config: opts.config,
    emit,
    nonInteractive: !opts.args.yolo,
    autoApproveAll: opts.args.yolo ? true : undefined,
    ...(opts.args.resume ? { resume: true } : {}),
    ...(opts.args.resumeId ? { sessionId: opts.args.resumeId } : {}),
    ...(opts.args.model ? { modelAlias: opts.args.model } : {}),
    ...(opts.args.gui ? { guiEnabled: true } : {}),
    ...(opts.args.plan ? { mode: 'plan' as const } : {}),
  });

  const tasksEnabled = opts.args.tasks || opts.args.swarm !== false;
  if (tasksEnabled) {
    mgr = new TaskManager({
      config: opts.config,
      configDir: opts.config.configDir,
      mainCwd: opts.cwd,
      gateway: loop.gateway,
      modelAlias: opts.args.model ?? opts.config.defaultModel,
      sessionId: loop.sessionId,
      emit,
      nonInteractive: !opts.args.yolo,
      autoApproveAll: opts.args.yolo ? true : undefined,
      writeMainSessionEvent: (name, data) => {
        loop.session.append({ type: 'event', ts: Date.now(), name, data });
      },
      onTaskUsage: (taskId, usage, costUsd) => {
        loop.recordChildUsage(usage, costUsd, taskId);
      },
      autoApproveSwarm: opts.args.swarm === true,
      confirmSwarmPlan:
        opts.args.swarm === 'plan-only'
          ? async (plan) => {
              errLine(mgr ? mgr.formatSwarmPlan(plan) : '');
              errLine('(plan-only：只输出蜂群计划，未创建任何任务)');
              return false;
            }
          : undefined,
    });
    loop.setTaskApi(mgr.mainToolApi());
    loop.taskUpdatesProvider = () => mgr?.takeUpdatesText() ?? null;
    loop.taskCostProvider = () => mgr?.taskCostLines() ?? [];
    loop.tasksEnabled = true;
    await mgr.recover();
  }

  const onSigint = (): void => {
    try {
      loop.abort();
    } catch {
      // ignore
    }
  };
  process.once('SIGINT', onSigint);
  let stopReason = 'end_turn';
  try {
    stopReason = await loop.submit(opts.prompt);
  } catch (e) {
    errLine(th.red(`✗ ${(e as Error)?.message ?? String(e)}`));
    stopReason = 'error';
  } finally {
    process.off('SIGINT', onSigint);
  }

  let tasksTimedOut = false;
  const mainOk = stopReason === 'end_turn' || stopReason === 'max_tokens' || stopReason === 'stop_sequence';
  if (mgr && mainOk && stopReason !== 'aborted') {
    const timeoutMin = opts.config.tasks?.defaults?.timeoutMin ?? 60;
    const waitMs = Math.max(30_000, timeoutMin * 60_000 + 15_000);
    if (!jsonMode && mgr.counts().total > 0) errLine(th.dim('… 等待后台任务完成'));
    const waited = await mgr.wait({}, waitMs);
    tasksTimedOut = waited.timedOut;

    const policy = opts.args.merge ?? 'never';
    if (policy !== 'never') {
      for (const info of mgr.list()) {
        if (info.mode !== 'edit') continue;
        if (info.state !== 'review' && !(policy === 'all' && info.state === 'conflicted')) continue;
        if (info.verify?.result === 'fail') {
          if (!jsonMode) errLine(th.yellow(`⏭ 跳过 ${info.id}：verify 失败`));
          continue;
        }
        if (policy === 'clean') {
          const pre = await mgr.mergeTask(info.id, { dryRun: true });
          if (!pre.ok) {
            if (!jsonMode) errLine(th.yellow(`⏭ 跳过 ${info.id}：合并预演不干净${pre.conflictFiles?.length ? ` (${pre.conflictFiles.join(', ')})` : ''}`));
            continue;
          }
        }
        const res = await mgr.mergeTask(info.id);
        if (!jsonMode) {
          if (res.ok) errLine(th.green(`✓ 已自动合并 ${info.id} (${res.files?.length ?? 0} 个文件)`));
          else if (res.conflicted) errLine(th.yellow(`✗ ${info.id} 合并冲突：${(res.conflictFiles ?? []).join(', ') || res.error || ''}`));
          else errLine(th.yellow(`✗ ${info.id} 未合并：${res.error ?? res.state}`));
        }
      }
    }
  }

  if (!jsonMode && !atLineStart) outText('\n');

  // Final structured result line (json / stream-json): {result, sessionId, usage, costUsd, tasks[]}.
  if (jsonMode) {
    const summary = loop.getCostSummary();
    const taskUsage = summary.tasks?.usage ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const mainCost = Object.values(summary.byModel).reduce((a, b) => a + b.costUsd, 0);
    const taskCost = summary.tasks?.costUsd ?? 0;
    const payload = {
      type: 'result',
      result: lastAssistantText,
      sessionId: loop.sessionId,
      usage: {
        inputTokens: summary.stats.inputTokens + taskUsage.inputTokens,
        outputTokens: summary.stats.outputTokens + taskUsage.outputTokens,
        cacheReadTokens: summary.stats.cacheReadTokens + taskUsage.cacheReadTokens,
        cacheWriteTokens: summary.stats.cacheWriteTokens + taskUsage.cacheWriteTokens,
      },
      costUsd: mainCost + taskCost,
      tasks: mgr ? mgr.list() : [],
      stopReason,
    };
    out.write(`${JSON.stringify(payload)}\n`);
  }

  const anyTaskFailed = mgr ? mgr.list().some((t) => t.state === 'failed' || t.state === 'conflicted') : false;
  try {
    mgr?.dispose();
  } catch {
    // ignore
  }
  try {
    await loop.dispose();
  } catch {
    // ignore
  }
  if (stopReason === 'aborted') return 130;
  if (!mainOk) return 1;
  if (anyTaskFailed || tasksTimedOut) return 3;
  return 0;
}
