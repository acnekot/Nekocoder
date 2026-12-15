/**
 * Headless single-task runner (`nekocoder -p "<task>"`).
 * Streams plain text to stdout, tool events as one-line cards, diagnostics to stderr.
 */
import { AgentLoop, formatTokens } from '@nekocoder/core';
import type { AgentEvent, NekoConfig } from '@nekocoder/core';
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

export async function runHeadless(opts: HeadlessOptions): Promise<number> {
  const out = opts.stdout ?? process.stdout;
  const err = opts.stderr ?? process.stderr;
  const th = opts.theme ?? defaultTheme(out);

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

  const emit = (ev: AgentEvent): void => {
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
  if (!atLineStart) outText('\n');
  try {
    await loop.dispose();
  } catch {
    // ignore
  }
  if (stopReason === 'aborted') return 130;
  if (stopReason === 'end_turn' || stopReason === 'max_tokens' || stopReason === 'stop_sequence') return 0;
  return 1;
}
