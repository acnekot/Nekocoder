#!/usr/bin/env node
// Copies the built win-gui-driver sidecar into <configDir>/bin/ so Computer Use works
// without a repo checkout (e.g. once nekocoder is installed globally).
//
//   node scripts/install-driver.mjs            # install prebuilt Release output (builds if missing)
//   node scripts/install-driver.mjs --build    # force `dotnet build -c Release` first
//   node scripts/install-driver.mjs --src DIR  # copy from a custom build directory
//
// configDir is $NEKOCODER_HOME when set, otherwise ~/.nekocoder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaultSrc = path.join(repoRoot, 'drivers', 'win-gui-driver', 'bin', 'Release', 'net10.0-windows');
const csproj = path.join(repoRoot, 'drivers', 'win-gui-driver', 'WinGuiDriver.csproj');

/** Files the framework-dependent .NET build produces. deps.json is copied when present. */
const REQUIRED_FILES = ['win-gui-driver.exe', 'win-gui-driver.dll', 'win-gui-driver.runtimeconfig.json'];
const OPTIONAL_FILES = ['win-gui-driver.deps.json'];

function usage() {
  console.log(`Usage: node scripts/install-driver.mjs [--build] [--src <dir>] [--help]

Copies win-gui-driver (win-gui-driver.exe + runtime files) into
  %NEKOCODER_HOME%\\bin  (or ~/.nekocoder\\bin when NEKOCODER_HOME is unset)

Options:
  --build, -b     Run "dotnet build drivers/win-gui-driver -c Release" before copying
  --src <dir>, -s Copy from <dir> instead of drivers/win-gui-driver/bin/Release/net10.0-windows
  --help, -h      Show this help`);
}

function parseArgs(argv) {
  const opts = { build: false, src: defaultSrc, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--build' || a === '-b') opts.build = true;
    else if (a === '--src' || a === '-s') {
      const v = argv[++i];
      if (!v) {
        console.error('错误: --src 需要一个目录参数');
        process.exit(2);
      }
      opts.src = path.resolve(v);
    } else {
      console.error(`错误: 未知参数 ${a}`);
      usage();
      process.exit(2);
    }
  }
  return opts;
}

export function resolveConfigDir(env = process.env) {
  const home = env.NEKOCODER_HOME?.trim();
  if (home) return path.resolve(home);
  return path.join(os.homedir(), '.nekocoder');
}

function buildDriver() {
  const dotnet = process.platform === 'win32' ? 'dotnet.exe' : 'dotnet';
  console.log(`▸ 构建驱动: dotnet build "${csproj}" -c Release`);
  const res = spawnSync(dotnet, ['build', csproj, '-c', 'Release'], {
    cwd: repoRoot,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (res.error) {
    const msg = res.error.code === 'ENOENT' ? '未找到 dotnet 命令，请安装 .NET 10 SDK 后重试。' : res.error.message;
    console.error(`错误: 驱动构建失败: ${msg}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(`错误: 驱动构建失败 (dotnet build 退出码 ${res.status ?? 'unknown'})`);
    process.exit(1);
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    usage();
    return 0;
  }

  if (process.platform !== 'win32') {
    console.error('错误: win-gui-driver 仅支持 Windows。');
    return 1;
  }

  const srcDir = opts.src;
  const srcExe = path.join(srcDir, 'win-gui-driver.exe');
  const needsBuild = opts.build || !fs.existsSync(srcExe);
  if (needsBuild) {
    if (opts.src !== defaultSrc) {
      console.error(`错误: 指定的驱动目录中没有 win-gui-driver.exe: ${srcDir}`);
      return 1;
    }
    if (!fs.existsSync(csproj)) {
      console.error(`错误: 未找到驱动源码工程: ${csproj}`);
      return 1;
    }
    buildDriver();
  }

  const missing = REQUIRED_FILES.filter((f) => !fs.existsSync(path.join(srcDir, f)));
  if (missing.length > 0) {
    console.error(`错误: 驱动构建输出不完整，缺少: ${missing.join(', ')} (目录: ${srcDir})`);
    return 1;
  }

  const configDir = resolveConfigDir();
  const destDir = path.join(configDir, 'bin');
  fs.mkdirSync(destDir, { recursive: true });

  const copied = [];
  for (const file of [...REQUIRED_FILES, ...OPTIONAL_FILES]) {
    const from = path.join(srcDir, file);
    if (!fs.existsSync(from)) continue;
    const to = path.join(destDir, file);
    fs.copyFileSync(from, to);
    const size = fs.statSync(to).size;
    if (size !== fs.statSync(from).size) {
      console.error(`错误: 复制后文件大小不一致: ${to}`);
      return 1;
    }
    copied.push({ file, size });
  }

  console.log(`✓ 已安装 win-gui-driver → ${destDir}`);
  for (const { file, size } of copied) {
    console.log(`  ${file}  (${size.toLocaleString('en-US')} bytes)`);
  }
  console.log('  需要 .NET 10 Desktop Runtime；nekocoder 会自动在该目录查找驱动。');
  return 0;
}

process.exitCode = main();
