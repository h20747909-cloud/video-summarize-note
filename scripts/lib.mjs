import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile, mkdir, access } from 'node:fs/promises';
import { realpathSync, constants as fsConstants } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);

export function parseArgs(argv = process.argv.slice(2)) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

export function requireArg(args, name) {
  const value = args[name];
  if (value === undefined || value === true || value === '') {
    throw new Error(`[MISSING_ARG] --${name} is required`);
  }
  return String(value);
}

export async function run(cmd, cmdArgs = [], opts = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, cmdArgs, {
      maxBuffer: 128 * 1024 * 1024,
      ...opts
    });
    return { ok: true, stdout: stdout || '', stderr: stderr || '', code: 0 };
  } catch (error) {
    return {
      ok: false,
      stdout: error.stdout || '',
      stderr: error.stderr || String(error.message || error),
      code: typeof error.code === 'number' ? error.code : 1
    };
  }
}

export function runBuffer(cmd, cmdArgs = [], opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, cmdArgs, { maxBuffer: 128 * 1024 * 1024, encoding: 'buffer', ...opts }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        stdout: stdout || Buffer.alloc(0),
        stderr: stderr ? stderr.toString() : '',
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0
      });
    });
  });
}

export async function runOrThrow(cmd, cmdArgs = [], opts = {}) {
  const result = await run(cmd, cmdArgs, opts);
  if (!result.ok) {
    const tail = String(result.stderr || '').split('\n').slice(-12).join('\n');
    throw new Error(`[COMMAND_FAILED] ${cmd} ${cmdArgs.join(' ')}\n${tail}`);
  }
  return result;
}

export async function readJson(filePath) {
  const raw = await readFile(filePath, 'utf8');
  // Windows 上的编辑工具（PowerShell Out-File / 记事本）常写 UTF-8 BOM，
  // JSON.parse 会被 BOM 卡住 —— 读之前统一剥掉。
  return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
}

export async function writeJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  return filePath;
}

export async function writeText(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, value, 'utf8');
  return filePath;
}

export function round3(value) {
  return Math.round(Number(value) * 1000) / 1000;
}

/** Format seconds as mm:ss (or h:mm:ss when long). */
export function formatTimestamp(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** Strip whitespace and punctuation so two spellings can be compared loosely. */
export function normalizeText(text) {
  return String(text || '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？；：、,.!?;:'"“”‘’()（）\[\]【】<>《》…—\-_~·]/g, '')
    .toLowerCase();
}

/** 中文数字（章编号用）：1→一, 10→十, 11→十一, 20→二十, 21→二十一。 */
export function chineseNumber(value) {
  const n = Math.floor(Number(value) || 0);
  if (!Number.isFinite(n) || n <= 0) return String(n);
  const digits = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  if (n < 10) return digits[n];
  if (n === 10) return '十';
  if (n < 20) return `十${digits[n % 10]}`;
  if (n < 100) {
    const tens = digits[Math.floor(n / 10)];
    const ones = n % 10;
    return `${tens}十${ones ? digits[ones] : ''}`;
  }
  return String(n);
}

/** 时间区间：00:00–02:22。 */
export function formatRange(start, end) {
  const hasStart = start !== undefined && start !== null;
  const hasEnd = end !== undefined && end !== null;
  if (!hasStart && !hasEnd) return '';
  if (!hasEnd) return formatTimestamp(start);
  if (!hasStart) return formatTimestamp(end);
  return `${formatTimestamp(start)}–${formatTimestamp(end)}`;
}

/** 逐字稿分段拼成一段：句子之间补空格（中文不加），保留原文。 */
export function joinSegmentTexts(texts) {
  return (texts || [])
    .map((text) => String(text || '').trim())
    .filter(Boolean)
    .reduce((acc, text, index) => {
      if (index === 0) return text;
      const needsSpace = /[A-Za-z0-9]$/.test(acc) && /^[A-Za-z0-9]/.test(text);
      return acc + (needsSpace ? ' ' : '') + text;
    }, '');
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** 本 skill 根目录（scripts/ 的上一级）。 */
export function skillRootFrom(importMetaUrl) {
  return path.resolve(path.dirname(fileURLToPath(importMetaUrl)), '..');
}

/** 入口守卫用：symlink 场景下 import.meta.url 已是 realpath，需按 realpath 比较。 */
export function sameFile(a, b) {
  if (!a || !b) return false;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

function deepMerge(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) return base;
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && base && typeof base[key] === 'object') {
      out[key] = deepMerge(base[key], value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * 读取 references/pipeline-config.json —— 全 skill 固定参数的单一真源。
 * 文件缺失时返回空对象，调用方各自兜底。
 */
export async function loadConfig(skillRoot, overrides = {}) {
  let base = {};
  try {
    base = JSON.parse(await readFile(path.join(skillRoot, 'references', 'pipeline-config.json'), 'utf8'));
  } catch {
    base = {};
  }
  return deepMerge(base, overrides);
}

/** 展开 ~ 开头的路径。 */
export function expandHome(target) {
  const value = String(target || '');
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

/**
 * 解析状态目录（自检戳、ASR 锁等跨次运行的落地位置）。
 * 顺序：配置里的 state_dir → <skill_root>/state → ~/.cache/video-to-notes-layered → 临时目录。
 * 逐个试可写性，第一个能写的就赢。
 */
export async function resolveStateDir(skillRoot, configured) {
  const candidates = [];
  if (configured) candidates.push(path.resolve(expandHome(configured)));
  candidates.push(path.join(skillRoot, 'state'));
  candidates.push(path.join(os.homedir(), '.cache', 'video-to-notes-layered'));
  for (const dir of candidates) {
    try {
      await mkdir(dir, { recursive: true });
      await access(dir, fsConstants.W_OK);
      return dir;
    } catch { /* 下一个 */ }
  }
  return path.join(os.tmpdir(), 'video-to-notes-layered');
}

/** 读自检状态戳；没有就返回 null。 */
export async function readSelfCheckStamp(stateDir) {
  try {
    return JSON.parse(await readFile(path.join(stateDir, 'selfcheck.json'), 'utf8'));
  } catch {
    return null;
  }
}
