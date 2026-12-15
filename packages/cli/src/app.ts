/**
 * CLI entry point wiring: argument parsing → headless runner or interactive TUI.
 */
import fs from 'node:fs';
import path from 'node:path';
import { NEKOCODER_VERSION, ensureConfigDir, loadConfig } from '@nekocoder/core';
import { parseArgs, helpText } from './args.ts';
import { defaultTheme, plainTheme } from './theme.ts';
import { runHeadless } from './headless.ts';
import { runTaskCommand, taskHelpText } from './task-cmd.ts';
import { AppTUI } from './tui/app-tui.ts';

export interface MainIO {
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
  stderr?: NodeJS.WriteStream;
}

async function readAllStdin(stdin: NodeJS.ReadStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function main(argv: string[], io: MainIO = {}): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const stdin = io.stdin ?? process.stdin;

  // `nekocoder task <subcommand>` works offline against the persisted task store.
  if (argv[0] === 'task') {
    if (argv.length === 1 || argv[1] === 'help' || argv[1] === '--help' || argv[1] === '-h') {
      stdout.write(`${taskHelpText()}\n`);
      return 0;
    }
    try {
      ensureConfigDir();
      const config = loadConfig();
      return await runTaskCommand(argv.slice(1), { cwd: process.cwd(), config, stdout, stderr });
    } catch (e) {
      stderr.write(`错误: ${(e as Error)?.message ?? String(e)}\n`);
      return 1;
    }
  }

  const args = parseArgs(argv);

  if (args.help) {
    stdout.write(`${helpText()}\n`);
    return 0;
  }
  if (args.version) {
    stdout.write(`${NEKOCODER_VERSION}\n`);
    return 0;
  }
  if (args.errors.length) {
    for (const e of args.errors) stderr.write(`错误: ${e}\n`);
    stderr.write('运行 nekocoder --help 查看用法。\n');
    return 2;
  }

  const cwd = path.resolve(args.cwd);
  try {
    if (!fs.statSync(cwd).isDirectory()) throw new Error('not a directory');
  } catch {
    stderr.write(`错误: 工作区目录不存在: ${cwd}\n`);
    return 1;
  }

  ensureConfigDir();
  const config = loadConfig();
  const theme = args.noColor ? plainTheme : defaultTheme(stdout);

  const positionalPrompt = args.positional.length ? args.positional.join(' ') : undefined;
  const headless = args.print !== undefined || positionalPrompt !== undefined;
  if (headless) {
    let prompt: string | undefined;
    if (typeof args.print === 'string' && args.print !== '-') prompt = args.print;
    else if (args.print === undefined && positionalPrompt !== undefined) prompt = positionalPrompt;
    else prompt = await readAllStdin(stdin);
    if (!prompt || !prompt.trim()) {
      stderr.write('错误: 未提供任务内容。用法: nekocoder -p "<task>"，或通过 stdin 传入任务。\n');
      return 1;
    }
    try {
      return await runHeadless({ prompt: prompt.trim(), cwd, config, args, theme, stdout, stderr, stdin });
    } catch (e) {
      stderr.write(`错误: ${(e as Error)?.message ?? String(e)}\n`);
      return 1;
    }
  }

  const stdinTTY = (stdin as NodeJS.ReadStream & { isTTY?: boolean }).isTTY === true;
  const stdoutTTY = (stdout as NodeJS.WriteStream & { isTTY?: boolean }).isTTY === true;
  if (!stdinTTY || !stdoutTTY) {
    stderr.write('错误: 交互式 TUI 需要在终端 (TTY) 中运行；脚本模式请使用 nekocoder -p "<task>"。\n');
    return 1;
  }

  const tui = new AppTUI({ cwd, config, args, theme, stdin, stdout });
  try {
    return await tui.run();
  } catch (e) {
    stderr.write(`错误: ${(e as Error)?.message ?? String(e)}\n`);
    return 1;
  }
}
