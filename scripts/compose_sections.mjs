#!/usr/bin/env node
/**
 * compose_sections.mjs — 把各段回执按时间轴机械落位成笔记骨架。
 *
 * 为什么要有这一步：原来主 agent 要手写整份 notes.content.json —— 所有章节、
 * 所有要点、所有金句、所有图片指针，全靠模型逐条重打一遍。输出体量随视频时长
 * 线性增长（100 分钟视频估 6,000–9,000 token），而且是「抄第二遍」，容易抄错。
 *
 * 这里把「落位」这件确定性工作交给脚本：
 *   - 小节来自子 agent 给的 sections[]（它手握本段逐字稿，按话题切最准）；
 *     子 agent 没给时退回到静音候选切点；
 *   - 段落 / 列表 / 表格 / 引用 / 图片按各自的时间戳 `t` 排进小节；
 *   - 章的划分留给主 agent（编辑层）—— 只有它看得见全篇结构。
 *
 * 用法：
 *   node scripts/compose_sections.mjs --dir <artifacts/cut> \
 *     --transcript <artifacts/transcript.json> \
 *     [--candidates <section_candidates.json>] --media-info <media_info.json> \
 *     --out <artifacts/notes.skeleton.json> [--outline <artifacts/sections.json>]
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import {
  parseArgs, requireArg, readJson, writeJson, round3, loadConfig, skillRootFrom, sameFile
} from './lib.mjs';
import { mergeSections } from './stitch_transcript.mjs';
import { suggestSections } from './suggest_sections.mjs';

/** 回执里的 keypoints/details 兼容两种形态：带 t 的对象，或裸字符串（老格式）。 */
export function normalizeItems(items, fallbackT = null) {
  return (items || []).map((item) => {
    if (item && typeof item === 'object') {
      return { text: String(item.text || ''), t: item.t !== undefined && item.t !== null ? Number(item.t) : fallbackT };
    }
    return { text: String(item || ''), t: fallbackT };
  }).filter((item) => item.text);
}

function blockTime(block) {
  if (block.t !== undefined && block.t !== null) return Number(block.t);
  if (Array.isArray(block.items)) {
    const first = block.items.find((item) => item && item.t !== undefined && item.t !== null);
    if (first) return Number(first.t);
  }
  return Number.MAX_SAFE_INTEGER;
}

/** 把子 agent 小节里的内容摊平成有序 blocks。 */
export function collectBlocks(section) {
  const blocks = [];
  for (const item of section.paragraphs || []) {
    const text = String(item?.text || '').trim();
    if (text) blocks.push({ type: 'paragraph', text, t: item?.t ?? null });
  }
  for (const list of section.lists || []) {
    const items = normalizeItems(list?.items, list?.t ?? null);
    if (items.length) blocks.push({ type: 'list', ordered: list?.ordered === true, items, t: list?.t ?? items[0].t });
  }
  for (const table of section.tables || []) {
    const headers = (table?.headers || []).map((cell) => String(cell ?? ''));
    const rows = (table?.rows || []).map((row) => (row || []).map((cell) => String(cell ?? '')));
    if (headers.length || rows.length) {
      blocks.push({ type: 'table', caption: table?.caption || '', headers, rows, t: table?.t ?? null });
    }
  }
  for (const quote of section.quotes || []) {
    const text = String(quote?.text || '').trim();
    if (text) blocks.push({ type: 'quote', text, t: quote?.t ?? null });
  }
  for (const image of section.images || []) {
    if (!image?.file) continue;
    blocks.push({ type: 'image', file: image.file, caption: image.caption || '', t: image?.t ?? null });
  }
  blocks.sort((a, b) => blockTime(a) - blockTime(b));
  return blocks;
}

/**
 * 构建骨架。
 * sections 优先用子 agent 给的小节；没有就用 candidates（静音切点）兜底。
 */
export function buildSkeleton({ sections = [], summaries = [], candidates = [], title = '' }) {
  const details = [];
  const timeline = [];
  const claims = [];
  for (const summary of summaries) {
    for (const item of normalizeItems(summary.details, summary.start ?? null)) {
      details.push({ ...item, part_id: summary.part_id || null, kind: item.kind || 'other', note: item.note || '' });
    }
    for (const event of summary.timeline || []) {
      if (!event) continue;
      timeline.push({ ...event, part_id: summary.part_id || null });
    }
    for (const claim of normalizeItems(summary.claims, summary.start ?? null)) {
      claims.push({ ...claim, part_id: summary.part_id || null });
    }
  }

  let working = sections;
  if (!working.length && candidates.length) {
    // 子 agent 没给小节时用静音候选兜底，标题先占位
    working = candidates.map((candidate, index) => ({
      id: `sec-${String(index + 1).padStart(2, '0')}`,
      title: '',
      start: Number(candidate.start),
      end: Number(candidate.end)
    }));
  }

  const outSections = working.map((section, index) => ({
    id: section.id || `sec-${String(index + 1).padStart(2, '0')}`,
    index,
    title: section.title || '',
    start: round3(Number(section.start)),
    end: round3(Number(section.end)),
    duration: round3(Number(section.end) - Number(section.start)),
    blocks: collectBlocks(section),
    details: [],
    actions: []
  }));

  return {
    title,
    summary: '',
    sections: outSections,
    details,
    timeline,
    claims,
    stats: {
      sections: outSections.length,
      blocks: outSections.reduce((n, section) => n + section.blocks.length, 0),
      details: details.length,
      timeline: timeline.length,
      claims: claims.length
    }
  };
}

async function main() {
  const args = parseArgs();
  const skillRoot = skillRootFrom(import.meta.url);
  await loadConfig(skillRoot);

  const dir = path.resolve(requireArg(args, 'dir'));
  const out = path.resolve(requireArg(args, 'out'));

  const summaries = [];
  const files = (await readdir(dir)).filter((f) => /^part-\d+\.summary\.json$/.test(f)).sort();
  for (const file of files) {
    summaries.push(await readJson(path.join(dir, file)));
  }

  // 小节：优先用拼接阶段已合并好的（子 agent 给的）小节
  let sections = [];
  let transcript = null;
  if (args.transcript && args.transcript !== true) {
    try {
      transcript = await readJson(path.resolve(String(args.transcript)));
      sections = (transcript.sections || []).map((section) => ({
        id: section.id,
        title: section.title,
        start: section.start,
        end: section.end,
        paragraphs: section.paragraphs || [],
        lists: section.lists || [],
        tables: section.tables || [],
        quotes: section.quotes || [],
        images: section.images || [],
        emphasis: section.emphasis || [],
        gaps: section.gaps || []
      }));
    } catch { /* 没有 transcript.json 就走候选切点兜底 */ }
  }

  let candidates = [];
  if (args.candidates && args.candidates !== true) {
    const payload = await readJson(path.resolve(String(args.candidates)));
    candidates = payload.sections || [];
  } else if (!sections.length && transcript) {
    // 子 agent 没给小节：按静音间隔自己算候选切点兜底，别让这一步空手而归
    const config = await loadConfig(skillRootFrom(import.meta.url));
    candidates = suggestSections(transcript.segments || [], config.sections || {}).sections;
  }

  let title = '';
  if (args.title && args.title !== true) title = String(args.title);

  const skeleton = buildSkeleton({ sections, summaries, candidates, title });
  await writeJson(out, skeleton);

  // 主 agent 要编「章 → 小节」的树，先给它一份轻量大纲（只有 id / 标题 / 时间范围）
  if (args.outline && args.outline !== true) {
    const outline = skeleton.sections.map((section) => ({
      id: section.id,
      title: section.title,
      start: section.start,
      end: section.end
    }));
    await writeJson(path.resolve(String(args.outline)), { sections: outline });
  }

  process.stdout.write(
    `[COMPOSE] sections=${skeleton.stats.sections} blocks=${skeleton.stats.blocks} ` +
    `details=${skeleton.stats.details} timeline=${skeleton.stats.timeline} claims=${skeleton.stats.claims} -> ${out}\n`
  );
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
