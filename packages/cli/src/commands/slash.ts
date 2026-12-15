/**
 * Built-in slash command definitions, parsing and completion.
 */
import { NEKOCODER_VERSION } from '@nekocoder/core';

export interface SlashCommand {
  name: string;
  argsHint?: string;
  description: string;
}

export const SLASH_COMMANDS: SlashCommand[] = [
  { name: 'plan', description: '切换只读规划模式（屏蔽写/危险命令，先输出方案再动手）' },
  { name: 'gui', argsHint: 'on | off', description: '动态开启或关闭 Windows Computer Use 工具集（默认关闭，按需激活）' },
  { name: 'compact', argsHint: '[焦点]', description: '手动触发一次上下文压缩（可附带保留重点）' },
  { name: 'model', argsHint: '[name]', description: '查看或切换当前模型' },
  { name: 'resume', description: '浏览并恢复 ~/.nekocoder/sessions/ 中的历史会话' },
  { name: 'cost', description: '展示本会话 Input / Output / Cache Hit Token 与估算费用（含各任务明细）' },
  { name: 'clear', description: '清空当前上下文开启新会话' },
  { name: 'tasks', description: '打开任务面板（Ctrl+T）' },
  { name: 'task', argsHint: '<id> | new <标题> | cancel <id> | retry <id> | clean', description: '委派任务：打开实时视图 / 新建 / 取消 / 重试 / 清理' },
  { name: 'review', argsHint: '[id]', description: '打开任务审阅界面（默认最早待审阅的任务，Ctrl+R）' },
  { name: 'merge', argsHint: '<id>', description: '不进入审阅界面直接合并任务（先预演，冲突不改主工作区）' },
  { name: 'reject', argsHint: '<id>', description: '拒绝任务并清理它的 worktree' },
  { name: 'swarm', argsHint: '<目标>', description: '启动蜂群：主 agent 先用 swarm_plan 出计划，再由你确认' },
  { name: 'board', description: '查看蜂群共享黑板和消息流（Ctrl+B）' },
  { name: 'help', description: '查看快捷键与命令说明' },
];

export interface ParsedSlash {
  /** lower-cased command name without the leading slash */
  name: string;
  /** whitespace-split arguments */
  args: string[];
  /** raw text after the command */
  argText: string;
  raw: string;
  known: boolean;
}

export function isSlashCommand(input: string): boolean {
  return /^\/[a-zA-Z][a-zA-Z0-9_-]*(\s|$)/.test(input.trim());
}

export function parseSlash(input: string): ParsedSlash | null {
  const raw = input.trim();
  if (!raw.startsWith('/')) return null;
  const m = /^\/([a-zA-Z][a-zA-Z0-9_-]*)\s*([\s\S]*)$/.exec(raw);
  if (!m) return null;
  const name = m[1].toLowerCase();
  const argText = m[2].trim();
  const args = argText ? argText.split(/\s+/) : [];
  return { name, args, argText, raw, known: SLASH_COMMANDS.some((c) => c.name === name) };
}

/** Commands matching the partial input (input must start with '/'); empty when no match. */
export function matchSlashCommands(input: string): SlashCommand[] {
  if (!input.startsWith('/')) return [];
  const body = input.slice(1);
  if (body.includes(' ')) return [];
  const q = body.toLowerCase();
  return SLASH_COMMANDS.filter((c) => c.name.startsWith(q));
}

/** Completion candidates formatted as "/name " lines. */
export function completeSlash(input: string): string[] {
  return matchSlashCommands(input).map((c) => `/${c.name}${c.argsHint ? ' ' : ' '}`);
}

export function formatSlashUsage(c: SlashCommand): string {
  return `/${c.name}${c.argsHint ? ` ${c.argsHint}` : ''}`;
}

export function helpLines(): string[] {
  const lines: string[] = [];
  lines.push(`nekocoder v${NEKOCODER_VERSION} — 快捷键与命令`);
  lines.push('');
  lines.push('快捷键:');
  lines.push('  Enter            发送输入');
  lines.push('  Esc              中断当前生成 / 关闭弹层；中断后输入的内容会排入下一轮纠偏');
  lines.push('  Shift+Tab        切换模式: NORMAL → AUTO-EDIT → PLAN → NORMAL');
  lines.push('  ↑ / ↓            浏览输入历史');
  lines.push('  Ctrl+C           有输入时清空输入；空输入时连按两次退出');
  lines.push('  PageUp/PageDown  翻页滚动对话（鼠标滚轮 / Shift+↑↓ / Ctrl+↑↓ 也可滚动）');
  lines.push('  Ctrl+L           重绘屏幕；Shift+拖拽 可在鼠标模式下选择复制文本');
  lines.push('  /                打开斜杠命令补全');
  lines.push('');
  lines.push('任务快捷键:');
  lines.push('  Ctrl+T           打开 / 关闭任务面板');
  lines.push('  Ctrl+R           审阅当前或最早一个待审阅任务');
  lines.push('  Ctrl+B           蜂群黑板与消息流');
  lines.push('  Ctrl+Y           处理下一条任务审批（y 本次 / t 本任务 / a 本会话 / n 拒绝 / e 意见）');
  lines.push('  Ctrl+X           取消当前查看的任务（需确认）');
  lines.push('  Alt+1…Alt+9      直接跳到第 N 个任务');
  lines.push('  审阅视图: j/k 上下 hunk（或文件）· n/p 切文件 · Tab 切换焦点 · a 接受 · x 拒绝 · c 评论 · s 保存决定 · r 要求修改 · m 合并 · i 本轮 interdiff · Esc 返回');
  lines.push('');
  lines.push('内置命令:');
  for (const c of SLASH_COMMANDS) {
    lines.push(`  ${formatSlashUsage(c).padEnd(16)} ${c.description}`);
  }
  return lines;
}
