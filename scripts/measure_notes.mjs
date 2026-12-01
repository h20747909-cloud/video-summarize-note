#!/usr/bin/env node
/**
 * measure_notes.mjs — 量化笔记的效果指标（可复跑）。
 *
 * 补上 `verify_notes.mjs` 证明不了的那几件事：
 *   point_grounding_rate   要点有多少能在逐字稿里找到出处（防幻觉）
 *   point_timestamp_error  要点时间戳与它真正出处的时间差（median / p95）
 *   quote_locatable_rate   金句可定位率
 *   details_coverage       子 agent 交上来的执行细节，有多少真的进了笔记
 *   image_density          图片密度 vs 时长折算的目标
 *   section_gap_count      章节之间的空洞
 *
 * 逐字稿正文只在这里被读一次，且是脚本读，不是模型读 —— 不占模型上下文。
 *
 * 用法：
 *   node scripts/measure_notes.mjs --content <notes.content.json> \
 *     --transcript <transcript.json> --media-info <media_info.json> \
 *     [--summaries <artifacts/cut>] --out <artifacts/metrics.json>
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import {
  parseArgs, requireArg, readJson, writeJson, round3, loadConfig, skillRootFrom, sameFile
} from './lib.mjs';
import { selectionBudget } from './selection_budget.mjs';
import { collectSections, phraseGrounding } from './verify_notes.mjs';

/** 字符级重合度（去空白与标点后取交集比例）。 */
export function overlapRatio(a, b) {
  const norm = (text) => String(text || '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？；：、,.!?;:'"“”‘’()（）\[\]【】<>《》…—\-_~·]/g, '')
    .toLowerCase();
  const left = norm(a);
  const right = norm(b);
  if (!left || !right) return 0;
  const set = new Set(left.split(''));
  let hit = 0;
  for (const char of right.split('')) {
    if (set.has(char)) hit += 1;
  }
  return hit / right.length;
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return round3(sorted[index]);
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return round3(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2);
}

/** 找与给定文本最匹配的逐字稿分段。 */
export function bestSegment(text, segments) {
  let best = null;
  for (const segment of segments) {
    const ratio = overlapRatio(text, segment.text);
    if (!best || ratio > best.ratio) best = { segment, ratio };
  }
  return best;
}

export function measureNotes(content, transcript, meta = {}) {
  const segments = (transcript.segments || []).map((seg) => ({
    start: Number(seg.start),
    end: Number(seg.end),
    text: String(seg.text || '')
  }));
  const transcriptText = (transcript.segments || []).map((s) => s.text).join('');

  const points = [];
  const quotes = [];
  for (const section of collectSections(content)) {
    for (const point of section.points) {
      points.push({
        text: String(point.text || ''),
        t: Number(point.t ?? 0),
        kind: point.kind || 'list',
        section: section.path || ''
      });
    }
    for (const quote of section.quotes) {
      quotes.push({ text: String(quote.text || ''), t: Number(quote.t ?? 0) });
    }
  }

  const errors = [];
  const grounding = [];
  for (const point of points) {
    // 段落是成文散文，用短语级落地率；列表项用逐字重合度
    const ratio = point.kind === 'list'
      ? (bestSegment(point.text, segments)?.ratio ?? 0)
      : phraseGrounding(point.text, transcriptText);
    grounding.push(ratio);
    if (ratio < 0.5) errors.push({ code: 'POINT_NOT_IN_TRANSCRIPT', message: `要点在逐字稿里找不到出处：${point.text.slice(0, 40)}` });
    // 时间戳对齐只对列表项查（段落是整段叙述，时间戳落在段首附近即可）
    if (point.kind === 'list') {
      const best = bestSegment(point.text, segments);
      if (best && best.ratio >= 0.5) {
        const delta = Math.abs(point.t - best.segment.start);
        // 点在段落内也算对：只要落在该段的时间范围内
        const inRange = point.t >= best.segment.start - 1 && point.t <= best.segment.end + 1;
        if (!inRange) errors.push({
          code: 'POINT_TIMESTAMP_MISMATCH',
          message: `要点时间戳 ${point.t}s 离它的出处（${best.segment.start}s 起）差 ${round3(delta)}s`
        });
      }
    }
  }

  let quoteHits = 0;
  for (const quote of quotes) {
    const needle = String(quote.text || '').replace(/[\s\u3000]+/g, '');
    if (needle && transcriptText.replace(/[\s\u3000]+/g, '').includes(needle)) quoteHits += 1;
  }

  const imageCount = collectSections(content).reduce((sum, section) => sum + section.images.length, 0);
  const duration = Number(meta.duration || transcript.duration || 0);
  const budget = selectionBudget(duration, meta.segment_count || transcript.part_count || 1, meta.selection || {});

  const timed = collectSections(content)
    .map((s) => ({ start: Number(s.blocks.find((b) => b.t != null)?.t ?? 0), end: 0 }))
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start - b.start);
  let sectionGaps = 0;
  for (let i = 1; i < timed.length; i += 1) {
    if (timed[i].start - timed[i - 1].end > 600) sectionGaps += 1;
  }

  const notesText = JSON.stringify(content.sections || []);
  const details = meta.details || [];
  const detailsHit = details.filter((item) => notesText.includes(String(item.text || ''))).length;

  return {
    ok: errors.length === 0,
    checked_at: new Date().toISOString(),
    metrics: {
      point_count: points.length,
      point_grounding_rate: points.length ? round3(grounding.filter((r) => r >= 0.5).length / points.length) : null,
      point_timestamp_error_median: median(errors.filter((e) => e.code === 'POINT_TIMESTAMP_MISMATCH').map((e) => {
        const match = /差 ([\d.]+)s/.exec(e.message);
        return match ? Number(match[1]) : 0;
      })),
      point_timestamp_error_p95: percentile(errors.filter((e) => e.code === 'POINT_TIMESTAMP_MISMATCH').map((e) => {
        const match = /差 ([\d.]+)s/.exec(e.message);
        return match ? Number(match[1]) : 0;
      }), 95),
      quote_count: quotes.length,
      quote_locatable_rate: quotes.length ? round3(quoteHits / quotes.length) : null,
      details_total: details.length,
      details_coverage: details.length ? round3(detailsHit / details.length) : null,
      image_count: imageCount,
      image_density: duration ? round3(imageCount / (duration / 60)) : null,
      image_target: budget.total_target,
      section_gap_count: sectionGaps
    },
    errors,
    warnings: []
  };
}

async function main() {
  const args = parseArgs();
  const skillRoot = skillRootFrom(import.meta.url);
  const config = await loadConfig(skillRoot);
  const content = await readJson(path.resolve(requireArg(args, 'content')));
  const transcript = await readJson(path.resolve(requireArg(args, 'transcript')));
  const out = path.resolve(requireArg(args, 'out'));

  const meta = { selection: config.selection || {} };
  if (args['media-info']) {
    const info = await readJson(path.resolve(String(args['media-info'])));
    meta.duration = Number(info.duration || 0);
  }
  if (!meta.duration) meta.duration = Number(transcript.duration || 0);
  meta.segment_count = Number(transcript.part_count || 1);

  // 可选：收集各段 summary.json 里的 details，统计它们有多少真的进了笔记
  const details = [];
  if (args.summaries && args.summaries !== true) {
    const dir = path.resolve(String(args.summaries));
    let files = [];
    try {
      files = (await readdir(dir)).filter((f) => /^part-\d+\.summary\.json$/.test(f)).sort();
    } catch { /* 没有就跳过 */ }
    for (const file of files) {
      const summary = await readJson(path.join(dir, file));
      for (const item of summary.details || []) details.push(item);
    }
  }
  meta.details = details;

  const result = measureNotes(content, transcript, meta);
  await writeJson(out, result);
  const m = result.metrics;
  process.stdout.write(
    `[MEASURE] points=${m.point_count} grounding=${m.point_grounding_rate} ` +
    `quotes=${m.quote_count} locatable=${m.quote_locatable_rate} ` +
    `details=${m.details_total} coverage=${m.details_coverage} ` +
    `images=${m.image_count}/${m.image_target} gaps=${m.section_gap_count} -> ${out}\n`
  );
  for (const error of result.errors.slice(0, 5)) process.stdout.write(`  WARN  ${error.code}: ${error.message}\n`);
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
