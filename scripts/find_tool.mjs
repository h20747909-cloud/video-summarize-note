#!/usr/bin/env node
/**
 * find_tool.mjs — 解析外部工具的可执行路径。
 *
 * 沙箱里 /usr/local 等系统目录不持久，进程重启后软链会丢；
 * /workspace/.local/bin 才是持久的安装位置。
 * 统一按「PATH -> /workspace/.local/bin -> /usr/local/bin」的顺序查找，
 * 避免每次重启都要重装。
 *
 * Windows 上 PATH 里的可执行文件带扩展名（node.exe / yt-dlp.exe），
 * 所以候选名会依次尝试 .exe / .cmd / .bat / .ps1。
 *
 * 用法:
 *   node find_tool.mjs yt-dlp          # 打印解析到的绝对路径
 *   node find_tool.mjs yt-dlp --check  # 只校验，解析不到时退出码 1
 */
import { accessSync, constants, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sameFile } from './lib.mjs';

export const EXTRA_DIRS = [
  path.resolve(process.cwd(), '.local', 'bin'),
  '/workspace/.local/bin',
  path.join(os.homedir(), '.local', 'bin'),
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
  '/usr/bin'
];

const EXE_EXTENSIONS = process.platform === 'win32'
  ? ['', '.exe', '.cmd', '.bat', '.ps1']
  : [''];

function isExecutable(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 同一个工具名在 Windows 上可能有多种扩展名，逐个试。 */
function candidatesIn(dir, name) {
  return EXE_EXTENSIONS.map((ext) => path.join(dir, name + ext));
}

export function findTool(name, extraDirs = EXTRA_DIRS) {
  const seen = new Set();

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of [...pathDirs, ...extraDirs]) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (const candidate of candidatesIn(dir, name)) {
      if (isExecutable(candidate)) return candidate;
    }
  }

  // 某些工具可能带版本后缀
  for (const dir of extraDirs) {
    try {
      for (const entry of readdirSync(dir)) {
        if (!entry.startsWith(`${name}-`) && entry !== `${name}.py`) continue;
        for (const candidate of candidatesIn(dir, entry)) {
          if (isExecutable(candidate)) return candidate;
        }
      }
    } catch { /* 目录不存在，忽略 */ }
  }
  return null;
}

function main() {
  const args = process.argv.slice(2);
  const name = args[0];
  if (!name) {
    console.error('Usage: node find_tool.mjs <tool> [--check]');
    process.exitCode = 1;
    return;
  }
  const resolved = findTool(name);
  if (!resolved) {
    console.error(
      `[TOOL_NOT_FOUND] ${name} 不在 PATH、/workspace/.local/bin、/opt/homebrew/bin、/usr/local/bin 中。\n` +
      (process.platform === 'darwin'
        ? `下一步：macOS 请运行 brew install ${name} 后重试。`
        : `下一步：安装到 /workspace/.local/bin（该目录沙箱重启后仍在），再重试。`)
    );
    process.exitCode = 1;
    return;
  }
  if (args.includes('--check')) {
    console.log(`[TOOL_OK] ${name} -> ${resolved}`);
    for (const flag of ['--version', '-version', '-v']) {
      try {
        const version = execFileSync(resolved, [flag], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (version) {
          console.log(`[TOOL_VERSION] ${version.split('\n')[0].slice(0, 120)}`);
          break;
        }
      } catch { /* 试下一个 flag */ }
    }
    return;
  }
  process.stdout.write(`${resolved}\n`);
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main();
}
