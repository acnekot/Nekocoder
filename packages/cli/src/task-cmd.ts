/**
 * `nekocoder task <subcommand>` — offline task management from the shell.
 *   list · show · diff · comment · resume · merge · reject · clean
 */
import path from 'node:path';
import {
  TaskManager,
  TaskStore,
  formatTaskDetailed,
  formatTaskLine,
  type MergeStrategy,
  type NekoConfig,
  type TaskInfo,
} from '@nekocoder/core';

export interface TaskCmdIO {
  write(s: string): unknown;
}

export interface TaskCmdContext {
  cwd: string;
  config: NekoConfig;
  stdout: TaskCmdIO;
  stderr: TaskCmdIO;
}

interface FlagSpec {
  bools?: string[];
  values?: string[];
}

interface ParsedCmd {
  bools: Set<string>;
  values: Map<string, string>;
  positionals: string[];
  errors: string[];
}

function parseCmdArgs(argv: string[], spec: FlagSpec): ParsedCmd {
  const bools = new Set<string>();
  const values = new Map<string, string>();
  const positionals: string[] = [];
  const errors: string[] = [];
  const boolSet = new Set(spec.bools ?? []);
  const valueSet = new Set(spec.values ?? []);
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    if (a === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!a.startsWith('--')) {
      positionals.push(a);
      continue;
    }
    let inline: string | undefined;
    const eq = a.indexOf('=');
    if (eq > 0) {
      inline = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    const name = a.slice(2);
    if (boolSet.has(name)) {
      if (inline !== undefined) errors.push(`Option --${name} does not take a value.`);
      else bools.add(name);
    } else if (valueSet.has(name)) {
      let v = inline;
      if (v === undefined) {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          v = next;
          i++;
        }
      }
      if (v === undefined || v === '') errors.push(`Option --${name} requires a value.`);
      else values.set(name, v);
    } else {
      errors.push(`Unknown option: --${name}`);
    }
  }
  return { bools, values, positionals, errors };
}

export function taskHelpText(): string {
  return [
    '用法: nekocoder task <子命令> [参数]',
    '',
    '子命令:',
    '  list [--json]                                     列出当前仓库的委派任务',
    '  show <id> [--json]                                查看任务详情（状态/文件/费用/报告/评论）',
    '  diff <id> [--round N] [--inter]                   查看累计 diff / 第 N 轮 diff / 轮间 interdiff',
    '  comment <id> --file F --line L [--hunk H] "内容"   添加审阅评论',
    '  resume <id> [说明] [--yolo]                       按未解决评论/被拒绝的 hunk 请求修改，或恢复中断任务',
    '  merge <id> [--strategy apply|apply-commit|merge|squash]  将任务合并到主工作区',
    '  reject <id> [--reason 原因]                       拒绝任务并清理它的 worktree',
    '  clean                                             清理已结束任务的 worktree 与过期记录',
    '',
    '不带子命令或 --help 显示本帮助。',
  ].join('\n');
}

/** Resolve the main workspace for a task (so tasks created from another repo can still be managed). */
function resolveMainCwd(ctx: TaskCmdContext, id?: string): string {
  if (id) {
    const found = TaskStore.find(ctx.config.configDir, id);
    const root = found?.record.meta.repoRoot;
    if (root) return path.resolve(root);
  }
  return path.resolve(ctx.cwd);
}

function makeManager(ctx: TaskCmdContext, mainCwd: string, extra: Partial<ConstructorParameters<typeof TaskManager>[0]> = {}): TaskManager {
  return new TaskManager({
    config: ctx.config,
    configDir: ctx.config.configDir,
    mainCwd,
    ...extra,
  });
}

export async function runTaskCommand(argv: string[], ctx: TaskCmdContext): Promise<number> {
  const out = (s: string): void => {
    ctx.stdout.write(s.endsWith('\n') ? s : `${s}\n`);
  };
  const err = (s: string): void => {
    ctx.stderr.write(s.endsWith('\n') ? s : `${s}\n`);
  };
  const sub = argv[0];
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    out(taskHelpText());
    return 0;
  }
  const rest = argv.slice(1);

  // ── list ──
  if (sub === 'list') {
    const p = parseCmdArgs(rest, { bools: ['json', 'help'] });
    if (p.errors.length) {
      for (const e of p.errors) err(`错误: ${e}`);
      return 2;
    }
    if (p.bools.has('help')) return runTaskCommand(['help'], ctx);
    if (p.positionals.length) {
      err(`错误: task list 不接受额外参数: ${p.positionals.join(' ')}`);
      return 2;
    }
    const mgr = makeManager(ctx, resolveMainCwd(ctx));
    try {
      await mgr.loadOffline();
      const infos = mgr.list();
      if (p.bools.has('json')) {
        out(JSON.stringify(infos));
      } else if (!infos.length) {
        out('（当前仓库没有委派任务）');
      } else {
        for (const info of infos) out(formatTaskLine(info));
      }
      return 0;
    } finally {
      mgr.dispose();
    }
  }

  // ── show ──
  if (sub === 'show') {
    const p = parseCmdArgs(rest, { bools: ['json', 'help'] });
    if (p.errors.length) {
      for (const e of p.errors) err(`错误: ${e}`);
      return 2;
    }
    if (p.bools.has('help')) return runTaskCommand(['help'], ctx);
    const id = p.positionals[0];
    if (!id) {
      err('错误: 用法: nekocoder task show <id> [--json]');
      return 2;
    }
    const mgr = makeManager(ctx, resolveMainCwd(ctx, id));
    try {
      await mgr.loadOffline();
      let info: TaskInfo;
      try {
        info = mgr.getInfo(id);
      } catch (e) {
        err(`错误: ${(e as Error).message}`);
        return 1;
      }
      const rec = TaskStore.find(ctx.config.configDir, id)?.record;
      if (p.bools.has('json')) {
        const lastReport = rec?.reports[rec.reports.length - 1] ?? null;
        out(
          JSON.stringify({
            task: info,
            report: lastReport ? { round: lastReport.round, report: lastReport.report } : null,
            comments: rec?.comments ?? [],
            questions: rec?.questions ?? [],
            merges: rec?.merges ?? [],
            staleFiles: rec?.staleFiles ?? [],
          }),
        );
        return 0;
      }
      const lines = [formatTaskDetailed(info)];
      if (rec) {
        const lastReport = rec.reports[rec.reports.length - 1];
        if (lastReport) {
          lines.push(`  report (round ${lastReport.round}): ${lastReport.report.summary}`);
          for (const t of lastReport.report.tests) lines.push(`    test [${t.result}] ${t.command}${t.note ? ` (${t.note})` : ''}`);
          for (const q of lastReport.report.openQuestions) lines.push(`    question: ${q}`);
          for (const r of lastReport.report.risks) lines.push(`    risk: ${r}`);
        }
        for (const c of rec.comments) {
          lines.push(`  comment ${c.id}${c.outdated ? ' (outdated)' : ''} · r${c.round} · ${c.by}${c.file ? ` · ${c.file}${c.line !== undefined ? `:${c.line}` : ''}` : ''}: ${c.body}`);
        }
        if (rec.meta.mode === 'edit' && rec.decisions.length) {
          const d = rec.decisions[rec.decisions.length - 1];
          lines.push(`  decision: ${d.accepted.length} accepted, ${d.rejected.length} rejected`);
        }
      }
      for (const l of lines) out(l);
      return 0;
    } finally {
      mgr.dispose();
    }
  }

  // ── diff ──
  if (sub === 'diff') {
    const p = parseCmdArgs(rest, { bools: ['inter', 'help'], values: ['round'] });
    if (p.errors.length) {
      for (const e of p.errors) err(`错误: ${e}`);
      return 2;
    }
    if (p.bools.has('help')) return runTaskCommand(['help'], ctx);
    const id = p.positionals[0];
    if (!id) {
      err('错误: 用法: nekocoder task diff <id> [--round N] [--inter]');
      return 2;
    }
    let round: number | undefined;
    const roundRaw = p.values.get('round');
    if (roundRaw !== undefined) {
      round = Number(roundRaw);
      if (!Number.isInteger(round) || round < 1) {
        err(`错误: --round 需要正整数，收到: ${roundRaw}`);
        return 2;
      }
    }
    const mgr = makeManager(ctx, resolveMainCwd(ctx, id));
    try {
      await mgr.loadOffline();
      try {
        mgr.getInfo(id);
      } catch (e) {
        err(`错误: ${(e as Error).message}`);
        return 1;
      }
      const res = await mgr.getDiff(id, { ...(round !== undefined ? { round } : {}), interdiff: p.bools.has('inter') });
      if (res.error) {
        err(`错误: ${res.error}`);
        return 1;
      }
      if (!res.patch.trim()) {
        out('（没有 diff）');
      } else {
        ctx.stdout.write(res.patch.endsWith('\n') ? res.patch : `${res.patch}\n`);
      }
      return 0;
    } finally {
      mgr.dispose();
    }
  }

  // ── comment ──
  if (sub === 'comment') {
    const p = parseCmdArgs(rest, { bools: ['help'], values: ['file', 'line', 'hunk'] });
    if (p.errors.length) {
      for (const e of p.errors) err(`错误: ${e}`);
      return 2;
    }
    if (p.bools.has('help')) return runTaskCommand(['help'], ctx);
    const id = p.positionals[0];
    const body = p.positionals.slice(1).join(' ').trim();
    if (!id || !body) {
      err('错误: 用法: nekocoder task comment <id> --file F --line L "评论内容"');
      return 2;
    }
    let line: number | undefined;
    const lineRaw = p.values.get('line');
    if (lineRaw !== undefined) {
      line = Number(lineRaw);
      if (!Number.isInteger(line) || line < 1) {
        err(`错误: --line 需要正整数，收到: ${lineRaw}`);
        return 2;
      }
    }
    const mgr = makeManager(ctx, resolveMainCwd(ctx, id));
    try {
      await mgr.loadOffline();
      const msg = await mgr.addComment(id, {
        body,
        ...(p.values.get('file') !== undefined ? { file: p.values.get('file') as string } : {}),
        ...(line !== undefined ? { line } : {}),
        ...(p.values.get('hunk') !== undefined ? { hunk: p.values.get('hunk') as string } : {}),
      });
      out(msg);
      return 0;
    } catch (e) {
      err(`错误: ${(e as Error)?.message ?? String(e)}`);
      return 1;
    } finally {
      mgr.dispose();
    }
  }

  // ── resume ──
  if (sub === 'resume') {
    const p = parseCmdArgs(rest, { bools: ['help', 'yolo', 'json'], values: [] });
    if (p.errors.length) {
      for (const e of p.errors) err(`错误: ${e}`);
      return 2;
    }
    if (p.bools.has('help')) return runTaskCommand(['help'], ctx);
    const id = p.positionals[0];
    if (!id) {
      err('错误: 用法: nekocoder task resume <id> [说明] [--yolo]');
      return 2;
    }
    const note = p.positionals.slice(1).join(' ').trim();
    const yolo = p.bools.has('yolo');
    const json = p.bools.has('json');
    const mainCwd = resolveMainCwd(ctx, id);
    const quiet = json;
    const mgr = makeManager(ctx, mainCwd, {
      nonInteractive: !yolo,
      autoApproveAll: yolo ? true : undefined,
      ...(quiet
        ? {}
        : {
            emit: (ev) => {
              if (ev.type === 'task_update') {
                const extra = ev.summary ? ` · ${ev.summary}` : '';
                err(`[task ${ev.taskId}] ${ev.state}${extra}`);
              } else if (ev.type === 'task_event' && ev.event.type === 'tool_end') {
                err(`  ${ev.event.ok ? '✓' : '✗'} [${ev.event.name}] ${ev.event.summary}`);
              }
            },
          }),
    });
    try {
      await mgr.loadOffline();
      let info: TaskInfo;
      try {
        info = mgr.getInfo(id);
      } catch (e) {
        err(`错误: ${(e as Error).message}`);
        return 1;
      }
      const state = info.state;
      if (state === 'review' || state === 'conflicted') {
        const text = await mgr.requestChanges(id, note ? { general: [note] } : {});
        if (!json) out(text);
      } else if (state === 'interrupted' || state === 'failed' || state === 'queued' || state === 'blocked') {
        const text = await mgr.messageTask(id, note || '请继续完成剩余工作，完成后调用 task_report 提交报告。');
        if (!json) out(text);
      } else if (state === 'running') {
        err(`任务 ${id} 正在运行；请等待它结束，或用 nekocoder task show ${id} 查看进度。`);
        return 1;
      } else {
        err(`任务 ${id} 已结束（${state}），无法恢复。`);
        return 1;
      }
      const timeoutMin = ctx.config.tasks?.defaults?.timeoutMin ?? 60;
      const res = await mgr.wait({ id }, Math.max(30_000, timeoutMin * 60_000 + 15_000));
      if (res.timedOut) {
        await mgr.cancelTask(id);
        err(`任务 ${id} 等待超时，已取消。`);
        return 1;
      }
      const final = res.tasks[0] ?? mgr.getInfo(id);
      if (json) {
        out(JSON.stringify({ task: final }));
      } else {
        out(formatTaskLine(final));
      }
      if (final.state === 'failed' || final.state === 'conflicted') return 3;
      return 0;
    } catch (e) {
      err(`错误: ${(e as Error)?.message ?? String(e)}`);
      return 1;
    } finally {
      mgr.dispose();
    }
  }

  // ── merge ──
  if (sub === 'merge') {
    const p = parseCmdArgs(rest, { bools: ['help'], values: ['strategy'] });
    if (p.errors.length) {
      for (const e of p.errors) err(`错误: ${e}`);
      return 2;
    }
    if (p.bools.has('help')) return runTaskCommand(['help'], ctx);
    const id = p.positionals[0];
    if (!id) {
      err('错误: 用法: nekocoder task merge <id> [--strategy apply|apply-commit|merge|squash]');
      return 2;
    }
    const strategyRaw = p.values.get('strategy');
    if (strategyRaw !== undefined && !['apply', 'apply-commit', 'merge', 'squash'].includes(strategyRaw)) {
      err(`错误: --strategy 只能是 apply | apply-commit | merge | squash，收到: ${strategyRaw}`);
      return 2;
    }
    const mgr = makeManager(ctx, resolveMainCwd(ctx, id));
    try {
      await mgr.loadOffline();
      const res = await mgr.mergeTask(id, strategyRaw ? { strategy: strategyRaw as MergeStrategy } : {});
      if (res.ok) {
        out(`已合并 ${id} → merged${res.files && res.files.length ? `（${res.files.length} 个文件: ${res.files.join(', ')}）` : ''}`);
        return 0;
      }
      if (res.conflicted) {
        const files = res.conflictFiles ?? [];
        err(`任务 ${id} 与主工作区冲突，未修改主工作区（状态: conflicted）${files.length ? `: ${files.join(', ')}` : ''}`);
        if (res.error) err(`  ${res.error}`);
        return 3;
      }
      err(`错误: ${res.error ?? `无法合并任务 ${id}（状态: ${res.state}）`}`);
      return 1;
    } catch (e) {
      err(`错误: ${(e as Error)?.message ?? String(e)}`);
      return 1;
    } finally {
      mgr.dispose();
    }
  }

  // ── reject ──
  if (sub === 'reject') {
    const p = parseCmdArgs(rest, { bools: ['help'], values: ['reason'] });
    if (p.errors.length) {
      for (const e of p.errors) err(`错误: ${e}`);
      return 2;
    }
    if (p.bools.has('help')) return runTaskCommand(['help'], ctx);
    const id = p.positionals[0];
    if (!id) {
      err('错误: 用法: nekocoder task reject <id> [--reason 原因]');
      return 2;
    }
    const reason = p.values.get('reason') ?? p.positionals.slice(1).join(' ').trim() ?? '';
    const mgr = makeManager(ctx, resolveMainCwd(ctx, id));
    try {
      await mgr.loadOffline();
      const text = await mgr.rejectTask(id, reason || undefined);
      out(text);
      return 0;
    } catch (e) {
      err(`错误: ${(e as Error)?.message ?? String(e)}`);
      return 1;
    } finally {
      mgr.dispose();
    }
  }

  // ── clean ──
  if (sub === 'clean') {
    const p = parseCmdArgs(rest, { bools: ['help'] });
    if (p.errors.length) {
      for (const e of p.errors) err(`错误: ${e}`);
      return 2;
    }
    if (p.bools.has('help')) return runTaskCommand(['help'], ctx);
    const mgr = makeManager(ctx, resolveMainCwd(ctx));
    try {
      await mgr.loadOffline();
      const text = await mgr.clean();
      out(text);
      return 0;
    } catch (e) {
      err(`错误: ${(e as Error)?.message ?? String(e)}`);
      return 1;
    } finally {
      mgr.dispose();
    }
  }

  err(`错误: 未知 task 子命令: ${sub}`);
  err('运行 nekocoder task --help 查看用法。');
  return 2;
}
