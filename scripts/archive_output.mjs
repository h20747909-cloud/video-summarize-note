#!/usr/bin/env node
/**
 * archive_output.mjs — 把打好标签的笔记与逐字稿归档到参考目录里对应的分类目录。
 *
 * 目标路径：<root>/<category.dir>/<视频名>/
 *   ├── notes.md          带 YAML front-matter 的笔记
 *   ├── transcript.md     带 YAML front-matter 的逐字稿
 *   ├── assets/           入选图片（notes.md 里的相对链接仍然有效）
 *   └── meta.json         机器可读的归档元信息
 *
 * 目录名冲突时追加 -2 / -3 序号，不会覆盖已有归档。
 *
 * 用法：
 *   node scripts/archive_output.mjs --work-dir <work_dir> --root <library_root> \
 *        --tag <artifacts/tag.json> [--title <标题>] [--no-assets] [--dry-run]
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, copyFile, readdir, stat, writeFile, readFile } from 'node:fs/promises';
import {
  parseArgs, requireArg, readJson, writeJson, writeText, loadConfig, skillRootFrom, sameFile, expandHome
} from './lib.mjs';

export function sanitizeName(name) {
  const cleaned = String(name || '未命名')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  return (cleaned || '未命名').slice(0, 80);
}

function yamlValue(value) {
  const text = String(value ?? '');
  return /[:#\[\]{}"'\n]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text;
}

export function buildFrontMatter(meta) {
  const lines = ['---'];
  lines.push(`title: ${yamlValue(meta.title)}`);
  lines.push(`category: ${yamlValue(meta.category_name)}`);
  lines.push(`category_id: ${yamlValue(meta.category_id)}`);
  if (meta.tags && meta.tags.length) {
    lines.push(`tags: [${meta.tags.map((tag) => yamlValue(tag)).join(', ')}]`);
  }
  if (meta.source) lines.push(`source: ${yamlValue(meta.source)}`);
  if (meta.duration) lines.push(`duration: ${yamlValue(meta.duration)}`);
  if (meta.generated_at) lines.push(`generated_at: ${yamlValue(meta.generated_at)}`);
  if (meta.archived_to) lines.push(`archived_to: ${yamlValue(meta.archived_to)}`);
  lines.push('---');
  lines.push('');
  return lines.join('\n');
}

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function uniqueDir(parent, base) {
  let candidate = path.join(parent, base);
  let counter = 2;
  while (await exists(candidate)) {
    candidate = path.join(parent, `${base}-${counter}`);
    counter += 1;
  }
  return candidate;
}

async function copyTree(from, to) {
  const entries = await readdir(from, { withFileTypes: true });
  await mkdir(to, { recursive: true });
  let count = 0;
  for (const entry of entries) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) {
      count += await copyTree(source, target);
    } else if (entry.isFile()) {
      await copyFile(source, target);
      count += 1;
    }
  }
  return count;
}

/**
 * 打 front-matter。
 * 已经打过标签的文件要**替换**掉旧的那段 —— 重新归档时分类、路径、时间都可能变了，
 * 留着旧标签会让知识库条目指向错误的出处。
 */
async function stampFile(filePath, frontMatter) {
  let text = '';
  try {
    text = await readFile(filePath, 'utf8');
  } catch {
    return false;
  }
  if (text.startsWith('---\n')) {
    const end = text.indexOf('\n---', 4);
    if (end !== -1) {
      const rest = text.slice(end + 4).replace(/^\n+/, '');
      await writeFile(filePath, `${frontMatter}${rest}`, 'utf8');
      return true;
    }
  }
  await writeFile(filePath, `${frontMatter}${text}`, 'utf8');
  return true;
}

async function main() {
  const args = parseArgs();
  const skillRoot = skillRootFrom(import.meta.url);
  const config = await loadConfig(skillRoot);

  const workDir = path.resolve(requireArg(args, 'work-dir'));
  const tag = await readJson(path.resolve(requireArg(args, 'tag')));
  const rootArg = args.root && args.root !== true
    ? String(args.root)
    : (config.library?.root || '');
  if (!rootArg) {
    throw new Error(
      '[NO_LIBRARY_ROOT] 没有配置归档目录。\n' +
      '下一步：先让使用者配置目录，或把 references/pipeline-config.json 的 library.root 填上。'
    );
  }
  const root = path.resolve(expandHome(rootArg));

  const title = (args.title && args.title !== true ? String(args.title) : '') || tag.title || path.basename(workDir);
  const categoryDir = tag.category?.dir || tag.category?.name || '未分类';
  const categoryParent = path.join(root, sanitizeName(categoryDir));

  let target = path.join(categoryParent, sanitizeName(title));
  if (await exists(target)) target = await uniqueDir(categoryParent, sanitizeName(title));

  const meta = {
    title,
    category_id: tag.category?.id || 'uncategorized',
    category_name: tag.category?.name || '未分类',
    tags: [tag.category?.name || '未分类', ...(tag.matched || []).slice(0, 5).map((m) => m.keyword)],
    source: tag.source || '',
    duration: tag.duration || '',
    generated_at: new Date().toISOString(),
    archived_to: target,
    score: tag.score ?? 0,
    confidence: tag.confidence ?? 0,
    fallback: Boolean(tag.fallback),
    original_work_dir: workDir
  };

  if (args['dry-run']) {
    process.stdout.write(`[ARCHIVE] dry-run -> ${target}\n`);
    return;
  }

  await mkdir(target, { recursive: true });
  const frontMatter = buildFrontMatter(meta);

  const copied = [];
  for (const name of ['notes.md', 'transcript.md']) {
    const source = path.join(workDir, name);
    if (!(await exists(source))) continue;
    const destination = path.join(target, name);
    await copyFile(source, destination);
    await stampFile(destination, frontMatter);
    copied.push(name);
  }

  const assetsSource = path.join(workDir, 'assets');
  if (config.library?.copy_assets !== false && (await exists(assetsSource))) {
    const assetsTarget = path.join(target, 'assets');
    const count = await copyTree(assetsSource, assetsTarget);
    copied.push(`assets/(${count})`);
  }

  await writeJson(path.join(target, 'meta.json'), { ...meta, copied });

  // 打标签同时回写工作目录里的原件（--stamp-source 默认开）
  if (config.library?.stamp_source !== false) {
    for (const name of ['notes.md', 'transcript.md']) {
      const source = path.join(workDir, name);
      if (await exists(source)) await stampFile(source, frontMatter);
    }
  }

  process.stdout.write(
    `[ARCHIVE] ${meta.category_name} -> ${target}\n` +
    `[ARCHIVE] copied=${copied.join(',') || 'none'}\n`
  );
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
