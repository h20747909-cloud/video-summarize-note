#!/usr/bin/env node
/**
 * suggest_sections.mjs — 从逐字稿里给章节候选切点。
 *
 * 为什么需要：章节划分原来完全靠主 agent 凭各段摘要自由发挥，它拿不到时间轴上的
 * 切点依据，只能猜。脚本按两条规则给候选：
 *   1. 静音间隔 gap = next.start - cur.end，gap >= min_gap_seconds 就是候选切点；
 *   2. 超过 max_section_seconds 的长段强切一刀（防止没有停顿的长段落撑爆单章）。
 *
 * 只给「候选 + 证据」，不给结论 —— 静音不等于主题转折（可能只是换气），最终怎么合
 * 由主 agent 判断。证据带 left_tail / right_head，够它判断。
 *
 * 用法：
 *   node scripts/suggest_sections.mjs --transcript <transcript.json> --out <candidates.json>
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import {
  parseArgs, requireArg, readJson, writeJson, round3, loadConfig, skillRootFrom, sameFile
} from './lib.mjs';

export const DEFAULT_SECTIONS_CONFIG = {
  min_gap_seconds: 8,
  max_section_seconds: 600,
  min_section_seconds: 60,
  context_chars: 60
};

function tailOf(segment, length) {
  return String(segment?.text || '').trim().slice(-length);
}

function headOf(segment, length) {
  return String(segment?.text || '').trim().slice(0, length);
}

/**
 * @param {object[]} segments 逐字稿分段（全局时间）
 * @param {object} cfg sections 段配置
 */
export function suggestSections(segments, cfg = {}) {
  const options = { ...DEFAULT_SECTIONS_CONFIG, ...cfg };
  const minGap = Number(options.min_gap_seconds);
  const maxSection = Number(options.max_section_seconds);
  const minSection = Number(options.min_section_seconds);
  const contextChars = Number(options.context_chars);
  const list = (segments || [])
    .map((seg) => ({ start: Number(seg.start), end: Number(seg.end), text: String(seg.text || '') }))
    .filter((seg) => Number.isFinite(seg.start) && Number.isFinite(seg.end))
    .sort((a, b) => a.start - b.start);

  if (!list.length) return { sections: [], candidates: [] };

  const total = list[list.length - 1].end;
  const candidates = [];

  for (let i = 1; i < list.length; i += 1) {
    const prev = list[i - 1];
    const cur = list[i];
    const gap = round3(cur.start - prev.end);
    if (gap >= minGap) {
      candidates.push({
        at: round3(prev.end),
        reason: 'silence_gap',
        evidence: {
          gap_seconds: gap,
          left_tail: tailOf(prev, contextChars),
          right_head: headOf(cur, contextChars)
        }
      });
    }
  }

  // 长段强切：先用静音候选做切点，再把超过上限的段落按上限切开
  const boundaries = [0];
  for (const candidate of candidates) {
    const last = boundaries[boundaries.length - 1];
    if (candidate.at - last >= minSection) boundaries.push(candidate.at);
  }
  if (total > boundaries[boundaries.length - 1]) boundaries.push(round3(total));

  const finalBoundaries = [boundaries[0]];
  for (let i = 1; i < boundaries.length; i += 1) {
    let start = finalBoundaries[finalBoundaries.length - 1];
    const end = boundaries[i];
    while (end - start > maxSection) {
      finalBoundaries.push(round3(start + maxSection));
      start = finalBoundaries[finalBoundaries.length - 1];
    }
    finalBoundaries.push(end);
  }

  const sections = [];
  for (let i = 0; i < finalBoundaries.length - 1; i += 1) {
    const start = finalBoundaries[i];
    const end = finalBoundaries[i + 1];
    if (end <= start) continue;
    const evidence = candidates.find((candidate) => Math.abs(candidate.at - start) < 0.01)
      || candidates.find((candidate) => candidate.at > start && candidate.at <= end);
    sections.push({
      index: i,
      start,
      end,
      duration: round3(end - start),
      evidence: evidence ? evidence.evidence : { gap_seconds: null, left_tail: '', right_head: '' },
      reason: evidence ? evidence.reason : 'duration_cap'
    });
  }

  return { sections, candidates };
}

async function main() {
  const args = parseArgs();
  const config = await loadConfig(skillRootFrom(import.meta.url));
  const transcriptPath = path.resolve(requireArg(args, 'transcript'));
  const transcript = await readJson(transcriptPath);
  const result = suggestSections(transcript.segments || [], config.sections || {});
  result.source = transcriptPath;
  result.duration = transcript.duration ?? 0;
  const out = path.resolve(requireArg(args, 'out'));
  await writeJson(out, result);
  process.stdout.write(
    `[SECTIONS] candidates=${result.candidates.length} sections=${result.sections.length} -> ${out}\n`
  );
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
