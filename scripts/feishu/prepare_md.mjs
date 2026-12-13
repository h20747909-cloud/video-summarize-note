#!/usr/bin/env node
/**
 * prepare_md.mjs — 把主 skill 的 notes.md / transcript.md 转成飞书可导入的 Markdown。
 *
 * 为什么需要转换，而不是直接把 notes.md 丢给 lark-cli：
 * 1. notes.md 归档后带 YAML front-matter。飞书 Markdown 不认 front-matter，
 *    `---` 会被当成水平线、`title: xxx` 会被当成正文 —— 必须剥掉。
 * 2. 图片是本地相对路径 `assets/x.png`。飞书 Markdown 只认 `@./相对路径`
 *    （相对 lark-cli 的 CWD），且路径必须在 CWD 内 —— 必须重写。
 * 3. 飞书 Markdown 里 `<` 会被当 XML 标签起始解析，`$` 会当数学公式定界符。
 *    正文里这两个字符要转义，否则 `<b>` 之类会静默变成富文本节点。
 * 4. 图片文件可能不存在（归档漏拷 assets/）。缺失时降级成文字占位，
 *    而不是让整篇文档创建失败。
 *
 * 用法：
 *   node prepare_md.mjs --archive-dir <归档目录> --out <输出 md>
 *   node prepare_md.mjs --file <notes.md> --assets-dir <目录> --out <输出 md>
 */
import path from 'node:path';
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** 极简参数解析：--key value / --flag。 */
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

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * 剥掉 YAML front-matter。
 * 只认文件开头的 `---` 块；正文里出现的 `---` 不动（主 skill 用它做分节线）。
 */
export function stripFrontMatter(text) {
  const value = String(text || '').replace(/^﻿/, '');
  if (!value.startsWith('---\n')) return { text: value, frontMatter: '' };
  const end = value.indexOf('\n---', 4);
  if (end === -1) return { text: value, frontMatter: '' };
  const frontMatter = value.slice(4, end);
  const rest = value.slice(end + 4).replace(/^\n+/, '');
  return { text: rest, frontMatter };
}

/** 解析 front-matter 里的简单 key: value（与主 skill 的 parseFrontMatter 同口径）。 */
export function parseFrontMatter(raw) {
  const out = {};
  for (const line of String(raw || '').split('\n')) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    let value = match[2].trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).replace(/\\"/g, '"');
    out[match[1]] = value;
  }
  return out;
}

/**
 * 正文转义：只动「必然会被飞书误解析」的字符。
 *
 * 刻意 **不** 转义 `*` `_` `[` `]` `~` `>` —— 这些在 notes.md 里是有意为之的
 * Markdown 结构（加粗、斜体、列表、引用、表格）。全量转义会把排版全打回原形。
 */
export function escapeBody(text) {
  const value = String(text || '');
  const segments = value.split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  return segments.map((segment, index) => {
    // 奇数段是代码块 / 行内代码 —— 里面的字符本身就是字面量，转义反而会多出反斜杠。
    if (index % 2 === 1) return segment;
    return segment
      .replace(/</g, '\\<')
      .replace(/\$/g, '\\$');
  }).join('');
}

/**
 * 重写图片链接：`![alt](assets/x.png)` → `![alt](@./assets/x.png)`。
 *
 * 路径含空格时飞书要求写成 `<@./path with space.png>`。
 * 指向的文件不存在时降级成 `> ⚠️ 图片缺失：xxx`，并在统计里计数。
 *
 * baseDir 是 CWD 侧的基准（归档目录），assetsDir 是图片目录。
 * 查找顺序：baseDir → assetsDir，两处都找不到才算缺失。
 */
export function rewriteImages(text, baseDir, assetsDir, stats) {
  return String(text || '').replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (whole, alt, rawTarget) => {
    const target = rawTarget.trim().replace(/^<|>$/g, '');
    if (/^(https?:|data:)/i.test(target)) return whole; // 远程图片原样保留
    if (target.startsWith('@./')) return whole; // 已经是飞书写法
    const relative = target.replace(/^\.\//, '').split(/[\\/]/).join('/');
    const candidates = [];
    if (baseDir) candidates.push(path.resolve(baseDir, relative));
    if (assetsDir) candidates.push(path.resolve(assetsDir, relative));
    const found = candidates.some((item) => existsSync(item));
    if (!found) {
      stats.missing.push(relative);
      return `> ⚠️ 图片缺失：${relative}`;
    }
    const fly = `@./${relative}`;
    const wrapped = /\s/.test(fly) ? `<${fly}>` : fly;
    stats.images += 1;
    return `![${alt}](${wrapped})`;
  });
}

/** 去掉正文第一行的 H1（标题由 --title 传给飞书，避免重复）。 */
export function stripLeadingH1(text) {
  const lines = String(text || '').split('\n');
  const index = lines.findIndex((line) => line.trim().length > 0);
  if (index !== -1 && /^#\s+/.test(lines[index])) {
    const title = lines[index].replace(/^#\s+/, '').trim();
    lines.splice(index, 1);
    return { text: lines.join('\n'), title };
  }
  return { text: lines.join('\n'), title: '' };
}

export async function prepareFile(sourceFile, baseDir, assetsDir, outFile) {
  const raw = await readFile(sourceFile, 'utf8');
  const { text: withoutFm, frontMatter } = stripFrontMatter(raw);
  const meta = parseFrontMatter(frontMatter);
  const stats = { images: 0, missing: [] };
  const withImages = rewriteImages(withoutFm, baseDir, assetsDir, stats);
  const escaped = escapeBody(withImages);
  const { text: finalText, title } = stripLeadingH1(escaped);
  await mkdir(path.dirname(outFile), { recursive: true });
  await writeFile(outFile, finalText.replace(/\n{3,}/g, '\n\n').trimEnd() + '\n', 'utf8');
  return { outFile, meta, title, stats };
}

async function main() {
  const args = parseArgs();
  const outFile = args.out && args.out !== true ? String(args.out) : '';
  if (!outFile) throw new Error('[MISSING_ARG] --out is required');

  let sourceFile = '';
  let baseDir = '';
  let assetsDir = '';
  if (args.file && args.file !== true) {
    sourceFile = path.resolve(String(args.file));
    baseDir = path.dirname(sourceFile);
    assetsDir = args['assets-dir'] && args['assets-dir'] !== true
      ? path.resolve(String(args['assets-dir']))
      : path.join(baseDir, 'assets');
  } else if (args['archive-dir'] && args['archive-dir'] !== true) {
    const dir = path.resolve(String(args['archive-dir']));
    sourceFile = path.join(dir, 'notes.md');
    baseDir = dir;
    assetsDir = path.join(dir, 'assets');
  } else {
    throw new Error('[MISSING_ARG] --archive-dir or --file is required');
  }

  if (!(await exists(sourceFile))) {
    throw new Error(`[ARCHIVE_INCOMPLETE] 找不到 ${sourceFile}`);
  }

  const result = await prepareFile(sourceFile, baseDir, assetsDir, path.resolve(outFile));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

function sameFile(a, b) {
  if (!a || !b) return false;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
