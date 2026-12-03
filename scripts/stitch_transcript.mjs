#!/usr/bin/env node
/**
 * stitch_transcript.mjs — 把各段的逐字稿拼成完整逐字稿，并渲染成人能读的「文字稿」。
 *
 * 规则：
 *   1. 按 part 顺序读取 part-NN.transcript.json（缺失时降级用 part-NN.asr.json）
 *   2. 重叠区去重：后一段中点落在前一段结束时间之前的分段判为重复并丢弃
 *   3. 边界检测：前段末句未结句且后段首句未起新句 -> 标记 needs_join
 *   4. 小节合并：子 agent 给出的小节（标题 + 时间范围）按时间排序、跨段对齐
 *   5. 成段：分段按标点与停顿拼成段落，段落带起始时间戳
 *   6. 输出 transcript.json（机器可读）+ transcript.md（人读文字稿）
 *
 * 时间戳在 ASR 阶段已加过全局偏移，这里只做排序与去重，不再做偏移换算。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import {
  parseArgs, requireArg, readJson, writeJson, writeText, formatTimestamp, formatRange,
  round3, loadConfig, skillRootFrom, normalizeText, joinSegmentTexts
} from './lib.mjs';

const TERMINATORS = /[。！？!?；;…]["'”』」]?$/;
const CONTINUATION = /^[，,、。．.；;：:）)】」”"']/;

export function dedupeSegments(parts) {
  const kept = [];
  const boundaries = [];
  let prevEnd = null;
  let prevPartId = null;

  for (const part of parts) {
    const list = part.segments || [];
    const keptHere = [];
    for (const seg of list) {
      const midpoint = (Number(seg.start) + Number(seg.end)) / 2;
      if (prevEnd !== null && midpoint < prevEnd) continue; // 重叠区重复
      keptHere.push(seg);
    }

    if (kept.length && keptHere.length) {
      const left = kept[kept.length - 1];
      const right = keptHere[0];
      const needsJoin = !TERMINATORS.test(String(left.text || '').trim()) && !CONTINUATION.test(String(right.text || '').trim());
      boundaries.push({
        between: [prevPartId, part.part_id],
        at: round3(right.start),
        left_tail: String(left.text || '').slice(-60),
        right_head: String(right.text || '').slice(0, 60),
        needs_join: needsJoin
      });
    }

    kept.push(...keptHere);
    if (keptHere.length) {
      prevEnd = Number(keptHere[keptHere.length - 1].end);
      prevPartId = part.part_id;
    }
  }
  return { segments: kept, boundaries };
}

/**
 * 某个小节该渲染哪些分段。
 * 区间是左闭右开；最后一个小节兜住结尾（子 agent 给的 end 可能比最后一段的 end 早）。
 */
export function segmentsInSection(segments, sections, index) {
  const section = sections[index];
  if (!section) return [];
  const isLast = index === sections.length - 1;
  return segments.filter((seg) => {
    const start = Number(seg.start);
    return start >= section.start && (start < section.end || isLast);
  });
}

/**
 * 把小节之间的空档并进前一小节。
 * 不这么做，落在空档里的分段会被区间筛选直接丢掉 —— 文字稿里少掉一段内容，
 * 而 transcript.json 里还在，两边对不上。
 */
export function closeSectionGaps(sections) {
  for (let i = 0; i + 1 < sections.length; i += 1) {
    if (sections[i].end < sections[i + 1].start) {
      sections[i].end = round3(sections[i + 1].start);
    }
  }
  return sections;
}

/** 子 agent 一个可用小节都没给时，兜一个覆盖全篇的小节 —— 否则文字稿只剩标题。 */
export function fallbackSection(segments, partIds = []) {
  if (!segments.length) return null;
  return {
    id: 'sec-01',
    index: 0,
    title: '全文',
    start: round3(Number(segments[0].start)),
    end: round3(Number(segments[segments.length - 1].end)),
    part_ids: [...new Set(partIds)],
    paragraphs: [],
    keypoints: [],
    quotes: [],
    tables: [],
    emphasis: [],
    gaps: [],
    images: []
  };
}

/**
 * 覆盖率门禁：去重后的每个分段必须**恰好**落在一个小节里。
 * 落不到 = 文字稿会缺内容；落进两个小节 = 内容重复。返回不合规的分段。
 */
export function coverageIssues(segments, sections) {
  const counts = new Map();
  sections.forEach((_, index) => {
    for (const seg of segmentsInSection(segments, sections, index)) {
      counts.set(seg, (counts.get(seg) || 0) + 1);
    }
  });
  return segments
    .map((seg) => ({ segment: seg, assigned: counts.get(seg) || 0 }))
    .filter((entry) => entry.assigned !== 1);
}

/** 两个小节标题是否指同一话题（去标点后比较）。 */
export function sameTopic(a, b) {
  const left = normalizeText(a);
  const right = normalizeText(b);
  if (!left || !right) return false;
  if (left === right) return true;
  // 一方是另一方的前缀（切段处把同一个话题写成了两种说法）
  return left.length >= 4 && right.length >= 4
    && (left.startsWith(right) || right.startsWith(left));
}

/**
 * 合并各段的小节。子 agent 给的小节带全局时间范围，跨段时：
 *   - 标题指同一话题 -> 合成一个小节
 *   - 标题不同 -> 把后一小节的起点裁到前一小节终点之后（重叠区的内容已由前段保留）
 */
export function mergeSections(partSections) {
  const usable = (partSections || [])
    .map((entry) => ({
      ...entry,
      title: String(entry.title || '').trim(),
      start: Number(entry.start),
      end: Number(entry.end)
    }))
    .filter((entry) => entry.title && Number.isFinite(entry.start) && Number.isFinite(entry.end) && entry.end > entry.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const merged = [];
  for (const entry of usable) {
    const prev = merged[merged.length - 1];
    if (prev && entry.start <= prev.end) {
      if (sameTopic(prev.title, entry.title)) {
        prev.end = Math.max(prev.end, entry.end);
        prev.sources.push(entry);
        continue;
      }
      // 话题不同但时间重叠：重叠区内容已由前一小节保留，后一小节从重叠结束处开始
      const clipped = { ...entry, start: prev.end };
      if (clipped.end <= clipped.start) continue; // 整段都落在重叠区里
      merged.push({ title: entry.title, start: clipped.start, end: clipped.end, sources: [clipped] });
      continue;
    }
    merged.push({ title: entry.title, start: entry.start, end: entry.end, sources: [entry] });
  }
  return merged;
}

/**
 * 把逐字稿分拼成段落。
 * 断段条件：累计长度到上限时优先在**最近的句末标点**断开，找不到句末就硬断；
 * 相邻分段之间静默太久也断段。
 */
export function assembleParagraphs(segments, options = {}) {
  const maxChars = Number(options.max_chars ?? 260);
  const minChars = Number(options.min_chars ?? 40);
  const gapSeconds = Number(options.gap_seconds ?? 1.5);

  const paragraphs = [];
  let buffer = [];

  const take = (count) => buffer.splice(0, count);
  const charsOf = (list) => list.reduce((n, seg) => n + String(seg.text || '').length, 0);

  const flush = (list, force) => {
    if (!list.length) return;
    const text = joinSegmentTexts(list.map((seg) => seg.text));
    if (!text) return;
    if (!force && text.length < minChars) return; // 太碎，先攒着
    const sources = [...new Set(list.map((seg) => seg.source || 'asr'))];
    const speaker = list.find((seg) => seg.speaker)?.speaker || null;
    paragraphs.push({
      t: Number(list[0].start),
      end: Number(list[list.length - 1].end),
      text,
      sources,
      speaker
    });
  };

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (buffer.length) {
      const prev = buffer[buffer.length - 1];
      const gap = Number(seg.start) - Number(prev.end);
      if (gap >= gapSeconds) flush(take(buffer.length), true);
    }
    buffer.push(seg);

    if (charsOf(buffer) < maxChars) continue;

    // 到长度上限了：在最近的句末标点处断，找不到就硬断
    let cut = -1;
    for (let k = buffer.length - 1; k >= 0; k -= 1) {
      if (TERMINATORS.test(String(buffer[k].text || '').trim())) {
        cut = k + 1;
        break;
      }
    }
    if (cut > 0) {
      const head = buffer.slice(0, cut);
      buffer = buffer.slice(cut);
      flush(head, true);
    } else {
      flush(take(buffer.length), true);
    }
  }
  flush(take(buffer.length), true);
  return paragraphs;
}

/** 把金句从段落里摘出来做引用块：返回 [{kind:'paragraph'|'quote', text, t}]。 */
export function liftQuotes(paragraphs, quotes) {
  const items = paragraphs.map((para) => ({ kind: 'paragraph', text: para.text, t: para.t, end: para.end, sources: para.sources, speaker: para.speaker }));
  const remaining = (quotes || []).map((quote) => ({
    text: String(quote.text || ''),
    t: quote.t !== undefined && quote.t !== null ? Number(quote.t) : null
  })).filter((quote) => quote.text);

  for (const quote of remaining) {
    let placed = false;
    for (const item of items) {
      if (item.kind !== 'paragraph') continue;
      const index = item.text.indexOf(quote.text);
      if (index === -1) continue;
      const before = item.text.slice(0, index).trim();
      const after = item.text.slice(index + quote.text.length).trim();
      const quoteTime = quote.t ?? item.t;
      const replacement = [];
      if (before) replacement.push({ ...item, text: before });
      replacement.push({ kind: 'quote', text: quote.text, t: quoteTime, end: item.end, sources: item.sources, speaker: item.speaker });
      // 摘掉金句后剩下的半段，时间戳要跟着金句走 —— 否则两段会顶着同一个时间戳
      if (after) replacement.push({ ...item, text: after, t: quoteTime });
      items.splice(items.indexOf(item), 1, ...replacement);
      placed = true;
      break;
    }
    if (!placed) {
      items.push({ kind: 'quote', text: quote.text, t: quote.t, end: quote.t, sources: [], speaker: null });
    }
  }
  return items;
}

/** 给段落里的原句加粗。返回加粗命中的条数。 */
export function applyEmphasis(text, emphasisList) {
  let hits = 0;
  let out = text;
  for (const entry of emphasisList || []) {
    const needle = String(entry?.text || '').trim();
    if (!needle) continue;
    const index = out.indexOf(needle);
    if (index === -1) continue;
    out = `${out.slice(0, index)}**${needle}**${out.slice(index + needle.length)}`;
    hits += 1;
  }
  return { text: out, hits };
}

/** 加粗后句子之间要留空隙，否则 **……**紧贴下一句会糊在一起。 */
export function spaceAfterEmphasis(text) {
  return text.replace(/\*\*(.+?)\*\*(?=\S)/g, '**$1** ');
}

function sourceMarker(sources) {
  const marks = (sources || []).filter((source) => source && source !== 'asr');
  if (!marks.length) return '';
  const labels = { subtitle: '字幕', merged: '双路', corrected: '修正' };
  return `〔${marks.map((source) => labels[source] || source).join('/')}〕`;
}

/** 把逐字稿渲染成「文字稿」：分节标题带时间范围，段落成文。 */
export function renderTranscript({ title, sections, itemsBySection, meta = {}, options = {} }) {
  const gapMarker = options.gap_marker || '转写断点';
  const lines = [];
  lines.push(`# ${title || '逐字稿'}`);
  lines.push('');
  const bits = [];
  if (meta.source) bits.push(`来源 \`${meta.source}\``);
  if (meta.duration) bits.push(`时长 ${formatTimestamp(meta.duration)}`);
  if (meta.part_count) bits.push(`${meta.part_count} 段`);
  if (bits.length) lines.push(`> 文字稿 · ${bits.join(' · ')}`);
  lines.push('');
  lines.push('> 段落以 `[mm:ss]` 标出起点，可据此跳回原视频；`〔字幕〕`/`〔双路〕`/`〔修正〕` 标出该段的来源。');
  lines.push('');
  lines.push('---');
  lines.push('');

  sections.forEach((section, index) => {
    lines.push(`## ${section.title}（${formatRange(section.start, section.end)}）`);
    lines.push('');
    const items = itemsBySection[index] || [];
    const pendingGaps = [...(section.gaps || [])].sort((a, b) => Number(a.at) - Number(b.at));
    let lastSpeaker = null;
    for (const item of items) {
      while (pendingGaps.length && pendingGaps[0].at <= item.t) {
        const gap = pendingGaps.shift();
        lines.push(`> **${gapMarker}**　${gap.note || '此处没有转写内容。'}`);
        lines.push('');
      }
      if (item.kind === 'quote') {
        lines.push(`> ${item.text}`);
        lines.push('');
        continue;
      }
      const emphasised = applyEmphasis(item.text, options.emphasisBySection?.[index] || []);
      const marker = sourceMarker(item.sources);
      // 说话人变了才标一次 —— 逐句都标会把正文搅碎
      const speaker = item.speaker && item.speaker !== lastSpeaker ? `**${item.speaker}**： ` : '';
      if (item.speaker) lastSpeaker = item.speaker;
      const body = spaceAfterEmphasis(emphasised.text);
      lines.push(`\`[${formatTimestamp(item.t)}]\` ${speaker}${body}${marker ? ` ${marker}` : ''}`);
      lines.push('');
    }
    while (pendingGaps.length) {
      const gap = pendingGaps.shift();
      lines.push(`> **${gapMarker}**　${gap.note || '此处没有转写内容。'}`);
      lines.push('');
    }
    lines.push('---');
    lines.push('');
  });

  return lines.join('\n');
}

async function main() {
  const args = parseArgs();
  const dir = path.resolve(requireArg(args, 'dir'));
  const manifest = await readJson(path.resolve(requireArg(args, 'manifest')));
  const outJson = path.resolve(requireArg(args, 'out'));
  const outMd = path.resolve(requireArg(args, 'md'));
  const skillRoot = skillRootFrom(import.meta.url);
  const config = await loadConfig(skillRoot);
  const narrative = config.narrative || {};

  const parts = [];
  const partSections = [];
  for (const part of manifest.parts) {
    const primary = path.join(dir, `${part.part_id}.transcript.json`);
    const fallback = path.join(dir, `${part.part_id}.asr.json`);
    let payload = null;
    let source = 'asr';
    let degraded = false;
    try {
      payload = await readJson(primary);
      source = 'worker';
    } catch {
      try {
        payload = await readJson(fallback);
        source = 'asr';
        degraded = true;
      } catch {
        payload = { segments: [] };
        source = 'missing';
        degraded = true;
      }
    }
    // 纠错模式：有字幕轨才是双路比对，没有就是只靠 ASR（+低置信重转）。
    // 以前这件事在产物里看不出来 —— 缺字段就按 asr_only 算。
    let correctionMode = null;
    let summary = null;
    try {
      summary = await readJson(path.join(dir, `${part.part_id}.summary.json`));
      correctionMode = summary.correction_mode || 'asr_only';
    } catch {
      correctionMode = degraded ? 'missing' : 'asr_only';
    }
    parts.push({
      part_id: part.part_id,
      start: part.start,
      end: part.end,
      source,
      degraded,
      correction_mode: correctionMode,
      segments: payload.segments || []
    });

    // 子 agent 给的小节（标题 + 时间范围）
    for (const section of (summary && summary.sections) || []) {
      partSections.push({
        part_id: part.part_id,
        title: section.title,
        start: section.start,
        end: section.end,
        paragraphs: section.paragraphs || [],
        keypoints: section.keypoints || [],
        quotes: section.quotes || [],
        tables: section.tables || [],
        emphasis: section.emphasis || [],
        gaps: section.gaps || [],
        images: section.images || []
      });
    }
  }

  const { segments, boundaries } = dedupeSegments(parts);
  const sections = mergeSections(partSections).map((section, index) => ({
    id: `sec-${String(index + 1).padStart(2, '0')}`,
    index,
    title: section.title,
    start: round3(section.start),
    end: round3(section.end),
    part_ids: [...new Set(section.sources.map((item) => item.part_id))],
    paragraphs: section.sources.flatMap((item) => item.paragraphs || []),
    keypoints: section.sources.flatMap((item) => item.keypoints || []),
    quotes: section.sources.flatMap((item) => item.quotes || []),
    tables: section.sources.flatMap((item) => item.tables || []),
    emphasis: section.sources.flatMap((item) => item.emphasis || []),
    gaps: section.sources.flatMap((item) => item.gaps || []),
    images: section.sources.flatMap((item) => item.images || [])
  }));

  // 小节覆盖不到的分段（首尾留白）也要有去处
  if (sections.length && segments.length) {
    const first = sections[0];
    const last = sections[sections.length - 1];
    if (segments[0].start < first.start) first.start = round3(segments[0].start);
    if (segments[segments.length - 1].end > last.end) last.end = round3(segments[segments.length - 1].end);
  }
  // 渲染用的小节是**另一份副本**：补兜底小节、把空档并进前一小节。
  // 不动写进 transcript.json 的 sections —— compose_sections.mjs 读它来搭笔记骨架，
  // 还靠「sections 为空」判断要不要退回静音候选切点（suggest_sections）。
  // 往里塞一个合成小节会让总结稿分章退化成单章。
  const renderSections = sections.map((section) => ({ ...section }));
  if (!renderSections.length && segments.length) {
    renderSections.push(fallbackSection(segments, parts.map((part) => part.part_id)));
  }
  closeSectionGaps(renderSections);

  // 引用与加粗按**时间戳**归到所在小节 —— 声明它的那一段不一定就是它落在的那一段
  const allQuotes = renderSections.flatMap((section) => section.quotes);
  const allEmphasis = renderSections.flatMap((section) => section.emphasis);
  const sectionOf = (t) => {
    if (t === undefined || t === null) return null;
    const time = Number(t);
    return renderSections.find((section) => time >= section.start && time < section.end)
      || renderSections[renderSections.length - 1]
      || null;
  };
  const quotesBySection = renderSections.map(() => []);
  for (const quote of allQuotes) {
    const owner = sectionOf(quote.t);
    if (owner) quotesBySection[renderSections.indexOf(owner)].push(quote);
  }
  const emphasisBySection = renderSections.map(() => []);
  for (const item of allEmphasis) {
    const owner = sectionOf(item.t);
    if (owner) emphasisBySection[renderSections.indexOf(owner)].push(item);
  }

  const itemsBySection = renderSections.map((_, sectionIndex) => {
    const inSection = segmentsInSection(segments, renderSections, sectionIndex);
    const paragraphs = assembleParagraphs(inSection, {
      max_chars: narrative.paragraph_max_chars,
      min_chars: narrative.paragraph_min_chars,
      gap_seconds: narrative.paragraph_gap_seconds
    });
    return liftQuotes(paragraphs, quotesBySection[sectionIndex]);
  });

  const issues = coverageIssues(segments, renderSections);

  const meta = {
    source: manifest.media,
    duration: manifest.parts.length ? manifest.parts[manifest.parts.length - 1].end : 0,
    part_count: parts.length,
    overlap_seconds: (config.segmentation && config.segmentation.overlap_seconds) || 0,
    degraded_parts: parts.filter((p) => p.degraded).map((p) => p.part_id),
    correction_modes: parts.map((p) => ({ part_id: p.part_id, mode: p.correction_mode })),
    coverage: { segments: segments.length, issues: issues.length }
  };

  // transcript.json 是机器可读的完整数据（分段一条不少），先落盘方便排查
  await writeJson(outJson, { ...meta, sections, segments, boundaries });

  // 门禁：分段必须恰好落在一个小节里。落不到会缺内容，落进两个小节会重复 ——
  // 这种残缺稿不写出去，直接失败，让调用方去修子 agent 的 sections[] 时间范围。
  if (issues.length) {
    const sample = issues.slice(0, 3)
      .map((item) => `#${item.segment.index ?? '?'}@${item.segment.start}s×${item.assigned}`)
      .join(', ');
    process.stderr.write(
      `[STITCH] 覆盖率校验失败：${issues.length}/${segments.length} 个分段没有恰好落在一个小节里（${sample}）。\n` +
      '文字稿未写出。检查各段 summary.json 的 sections[] 时间范围是否覆盖全段。\n'
    );
    process.exitCode = 1;
    return;
  }

  let title = meta.source || '逐字稿';
  if (args['media-info'] && args['media-info'] !== true) {
    try {
      const info = await readJson(path.resolve(String(args['media-info'])));
      // 标题用文件名（去掉目录与扩展名），不用完整路径 —— 路径进标题很难看
      title = info.title || path.basename(String(info.input || meta.source || '')).replace(/\.[^.]+$/, '') || title;
    } catch { /* 没有 media-info 就用来源名当标题 */ }
  }
  await writeText(outMd, renderTranscript({
    title,
    sections: renderSections,
    itemsBySection,
    meta,
    options: { ...narrative, emphasisBySection }
  }));
  process.stdout.write(
    `[STITCH] segments=${segments.length} parts=${parts.length} sections=${renderSections.length} ` +
    `boundaries=${boundaries.length} degraded=${meta.degraded_parts.join(',') || 'none'} ` +
    `coverage=ok -> ${outMd}\n`
  );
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
