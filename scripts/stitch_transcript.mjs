#!/usr/bin/env node
/**
 * stitch_transcript.mjs — 把各段的逐字稿拼成完整逐字稿。
 *
 * 规则：
 *   1. 按 part 顺序读取 part-NN.transcript.json（缺失时降级用 part-NN.asr.json）
 *   2. 重叠区去重：后一段中点落在前一段结束时间之前的分段判为重复，丢弃
 *   3. 边界检测：前段末句未结句且后段首句未起新句 -> 标记 needs_join
 *   4. 输出 transcript.json（机器可读）+ transcript.md（人读）
 *
 * 时间戳在 ASR 阶段已加过全局偏移，这里只做排序与去重，不再做偏移换算。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import {
  parseArgs, requireArg, readJson, writeJson, writeText, formatTimestamp, round3,
  loadConfig, skillRootFrom
} from './lib.mjs';

const TERMINATORS = /[。！？!?；;…]$/;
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

function renderMarkdown(segments, meta) {
  const lines = [];
  lines.push(`# 逐字稿 — ${meta.title || meta.source || '未命名视频'}`);
  lines.push('');
  lines.push(`- 来源：\`${meta.source || 'unknown'}\``);
  lines.push(`- 时长：${formatTimestamp(meta.duration || 0)}`);
  lines.push(`- 分段数：${meta.part_count ?? 0}（重叠 ${meta.overlap_seconds ?? 0}s 已去重）`);
  if (meta.degraded_parts && meta.degraded_parts.length) {
    lines.push(`- ⚠️ 未纠错段：${meta.degraded_parts.join(', ')}`);
  }
  const asrOnly = (meta.correction_modes || []).filter((item) => item.mode === 'asr_only').map((item) => item.part_id);
  if (asrOnly.length) {
    lines.push(`- 纠错方式：${asrOnly.join(', ')} 无内嵌字幕轨，仅靠本地转写 + 低置信重转（无双路比对）`);
  }
  lines.push('');
  lines.push('> 时间戳为视频全局时间；`[字幕]` 表示由内嵌字幕轨修正，`[ASR]` 表示语音识别结果，`[修正]` 表示模型依据视频主题做了纠错。');
  lines.push('');
  lines.push('---');
  lines.push('');

  for (const seg of segments) {
    const speaker = seg.speaker ? `**${seg.speaker}**：` : '';
    const tag = seg.source && seg.source !== 'asr' ? ` \`[${seg.source}]\`` : '';
    lines.push(`- \`${formatTimestamp(seg.start)}\` ${speaker}${seg.text}${tag}`);
    if (seg.note) {
      lines.push(`  - 修订说明：${seg.note}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const args = parseArgs();
  const dir = path.resolve(requireArg(args, 'dir'));
  const manifest = await readJson(path.resolve(requireArg(args, 'manifest')));
  const outJson = path.resolve(requireArg(args, 'out'));
  const outMd = path.resolve(requireArg(args, 'md'));

  const parts = [];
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
    try {
      const summary = await readJson(path.join(dir, `${part.part_id}.summary.json`));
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
  }

  const config = await loadConfig(skillRootFrom(import.meta.url));
  const { segments, boundaries } = dedupeSegments(parts);
  const meta = {
    source: manifest.media,
    duration: manifest.parts.length ? manifest.parts[manifest.parts.length - 1].end : 0,
    part_count: parts.length,
    overlap_seconds: (config.segmentation && config.segmentation.overlap_seconds) || 0,
    degraded_parts: parts.filter((p) => p.degraded).map((p) => p.part_id),
    correction_modes: parts.map((p) => ({ part_id: p.part_id, mode: p.correction_mode }))
  };

  await writeJson(outJson, { ...meta, segments, boundaries });
  await writeText(outMd, renderMarkdown(segments, meta));
  process.stdout.write(
    `[STITCH] segments=${segments.length} parts=${parts.length} ` +
    `boundaries=${boundaries.length} degraded=${meta.degraded_parts.join(',') || 'none'} -> ${outMd}\n`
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
