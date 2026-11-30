#!/usr/bin/env node
/**
 * merge_notes.mjs — 把「骨架」与「编辑层」合成最终的 notes.content.json。
 *
 * 分工：
 *   骨架 skeleton   = 脚本机械落位的结果（要点/金句/图片/details 按 t 归到章节）
 *   编辑 editorial  = 主 agent 写的编辑层（标题、摘要、行动项、术语表、未解问题）
 *
 * 主 agent 只写编辑层，输出体量从「O(章节 × 要点数)」降到「O(章节数)」。
 *
 * 编辑层**可以**整段覆盖骨架里的 points/quotes/images（能力不删）：
 *   {"sections": [{"id": "sec-01", "title": "...", "actions": [...], "points": [...]}]}
 *
 * 用法：
 *   node scripts/merge_notes.mjs --skeleton <notes.skeleton.json> \
 *     --editorial <notes.editorial.json> --out <notes.content.json>
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import {
  parseArgs, requireArg, readJson, writeJson, sameFile
} from './lib.mjs';

export function mergeNotes(skeleton, editorial = {}) {
  const editorialSections = new Map();
  for (const section of editorial.sections || []) {
    const key = section.id || section.index;
    editorialSections.set(String(key), section);
    if (section.index !== undefined) editorialSections.set(String(section.index), section);
  }

  const usedTitles = new Set();
  const sections = (skeleton.sections || []).map((section, index) => {
    const edit = editorialSections.get(String(section.id)) || editorialSections.get(String(index)) || {};
    const title = String(edit.title || section.title || '').trim();
    if (!title) {
      throw new Error(
        `[SECTION_TITLE_MISSING] 第 ${index + 1} 章没有标题（section id=${section.id}）。\n` +
        '下一步：编辑层里给每一章写一个能体现主题的标题，不要写「第一部分」这种占位标题。'
      );
    }
    if (usedTitles.has(title)) {
      throw new Error(
        `[SECTION_TITLE_DUPLICATED] 章节标题重复：「${title}」。\n` +
        '下一步：每一章的标题要能区分开，重复标题会让读者分不清章节边界。'
      );
    }
    usedTitles.add(title);

    const merged = {
      title,
      start: section.start,
      end: section.end,
      points: edit.points && edit.points.length ? edit.points : section.points || [],
      quotes: edit.quotes && edit.quotes.length ? edit.quotes : section.quotes || [],
      images: edit.images && edit.images.length ? edit.images : section.images || [],
      actions: edit.actions || section.actions || []
    };
    if (section.details && section.details.length) merged.details = section.details;
    return merged;
  });

  const extra = (editorial.sections || []).filter(
    (section) => !skeleton.sections.some((s) => String(s.id) === String(section.id))
  );

  return {
    title: String(editorial.title || skeleton.title || '').trim(),
    summary: String(editorial.summary || skeleton.summary || '').trim(),
    sections: sections.concat(
      extra.map((section) => ({
        title: String(section.title || '').trim(),
        start: section.start,
        end: section.end,
        points: section.points || [],
        quotes: section.quotes || [],
        images: section.images || [],
        actions: section.actions || []
      }))
    ),
    glossary: editorial.glossary || skeleton.glossary || [],
    open_questions: editorial.open_questions || skeleton.open_questions || []
  };
}

async function main() {
  const args = parseArgs();
  const skeleton = await readJson(path.resolve(requireArg(args, 'skeleton')));
  let editorial = {};
  if (args.editorial && args.editorial !== true) {
    editorial = await readJson(path.resolve(String(args.editorial)));
  }
  const out = path.resolve(requireArg(args, 'out'));
  const content = mergeNotes(skeleton, editorial);
  await writeJson(out, content);
  process.stdout.write(
    `[MERGE] sections=${content.sections.length} points=${content.sections.reduce((n, s) => n + s.points.length, 0)} -> ${out}\n`
  );
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
