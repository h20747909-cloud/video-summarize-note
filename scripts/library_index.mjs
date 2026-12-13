#!/usr/bin/env node
/**
 * library_index.mjs — 给知识库生成索引。
 *
 * 为什么需要：归档之后，每个视频都是目录里一条带 front-matter 的条目，
 * 但**没有总索引** —— 视频多了以后，「我以前看过讲 XX 的那个视频吗」就答不上来了。
 * 这个脚本扫一遍归档目录，生成：
 *   <root>/index.md                 总览：按分类列出所有条目
 *   <root>/<分类目录>/index.md      每个分类一页：条目 + 标签 + 时长 + 来源
 *
 * 只读 meta.json 和 front-matter，不碰逐字稿正文 —— 索引要能快速重建。
 *
 * 用法：
 *   node scripts/library_index.mjs --root <library_root>
 *   node scripts/library_index.mjs --root <library_root> --dry-run
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { readdir, readFile, mkdir, writeFile } from 'node:fs/promises';
import {
  parseArgs, requireArg, writeText, loadConfig, skillRootFrom, sameFile
} from './lib.mjs';

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** 从 front-matter 里抠出字段（只要简单的 key: value，不引入 YAML 依赖）。 */
export function parseFrontMatter(text) {
  const value = String(text || '');
  if (!value.startsWith('---\n')) return {};
  const end = value.indexOf('\n---', 4);
  if (end === -1) return {};
  const block = value.slice(4, end);
  const out = {};
  for (const line of block.split('\n')) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    let raw = match[2].trim();
    if (raw.startsWith('"') && raw.endsWith('"')) raw = raw.slice(1, -1).replace(/\\"/g, '"');
    out[match[1]] = raw;
  }
  return out;
}

export function parseTags(raw) {
  const value = String(raw || '').trim();
  if (!value.startsWith('[')) return [];
  return value
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .split(',')
    .map((item) => item.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

/** 扫归档目录，收集条目。 */
export async function collectEntries(root) {
  const entries = [];
  let categories = [];
  try {
    categories = (await readdir(root, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return { categories: [], entries: [] };
  }

  for (const category of categories) {
    const categoryDir = path.join(root, category);
    let items = [];
    try {
      items = (await readdir(categoryDir, { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch { /* 目录读不了就跳过 */ }

    for (const item of items) {
      const itemDir = path.join(categoryDir, item);
      let meta = {};
      try {
        meta = JSON.parse(await readFile(path.join(itemDir, 'meta.json'), 'utf8'));
      } catch { /* 没有 meta.json 就退到 front-matter */ }
      let front = {};
      try {
        front = parseFrontMatter(await readFile(path.join(itemDir, 'notes.md'), 'utf8'));
      } catch { /* 没笔记就跳过 front-matter */ }
      const title = meta.title || front.title || item;
      entries.push({
        title,
        category,
        category_name: meta.category_name || front.category || category,
        category_id: meta.category_id || front.category_id || '',
        tags: parseTags(meta.tags ? JSON.stringify(meta.tags) : front.tags),
        source: meta.source || front.source || '',
        duration: meta.duration || front.duration || '',
        generated_at: meta.generated_at || front.generated_at || '',
        // 发布到飞书后由 lark-note-publish skill 回写；没有就是纯本地条目。
        feishu_url: meta.feishu_url || front.feishu_url || '',
        dir: item,
        rel_path: path.join(category, item).split(path.sep).join('/')
      });
    }
  }
  return { categories, entries };
}

function renderEntryLine(entry) {
  const bits = [];
  if (entry.duration) bits.push(`⏱ ${formatDuration(entry.duration)}`);
  if (entry.tags.length) bits.push(entry.tags.map((t) => `#${t}`).join(' '));
  const source = entry.source ? ` · [来源](${entry.source})` : '';
  const feishu = entry.feishu_url ? ` · [飞书](${entry.feishu_url})` : '';
  return `- [${entry.title}](${entry.rel_path}/notes.md)${bits.length ? ` — ${bits.join(' · ')}` : ''}${source}${feishu}`;
}

export function renderIndex({ categories, entries, generatedAt }) {
  const lines = [];
  lines.push('# 知识库索引');
  lines.push('');
  lines.push(`> 共 ${entries.length} 条，${categories.length} 个分类 · 生成于 ${generatedAt}`);
  lines.push('');
  lines.push('| 分类 | 条目数 | 总时长 |');
  lines.push('|---|---:|---:|');
  for (const category of categories) {
    const items = entries.filter((e) => e.category === category);
    if (!items.length) continue;
    const total = items.reduce((sum, e) => sum + (Number(e.duration) || 0), 0);
    lines.push(`| [${items[0].category_name || category}](${category}/index.md) | ${items.length} | ${formatDuration(total)} |`);
  }
  lines.push('');
  lines.push('---');
  lines.push('');
  for (const category of categories) {
    const items = entries.filter((e) => e.category === category);
    if (!items.length) continue;
    lines.push(`## ${items[0].category_name || category}`);
    lines.push('');
    for (const item of items) lines.push(renderEntryLine(item));
    lines.push('');
  }
  return lines.join('\n');
}

export function renderCategoryIndex(category, entries, generatedAt) {
  const lines = [];
  lines.push(`# ${entries[0]?.category_name || category}`);
  lines.push('');
  lines.push(`> ${entries.length} 条 · 生成于 ${generatedAt}`);
  lines.push('');
  for (const item of entries) lines.push(renderEntryLine(item));
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('[← 返回总索引](../index.md)');
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const args = parseArgs();
  await loadConfig(skillRootFrom(import.meta.url));
  const root = path.resolve(requireArg(args, 'root'));
  const generatedAt = new Date().toISOString();

  const { categories, entries } = await collectEntries(root);
  const index = renderIndex({ categories, entries, generatedAt });

  const written = [];
  if (!args['dry-run']) {
    await writeText(path.join(root, 'index.md'), index);
    written.push(path.join(root, 'index.md'));
    for (const category of categories) {
      const items = entries.filter((e) => e.category === category);
      if (!items.length) continue;
      const file = path.join(root, category, 'index.md');
      await mkdir(path.dirname(file), { recursive: true });
      await writeText(file, renderCategoryIndex(category, items, generatedAt));
      written.push(file);
    }
  }

  process.stdout.write(
    `[INDEX] categories=${categories.length} entries=${entries.length} ` +
    `files=${written.length}${args['dry-run'] ? ' (dry-run)' : ''}\n`
  );
  if (!args['dry-run']) {
    for (const file of written) process.stdout.write(`[INDEX] wrote ${file}\n`);
  }
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
