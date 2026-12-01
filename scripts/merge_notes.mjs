#!/usr/bin/env node
/**
 * merge_notes.mjs — 把「骨架」与「编辑层」合成最终的 notes.content.json。
 *
 * 分工：
 *   骨架 skeleton   = 脚本机械落位的结果（小节 / 段落 / 表格 / 引用 / 图片 按 t 归位）
 *   编辑 editorial  = 主 agent 写的编辑层（章的划分、标题、导语、术语表、附表取舍）
 *
 * 主 agent 只写编辑层，输出体量从「O(小节 × 要点数)」降到「O(小节数)」。
 *
 * 编辑层**可以**整段覆盖骨架里的内容（能力不删）：
 *   {"chapters": [{"id":"ch-01","title":"...","lead":"...",
 *                  "sections":[{"id":"sec-01","title":"...","blocks":[...]}]}]}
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

function collectIds(chapters) {
  const ids = [];
  const walk = (nodes) => {
    for (const node of nodes || []) {
      if (node.id) ids.push(String(node.id));
      walk(node.sections);
    }
  };
  walk(chapters);
  return ids;
}

/** 编辑层里的小节节点 → 骨架小节（找不到就报 [SECTION_UNKNOWN]）。 */
function resolveSection(edit, byId, usedTitles, pathLabel) {
  const id = String(edit.id || '');
  const skeletonSection = byId.get(id);
  if (!skeletonSection) {
    throw new Error(
      `[SECTION_UNKNOWN] 编辑层引用了不存在的小节「${id}」（${pathLabel}）。\n` +
      '下一步：id 要用 outline 文件里给的那一份，别自己编。'
    );
  }
  const title = String(edit.title || skeletonSection.title || '').trim();
  if (!title) {
    throw new Error(
      `[SECTION_TITLE_MISSING] 小节 ${id}（${pathLabel}）没有标题。\n` +
      '下一步：每个小节都要有能体现主题的标题，不要写「第一部分」这种占位标题。'
    );
  }
  if (usedTitles.has(title)) {
    throw new Error(
      `[SECTION_TITLE_DUPLICATED] 标题重复：「${title}」（${pathLabel}）。\n` +
      '下一步：同一层里的标题要能区分开，重复标题会让读者分不清边界。'
    );
  }
  usedTitles.add(title);

  const blocks = edit.blocks && edit.blocks.length ? edit.blocks : skeletonSection.blocks || [];
  return {
    id: skeletonSection.id,
    title,
    start: skeletonSection.start,
    end: skeletonSection.end,
    blocks,
    details: skeletonSection.details || [],
    actions: edit.actions || skeletonSection.actions || []
  };
}

export function mergeNotes(skeleton, editorial = {}) {
  const byId = new Map((skeleton.sections || []).map((section) => [String(section.id), section]));
  const usedTitles = new Set();

  const editorialChapters = editorial.chapters || [];
  if (!editorialChapters.length) {
    throw new Error(
      '[CHAPTERS_MISSING] 编辑层没有 chapters。\n' +
      '下一步：把 outline 里的小节编成「章 → 小节」的树，每章给一个标题。'
    );
  }

  const chapters = editorialChapters.map((chapter, chapterIndex) => {
    const chapterTitle = String(chapter.title || '').trim();
    if (!chapterTitle) {
      throw new Error(
        `[CHAPTER_TITLE_MISSING] 第 ${chapterIndex + 1} 章没有标题。\n` +
        '下一步：每章都要有一个能体现主题的标题。'
      );
    }
    if (usedTitles.has(chapterTitle)) {
      throw new Error(
        `[CHAPTER_TITLE_DUPLICATED] 标题重复：「${chapterTitle}」。\n` +
        '下一步：章标题与小节标题都要能区分开。'
      );
    }
    usedTitles.add(chapterTitle);

    const chapterSections = (chapter.sections || []).map((edit, sectionIndex) => (
      resolveSection(edit, byId, usedTitles, `${chapterTitle} → 第 ${sectionIndex + 1} 小节`)
    ));

    return {
      id: chapter.id || `ch-${String(chapterIndex + 1).padStart(2, '0')}`,
      title: chapterTitle,
      lead: chapter.lead || '',
      sections: chapterSections
    };
  });

  // 骨架里有、编辑层没编排的小节 = 静默丢内容，必须报错
  const assigned = new Set(collectIds(editorialChapters));
  const missing = (skeleton.sections || []).filter((section) => !assigned.has(String(section.id)));
  if (missing.length) {
    throw new Error(
      `[SECTION_UNASSIGNED] 有 ${missing.length} 个小节没被编排进任何章：${missing.map((s) => s.id).join(', ')}。\n` +
      '下一步：小节必须全部编进章里（可以单开一章），否则内容就丢了。'
    );
  }

  // 附表：有数据才生成
  const appendices = [];
  const appendixTitles = editorial.appendix_titles || {};
  if ((skeleton.timeline || []).length) {
    appendices.push({
      id: 'ap-timeline',
      title: appendixTitles.timeline || '关键人物/事件速查表',
      type: 'table',
      headers: ['时间', '人物/事件', '意义'],
      rows: skeleton.timeline.map((event) => [event.time || '', event.name || '', event.meaning || ''])
    });
  }
  if ((skeleton.claims || []).length) {
    appendices.push({
      id: 'ap-claims',
      title: appendixTitles.claims || '视频核心论点（可摘录）',
      type: 'list',
      ordered: true,
      items: skeleton.claims.map((claim) => claim.text)
    });
  }

  return {
    title: String(editorial.title || skeleton.title || '').trim(),
    summary: String(editorial.summary || skeleton.summary || '').trim(),
    chapters,
    appendices,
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
  const blocks = content.chapters.reduce(
    (n, chapter) => n + chapter.sections.reduce((m, section) => m + section.blocks.length, 0),
    0
  );
  process.stdout.write(
    `[MERGE] chapters=${content.chapters.length} blocks=${blocks} ` +
    `appendices=${content.appendices.length} -> ${out}\n`
  );
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
