#!/usr/bin/env node
/**
 * verify_notes.mjs — 结构化笔记与逐字稿的一致性校验。
 *
 * 检查项：
 *   quote_not_in_transcript   金句在逐字稿里找不到出处
 *   timestamp_out_of_range    时间戳超出视频时长
 *   image_missing             引用的图片文件不存在
 *   point_without_timestamp   要点缺少时间戳
 *   section_gap               章节之间存在超过 10 分钟的空洞
 *   empty_section             章节没有任何内容
 *   table_empty / table_row_mismatch  表格结构不对
 *
 * 笔记结构 v2 是「章 → 小节」树，v1 是平铺 sections[] —— 两种都能验。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { stat, readdir } from 'node:fs/promises';
import {
  parseArgs, requireArg, readJson, writeJson, normalizeText, loadConfig, skillRootFrom
} from './lib.mjs';
import { selectionBudget } from './selection_budget.mjs';

/** 字符级重合度：要点/金句有没有在逐字稿里留下痕迹。 */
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

/**
 * 短语级落地率：段落是成文散文，改写用词本就与原文不同，逐字重合度对散文没有意义。
 * 这里按「连续匹配段覆盖」算 —— 原文里能连着对上多少字：
 *   - CJK：相邻两字构成二元组，连续命中的二元组拼成一段匹配
 *   - 拉丁/数字：整词
 * 摘要里多出来的解释性用词不会被算作落地，但**成串出现的原文用词**会 ——
 * 编造的段落拿不到长匹配段，落地率自然低。
 */
export function phraseGrounding(text, transcriptText) {
  const source = String(text || '').replace(/[\s\u3000]+/g, '');
  const target = String(transcriptText || '').replace(/[\s\u3000]+/g, '').toLowerCase();
  if (!source) return 0;

  let contentChars = 0;
  let matchedChars = 0;

  // 拉丁词与数字：整词匹配
  const latinSource = source.match(/[A-Za-z0-9][A-Za-z0-9._+-]*/g) || [];
  const cjkSource = source.replace(/[A-Za-z0-9._+-]/g, '');
  for (const word of latinSource) {
    if (word.length < 2) continue;
    contentChars += word.length;
    if (target.includes(word.toLowerCase())) matchedChars += word.length;
  }

  // CJK：连续命中的二元组拼成匹配段（至少 3 个字才算真命中）
  const bigrams = [];
  for (let i = 0; i + 1 < cjkSource.length; i += 1) bigrams.push(cjkSource.slice(i, i + 2));
  contentChars += cjkSource.length;
  if (bigrams.length) {
    let run = 0;
    for (const bigram of bigrams) {
      if (target.includes(bigram.toLowerCase())) {
        run += 1;
      } else {
        if (run >= 2) matchedChars += run + 1;
        run = 0;
      }
    }
    if (run >= 2) matchedChars += run + 1;
  }

  if (!contentChars) return 0;
  return Math.min(1, matchedChars / contentChars);
}

async function fileExists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * 把笔记摊平成「小节」列表，两种结构都支持：
 *   v2: content.chapters[] -> { title, sections[] } -> { blocks[] }
 *   v1: content.sections[] -> { points[], quotes[], images[] }
 * 返回 [{ title, path, blocks, points, quotes, images }]
 */
export function collectSections(content) {
  const out = [];

  const pushBlocks = (label, path, blocks, fallback) => {
    const points = [];
    const quotes = [];
    const images = [];
    for (const block of blocks || []) {
      if (block.type === 'paragraph') {
        points.push({ text: block.text || '', t: block.t, kind: 'paragraph' });
      } else if (block.type === 'list') {
        for (const item of block.items || []) {
          points.push(typeof item === 'string'
            ? { text: item, t: null, kind: 'list' }
            : { text: item?.text || '', t: item?.t ?? null, kind: 'list' });
        }
      } else if (block.type === 'quote') {
        quotes.push({ text: block.text || '', t: block.t });
      } else if (block.type === 'image') {
        images.push({ file: block.file, caption: block.caption, t: block.t });
      }
    }
    // v1 格式：直接把平铺数组当成块
    for (const point of fallback?.points || []) {
      points.push(typeof point === 'string' ? { text: point, t: null } : point);
    }
    for (const quote of fallback?.quotes || []) {
      quotes.push(typeof quote === 'string' ? { text: quote, t: null } : quote);
    }
    for (const image of fallback?.images || []) {
      images.push(image);
    }
    out.push({ title: label, path: path.join(' → '), blocks: blocks || [], points, quotes, images });
  };

  const walk = (nodes, path, isChapter) => {
    for (const node of nodes || []) {
      const label = node.title || node.id || '未命名';
      const here = [...path, label];
      const isV2 = Array.isArray(node.blocks);
      // 章本身只放导语，正文在它的小节里 —— 章不是「小节」，不该被要求有内容块
      if (!isChapter) {
        pushBlocks(label, here, isV2 ? node.blocks : [], isV2 ? null : node);
      }
      walk(node.sections, here, false);
    }
  };

  if (Array.isArray(content.chapters)) {
    walk(content.chapters, [], true);
  } else if (Array.isArray(content.sections)) {
    walk(content.sections, [], false);
  }
  return out;
}

export async function verifyNotes(content, transcript, meta = {}) {
  const selection = meta.selection || {};
  const errors = [];
  const warnings = [];
  const duration = Number(meta.duration || 0);
  const transcriptText = normalizeText(
    (transcript.segments || []).map((s) => s.text).join('')
  );
  // 短语级落地检查用的原文（保留字词，只压掉空白）
  const rawTranscriptText = (transcript.segments || []).map((s) => s.text).join('');

  // details 通道：子 agent 不写就等于把命令名/文件名这类执行细节全丢了。
  // 以前没有任何校验，子 agent 完全不写也能全绿 —— 这里堵住这个静默失败。
  const summaries = meta.summaries || [];
  for (const summary of summaries) {
    const partId = summary.part_id || 'unknown';
    const details = summary.details || [];
    if (!details.length) {
      errors.push({
        code: 'DETAILS_EMPTY',
        message: `${partId} 没有交出任何 details —— 执行细节（命令名、文件名、具体数字）会全部丢失。`
      });
      continue;
    }
    for (const item of details) {
      if (!item || !item.text) {
        warnings.push({ code: 'DETAIL_EMPTY_TEXT', message: `${partId} 有 details 条目缺少 text。` });
      }
    }
  }

  // 选图预算按视频时长折算：旧版是固定条数（按 7 分钟一段设计），长视频会严重不够
  const segmentCount = Number(meta.segment_count || transcript.part_count || 1);
  const budget = selectionBudget(duration, segmentCount, selection);
  const perSectionMax = budget.per_section_max;
  const totalMax = budget.total_max;
  const totalMin = budget.total_floor ?? budget.total_min;
  const totalTarget = budget.total_target;
  const groundingMin = Number((meta.notes || {}).grounding_min_ratio ?? 0.5);

  const sections = collectSections(content);
  if (!sections.length) errors.push({ code: 'NO_SECTIONS', message: '笔记没有任何章节。' });

  for (const section of sections) {
    const label = section.path;
    if (!section.blocks.length && !section.points.length) {
      errors.push({ code: 'EMPTY_SECTION', message: `小节「${label}」没有任何内容。` });
    }
    for (const point of section.points) {
      if (point.t === undefined || point.t === null) {
        warnings.push({ code: 'POINT_WITHOUT_TIMESTAMP', message: `小节「${label}」有条目缺少时间戳。` });
      } else if (duration && (point.t < 0 || point.t > duration + 1)) {
        errors.push({ code: 'TIMESTAMP_OUT_OF_RANGE', message: `小节「${label}」时间戳 ${point.t}s 超出时长 ${duration}s。` });
      }
      // 要点在逐字稿里找不到出处 —— 可能是幻觉，也可能是概括得离原文太远
      // 段落是成文散文，改写用词本就不同，用短语级落地率判断；列表项仍用逐字重合度
      if (rawTranscriptText && point.text) {
        const ratio = point.kind === 'list'
          ? overlapRatio(point.text, transcriptText)
          : phraseGrounding(point.text, rawTranscriptText);
        if (ratio < groundingMin) {
          warnings.push({
            code: 'POINT_NOT_IN_TRANSCRIPT',
            message: `小节「${label}」的要点在逐字稿里落地率只有 ${ratio.toFixed(2)}（阈值 ${groundingMin}）：${String(point.text || '').slice(0, 40)}`
          });
        }
      }
    }
    for (const quote of section.quotes) {
      const needle = normalizeText(quote.text || '');
      if (needle && transcriptText && !transcriptText.includes(needle)) {
        errors.push({
          code: 'QUOTE_NOT_IN_TRANSCRIPT',
          message: `小节「${label}」的金句在逐字稿中找不到出处：${String(quote.text).slice(0, 40)}`
        });
      }
      if (quote.t !== undefined && quote.t !== null && duration && (quote.t < 0 || quote.t > duration + 1)) {
        errors.push({ code: 'TIMESTAMP_OUT_OF_RANGE', message: `小节「${label}」金句时间戳 ${quote.t}s 超出时长。` });
      }
    }
    for (const image of section.images) {
      if (!image.file) {
        errors.push({ code: 'IMAGE_MISSING', message: `小节「${label}」有图片条目缺少 file 字段。` });
      } else if (!(await fileExists(image.file))) {
        errors.push({ code: 'IMAGE_MISSING', message: `小节「${label}」引用的图片不存在：${image.file}` });
      }
      if (image.t !== undefined && image.t !== null && duration && (image.t < 0 || image.t > duration + 1)) {
        errors.push({ code: 'TIMESTAMP_OUT_OF_RANGE', message: `小节「${label}」图片时间戳 ${image.t}s 超出时长。` });
      }
    }
    // 表格结构：表头不能空，每行列数要和表头一致
    for (const block of section.blocks || []) {
      if (block.type !== 'table') continue;
      const width = (block.headers || []).length;
      if (!width) {
        errors.push({ code: 'TABLE_EMPTY', message: `小节「${label}」有一个表格没有表头。` });
      }
      for (const row of block.rows || []) {
        if ((row || []).length !== width) {
          errors.push({
            code: 'TABLE_ROW_MISMATCH',
            message: `小节「${label}」的表格有一行列数是 ${(row || []).length}，表头是 ${width}。`
          });
        }
      }
      if (block.t !== undefined && block.t !== null && duration && (block.t < 0 || block.t > duration + 1)) {
        errors.push({ code: 'TIMESTAMP_OUT_OF_RANGE', message: `小节「${label}」表格时间戳 ${block.t}s 超出时长。` });
      }
    }
  }

  const perSection = perSectionMax;
  let totalImages = 0;
  for (const section of sections) {
    const count = section.images.length;
    totalImages += count;
    if (count > perSection) {
      warnings.push({
        code: 'IMAGE_COUNT_OUT_OF_RANGE',
        message: `小节「${section.path}」有 ${count} 张图，超过每章上限 ${perSection} 张。`
      });
    }
  }
  if (totalImages > totalMax) {
    warnings.push({
      code: 'IMAGE_COUNT_OUT_OF_RANGE',
      message: `全篇 ${totalImages} 张图，超过总上限 ${totalMax} 张。`
    });
  }
  if (totalImages < totalMin) {
    warnings.push({
      code: 'IMAGE_COUNT_OUT_OF_RANGE',
      message: `全篇只有 ${totalImages} 张图，低于建议下限 ${totalMin} 张。`
    });
  }
  // 相对目标密度：少了太多说明选图太稀，太多说明塞太满
  if (totalTarget > 0 && totalImages < Math.ceil(totalTarget * 0.5)) {
    warnings.push({
      code: 'IMAGE_DENSITY_LOW',
      message: `全篇 ${totalImages} 张图，低于按时长折算的目标 ${totalTarget} 张（${budget.minutes} 分钟 × ${budget.images_per_minute}/分钟）。`
    });
  }

  const timed = sections
    .map((s) => ({
      start: Number(s.blocks.find((b) => b.t !== undefined && b.t !== null)?.t ?? s.points.find((p) => p.t != null)?.t ?? 0),
      end: 0
    }))
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start - b.start);
  for (let i = 1; i < timed.length; i += 1) {
    const gap = timed[i].start - timed[i - 1].end;
    if (gap > 600) {
      warnings.push({
        code: 'SECTION_GAP',
        message: `章节之间存在 ${Math.round(gap / 60)} 分钟未覆盖区间。`
      });
    }
  }

  return {
    ok: errors.length === 0,
    checked_at: new Date().toISOString(),
    stats: {
      sections: sections.length,
      points: sections.reduce((n, s) => n + s.points.length, 0),
      quotes: sections.reduce((n, s) => n + s.quotes.length, 0),
      images: sections.reduce((n, s) => n + s.images.length, 0),
      transcript_segments: (transcript.segments || []).length,
      images_total: totalImages,
      image_budget: budget
    },
    errors,
    warnings
  };
}

async function main() {
  const args = parseArgs();
  const content = await readJson(path.resolve(requireArg(args, 'content')));
  const transcript = await readJson(path.resolve(requireArg(args, 'transcript')));
  const out = path.resolve(requireArg(args, 'out'));
  let meta = {};
  if (args['media-info']) meta = await readJson(path.resolve(String(args['media-info'])));
  const config = await loadConfig(skillRootFrom(import.meta.url));
  meta.selection = config.selection || {};
  meta.notes = config.notes || {};
  if (!meta.duration) meta.duration = Number(transcript.duration || 0);
  if (!meta.segment_count) meta.segment_count = Number(transcript.part_count || 1);

  // 可选：把各段 summary.json 读进来，才能校验 details 通道
  if (args.summaries && args.summaries !== true) {
    const dir = path.resolve(String(args.summaries));
    const summaries = [];
    let files = [];
    try {
      files = (await readdir(dir)).filter((f) => /^part-\d+\.summary\.json$/.test(f)).sort();
    } catch { /* 没有 summary 就不校验 details */ }
    for (const file of files) {
      summaries.push(await readJson(path.join(dir, file)));
    }
    meta.summaries = summaries;
  }

  const result = await verifyNotes(content, transcript, meta);
  await writeJson(out, result);
  process.stdout.write(`[VERIFY] ok=${result.ok} errors=${result.errors.length} warnings=${result.warnings.length} -> ${out}\n`);
  for (const error of result.errors) process.stdout.write(`  ERROR ${error.code}: ${error.message}\n`);
  for (const warning of result.warnings) process.stdout.write(`  WARN  ${warning.code}: ${warning.message}\n`);
  if (!result.ok) process.exitCode = 1;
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
