/**
 * CLI argument parsing.
 *   nekocoder                     interactive TUI
 *   nekocoder -p "task"           headless single task
 *   nekocoder --resume [id]       resume a session
 *   nekocoder --gui | --plan      enable Computer Use / start in read-only plan mode
 */
import { NEKOCODER_VERSION } from '@nekocoder/core';

export type MergePolicy = 'never' | 'clean' | 'all';
export type OutputFormat = 'text' | 'json' | 'stream-json';

export interface CliArgs {
  help: boolean;
  version: boolean;
  /** headless prompt; `true` means read from stdin */
  print?: string | true;
  resume: boolean;
  resumeId?: string;
  gui: boolean;
  plan: boolean;
  model?: string;
  yolo: boolean;
  cwd: string;
  noColor: boolean;
  /** enable the task delegation tools (headless); always on in the TUI */
  tasks: boolean;
  /** headless auto-merge policy after tasks finish (default: never) */
  merge?: MergePolicy;
  /** `true` = auto-approve swarm plans; 'plan-only' = show the plan without creating tasks */
  swarm: boolean | 'plan-only';
  outputFormat: OutputFormat;
  positional: string[];
  errors: string[];
}

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    help: false,
    version: false,
    resume: false,
    gui: false,
    plan: false,
    yolo: false,
    cwd: process.cwd(),
    noColor: false,
    tasks: false,
    swarm: false,
    outputFormat: 'text',
    positional: [],
    errors: [],
  };
  const takeValue = (i: number, flag: string): { value?: string; next: number } => {
    const v = argv[i + 1];
    if (v === undefined || (v.startsWith('-') && v !== '-')) {
      args.errors.push(`Option ${flag} requires a value.`);
      return { next: i };
    }
    return { value: v, next: i + 1 };
  };
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    if (a === '--') {
      args.positional.push(...argv.slice(i + 1));
      break;
    }
    if (!a.startsWith('-') || a === '-') {
      args.positional.push(a);
      continue;
    }
    // support --flag=value
    let inlineValue: string | undefined;
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq > 0) {
      inlineValue = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    switch (a) {
      case '-h':
      case '--help':
        args.help = true;
        break;
      case '-v':
      case '--version':
        args.version = true;
        break;
      case '-p':
      case '--print': {
        if (inlineValue !== undefined) {
          args.print = inlineValue === '-' ? true : inlineValue;
        } else {
          const next = argv[i + 1];
          if (next !== undefined && (next === '-' || !next.startsWith('-'))) {
            args.print = next === '-' ? true : next;
            i++;
          } else {
            args.print = true;
          }
        }
        break;
      }
      case '--resume': {
        if (inlineValue !== undefined) {
          args.resume = true;
          if (inlineValue && inlineValue !== 'latest') args.resumeId = inlineValue;
        } else {
          args.resume = true;
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith('-')) {
            args.resumeId = next;
            i++;
          }
        }
        break;
      }
      case '--gui':
        args.gui = true;
        break;
      case '--plan':
        args.plan = true;
        break;
      case '-y':
      case '--yolo':
      case '--yes':
        args.yolo = true;
        break;
      case '-m':
      case '--model': {
        if (inlineValue !== undefined) args.model = inlineValue;
        else {
          const r = takeValue(i, a);
          if (r.value !== undefined) args.model = r.value;
          i = r.next;
        }
        break;
      }
      case '--cwd': {
        if (inlineValue !== undefined) args.cwd = inlineValue;
        else {
          const r = takeValue(i, a);
          if (r.value !== undefined) args.cwd = r.value;
          i = r.next;
        }
        break;
      }
      case '--no-color':
        args.noColor = true;
        break;
      case '--tasks':
        args.tasks = true;
        break;
      case '--merge': {
        let v = inlineValue;
        if (v === undefined) {
          const next = argv[i + 1];
          if (next === 'never' || next === 'clean' || next === 'all') {
            v = next;
            i++;
          }
        }
        if (v !== 'never' && v !== 'clean' && v !== 'all') {
          args.errors.push('Option --merge requires a value: never | clean | all.');
        } else {
          args.merge = v;
        }
        break;
      }
      case '--swarm': {
        if (inlineValue === undefined || inlineValue === '') args.swarm = true;
        else if (inlineValue === 'plan-only') args.swarm = 'plan-only';
        else args.errors.push('Option --swarm only accepts the value: plan-only.');
        break;
      }
      case '--output-format': {
        let v = inlineValue;
        if (v === undefined) {
          const r = takeValue(i, a);
          if (r.value !== undefined) v = r.value;
          i = r.next;
        }
        if (v === 'text' || v === 'json' || v === 'stream-json') args.outputFormat = v;
        else args.errors.push('Option --output-format requires a value: text | json | stream-json.');
        break;
      }
      default:
        args.errors.push(`Unknown option: ${a}`);
    }
  }
  if (args.merge === 'all' && !args.yolo) {
    args.errors.push('Option --merge=all requires --yolo (it merges every review task unconditionally).');
  }
  return args;
}

export function helpText(): string {
  const lines = [
    `nekocoder v${NEKOCODER_VERSION} — Agentic Coding Harness CLI for Windows (400k KV-cache friendly context engine + Computer Use)`,
    '',
    'Usage:',
    '  nekocoder                         启动交互式 TUI（默认当前目录为工作区）',
    '  nekocoder -p "<prompt>"           非交互单次任务模式（Headless / 脚本集成）',
    '  nekocoder --resume [id]           选择并恢复历史会话',
    '  nekocoder --gui                   启动时直接激活 Windows Computer Use 工具集',
    '  nekocoder --plan                  以只读规划模式启动',
    '  nekocoder task <子命令>           任务委派管理（list/show/diff/comment/resume/merge/reject/clean）',
    '',
    'Task 子命令:',
    '  nekocoder task list [--json]                    列出当前仓库的委派任务',
    '  nekocoder task show <id> [--json]               查看任务详情（状态/文件/费用/报告）',
    '  nekocoder task diff <id> [--round N] [--inter]  查看任务 diff（累积 / 第 N 轮 / 轮间 interdiff）',
    '  nekocoder task comment <id> --file F --line L "评论"   添加审阅评论',
    '  nekocoder task resume <id> [说明]               按未解决评论/拒绝的 hunk 请求修改（或恢复中断任务）',
    '  nekocoder task merge <id> [--strategy apply|apply-commit|merge|squash]  合并任务到主工作区',
    '  nekocoder task reject <id>                      拒绝任务并清理 worktree',
    '  nekocoder task clean                            清理已结束任务的 worktree 与过期记录',
    '',
    'Options:',
    '  -p, --print [prompt]    非交互单次任务模式；省略 prompt 或传 "-" 时从 stdin 读取任务',
    '      --resume [id]       恢复最近一次会话，或指定 session id',
    '      --gui               启用 Windows Computer Use 工具（computer_* 5 个原语）',
    '      --plan              以只读规划模式 (PLAN) 启动：屏蔽写入与危险命令',
    '  -m, --model <alias>     使用 config.models 中的模型别名（默认 config.defaultModel）',
    '  -y, --yolo              自动批准所有非阻断操作（跳过审批，谨慎使用）',
    '      --tasks             非交互模式启用任务委派工具（task_create 等）并在结束时等待任务',
    '      --merge <policy>    非交互模式结束后自动合并策略: never(默认) | clean | all（all 需 --yolo）',
    '      --swarm[=plan-only] 自动确认蜂群计划（plan-only 只输出计划不创建任务）',
    '      --output-format <f> 输出格式: text(默认) | json | stream-json（最后一行均为结果 JSON）',
    '      --cwd <dir>         指定工作区目录（默认当前目录）',
    '      --no-color          禁用 ANSI 颜色',
    '  -h, --help              显示本帮助',
    '  -v, --version           显示版本号',
    '',
    '配置目录: ~/.nekocoder（可用环境变量 NEKOCODER_HOME 覆盖）',
    '  config.json · NEKO.md · skills/ · sessions/ · tasks/ · wt/ · bin/win-gui-driver.exe',
    '',
    '交互快捷键: Enter 发送 · Esc 中断当前生成并排队纠偏 · Shift+Tab 切换模式 · ↑/↓ 历史 · / 命令补全 · PageUp/PageDown/滚轮 滚动对话',
    '任务快捷键: Ctrl+T 任务面板 · Ctrl+R 审阅任务 · Ctrl+B 蜂群看板 · Ctrl+Y 处理任务审批 · Alt+1..9 跳转任务 · Ctrl+X 取消正在查看的任务',
    '内置命令:   /plan  /gui on|off  /compact [焦点]  /model [name]  /resume  /cost  /clear  /help',
    '任务命令:   /tasks  /task new <标题>  /task <id>  /review [id]  /merge <id>  /reject <id>  /task cancel <id>  /task retry <id>  /task clean  /swarm <目标>  /board',
  ];
  return lines.join('\n');
}
