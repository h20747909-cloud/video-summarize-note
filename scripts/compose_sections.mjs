#!/usr/bin/env node
/**
 * compose_sections.mjs — 把各段回执按时间轴机械落位成笔记骨架。
 *
 * 为什么要有这一步：原来主 agent 要手写整份 notes.content.json —— 所有章节、
 * 所有要点、所有金句、所有图片指针，全靠模型逐条重打一遍。输出体量随视频时长
 * 线性增长（100 分钟视频估 6,000–9,000 token），而且是「抄第二遍」，容易抄错。
 *
 * 这里把「落位」这件确定性工作交给脚本：
 *   - 要点/金句/图片/details 按各自的时间戳 `t` 归到章节里；
 *   - 章节边界来自 suggest_sections.mjs 的候选点（或退化成「一段一章」）。
 *
 * 主 agent 之后只需要写编辑层（标题、摘要、行动项），这就是 compose_notes.md 里
 * 「editorial.json」那一步。
 *
 * 用法：
 *   node scripts/compose_sections.mjs --dir <artifacts/cut> \
 *     [--candidates <section_candidates.json>] --media-info <media_info.json> \
 *     --out <artifacts/notes.skeleton.json>
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import {
  parseArgs, requireArg, readJson, writeJson, round3, loadConfig, skillRootFrom, sameFile
} from './lib.mjs';

/** 回执里的 keypoints/details 兼容两种形态：带 t 的对象，或裸字符串（老格式）。 */
export function normalizeItems(items, fallbackT = null) {
  return (items || []).map((item) => {
    if (item && typeof item === 'object') {
      return { text: String(item.text || ''), t: item.t !== undefined && item.t !== null ? Number(item.t) : fallbackT };
    }
    return { text: String(item || ''), t: fallbackT };
  }).filter((item) => item.text);
}

function belongsTo(t, start, end) {
  if (t === null || t === undefined || !Number.isFinite(t)) return false;
  return t >= start && t < end;
}

export function buildSkeleton({ summaries, candidates = [], title = '' }) {
  const points = [];
  const quotes = [];
  const images = [];
  const details = [];

  for (const summary of summaries) {
    const fallback = Number(summary.start ?? 0) || null;
    for (const item of normalizeItems(summary.keypoints, fallback)) {
      points.push({ ...item, part_id: summary.part_id || null });
    }
    for (const item of normalizeItems(summary.quotes, fallback)) {
      quotes.push({ ...item, part_id: summary.part_id || null });
    }
    for (const image of summary.images || []) {
      if (!image || typeof image !== 'object' || !image.file) continue;
      images.push({
        file: image.file,
        t: image.t !== undefined && image.t !== null ? Number(image.t) : fallback,
        caption: image.caption || '',
        part_id: summary.part_id || null
      });
    }
    for (const item of normalizeItems(summary.details, fallback)) {
      details.push({ ...item, part_id: summary.part_id || null, kind: item.kind || 'other', note: item.note || '' });
    }
  }

  const bounds = (candidates && candidates.length)
    ? candidates.map((section) => ({ start: Number(section.start), end: Number(section.end) }))
    : [];

  if (!bounds.length) {
    // 没有候选点就退化成「每段一章」，保证骨架不为空
    let cursor = null;
    for (const summary of summaries) {
      const start = Number(summary.start ?? cursor ?? 0);
      const end = Number(summary.end ?? start);
      bounds.push({ start, end });
      cursor = end;
    }
  }

  const sections = bounds.map((bound, index) => {
    const sectionPoints = points.filter((item) => belongsTo(item.t, bound.start, bound.end));
    const sectionQuotes = quotes.filter((item) => belongsTo(item.t, bound.start, bound.end));
    const sectionImages = images.filter((item) => belongsTo(item.t, bound.start, bound.end));
    const sectionDetails = details.filter((item) => belongsTo(item.t, bound.start, bound.end));
    return {
      id: `sec-${String(index + 1).padStart(2, '0')}`,
      index,
      start: round3(bound.start),
      end: round3(bound.end),
      duration: round3(bound.end - bound.start),
      title: '',              // 编辑层填
      points: sectionPoints.map((item) => ({ text: item.text, t: item.t })),
      quotes: sectionQuotes.map((item) => ({ text: item.text, t: item.t })),
      images: sectionImages.map((item) => ({ file: item.file, t: item.t, caption: item.caption })),
      details: sectionDetails.map((item) => ({ kind: item.kind, text: item.text, t: item.t, note: item.note })),
      actions: []
    };
  });

  // 落不进任何章节的（没有 t 的）也要有去处：归到时间上最接近的章节
  const orphanPoints = points.filter((item) => !sections.some((s) => belongsTo(item.t, s.start, s.end)));
  for (const item of orphanPoints) {
    if (!sections.length) continue;
    let target = sections[0];
    for (const section of sections) {
      const distance = Math.abs((section.start + section.end) / 2 - (item.t ?? 0));
      const targetDistance = Math.abs((target.start + target.end) / 2 - (item.t ?? 0));
      if (distance < targetDistance) target = section;
    }
    target.points.push({ text: item.text, t: item.t });
  }

  return {
    title,
    summary: '',
    sections,
    stats: {
      points: points.length,
      quotes: quotes.length,
      images: images.length,
      details: details.length,
      sections: sections.length,
      orphan_points: orphanPoints.length
    }
  };
}

async function main() {
  const args = parseArgs();
  const skillRoot = skillRootFrom(import.meta.url);
  await loadConfig(skillRoot);

  const dir = path.resolve(requireArg(args, 'dir'));
  const out = path.resolve(requireArg(args, 'out'));

  const manifestPath = path.join(dir, 'cut_manifest.json');
  let summaries = [];
  const files = (await readdir(dir)).filter((f) => /^part-\d+\.summary\.json$/.test(f)).sort();
  for (const file of files) {
    const summary = await readJson(path.join(dir, file));
    summaries.push(summary);
  }

  // 段落起止从 cut_manifest 取，摘要里没有就补上
  let manifest = null;
  try {
    manifest = await readJson(manifestPath);
  } catch { /* 没有 manifest 也能跑 */ }
  if (manifest && manifest.parts) {
    for (const summary of summaries) {
      const part = manifest.parts.find((p) => p.part_id === summary.part_id);
      if (part) {
        if (summary.start === undefined) summary.start = part.start;
        if (summary.end === undefined) summary.end = part.end;
      }
    }
  }

  let candidates = [];
  if (args.candidates && args.candidates !== true) {
    const payload = await readJson(path.resolve(String(args.candidates)));
    candidates = payload.sections || [];
  }

  let title = '';
  if (args.title && args.title !== true) title = String(args.title);

  const skeleton = buildSkeleton({ summaries, candidates, title });
  await writeJson(out, skeleton);
  process.stdout.write(
    `[COMPOSE] sections=${skeleton.sections.length} points=${skeleton.stats.points} ` +
    `quotes=${skeleton.stats.quotes} images=${skeleton.stats.images} details=${skeleton.stats.details} ` +
    `orphans=${skeleton.stats.orphan_points} -> ${out}\n`
  );
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
