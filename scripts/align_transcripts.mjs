#!/usr/bin/env node
/**
 * align_transcripts.mjs — 双路逐字稿比对（文本级差分）。
 *
 * 为什么不能按时间 1:1 配对：
 *   ASR 的分段是句级、字幕的分段常常是整句或半句，粒度不同。
 *   按时间重叠硬配会得到大量假冲突（实测真实语音下 similarity 掉到 0.13）。
 *
 * 做法：
 *   1. 两侧各自拼成一条规范化长文本，并保留「字符位置 -> 分段序号」映射
 *   2. 对两条长文本做字符级差分（公共前后缀裁剪 + LCS）
 *   3. 把连续的非相等片段聚成冲突块，每块回溯到具体分段
 *   4. 按块分类：
 *        mismatch  两侧都有内容但不一致 —— 需要模型判定谁错
 *        asr_only  只有 ASR 有 —— 字幕缺失
 *        sub_only  只有字幕有 —— ASR 漏识别
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseArgs, requireArg, readJson, writeJson, normalizeText, round3,
  loadConfig, skillRootFrom, sameFile
} from './lib.mjs';

export function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }
  return prev[n];
}

export function similarity(left, right) {
  const a = normalizeText(left);
  const b = normalizeText(right);
  if (!a && !b) return 1;
  const max = Math.max(a.length, b.length);
  if (max === 0) return 1;
  return round3(1 - levenshtein(a, b) / max);
}

/** 拼接规范化文本，并记录每个字符属于哪个分段。 */
export function buildNormalized(segments) {
  let text = '';
  const owner = [];
  const ranges = [];
  for (const [index, seg] of segments.entries()) {
    const norm = normalizeText(seg.text);
    const start = text.length;
    for (const ch of norm) {
      text += ch;
      owner.push(index);
    }
    ranges.push({ index, start, end: text.length });
  }
  return { text, owner, ranges };
}

/** 字符级差分，返回 [{type, aStart, aEnd, bStart, bEnd}]。 */
export function diffChars(a, b) {
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix += 1;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) suffix += 1;

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  const ops = [];
  if (prefix > 0) ops.push({ type: 'equal', aStart: 0, aEnd: prefix, bStart: 0, bEnd: prefix });
  ops.push(...lcsOps(aMid, bMid, prefix, prefix));
  if (suffix > 0) {
    ops.push({
      type: 'equal',
      aStart: a.length - suffix, aEnd: a.length,
      bStart: b.length - suffix, bEnd: b.length
    });
  }
  return mergeOps(ops);
}

/** 把相邻的 delete/insert 合并成一个 replace，便于按块处理。 */
function mergeOps(ops) {
  const merged = [];
  for (const op of ops) {
    const last = merged[merged.length - 1];
    if (last && last.type !== 'equal' && op.type !== 'equal') {
      last.type = 'replace';
      last.aEnd = Math.max(last.aEnd, op.aEnd);
      last.bEnd = Math.max(last.bEnd, op.bEnd);
      continue;
    }
    merged.push({ ...op });
  }
  return merged;
}

const MAX_LCS_CELLS = 4_000_000;

function lcsOps(a, b, aOff, bOff) {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) {
    const ops = [];
    for (let i = 0; i < n; i += 1) ops.push({ type: 'delete', aStart: aOff + i, aEnd: aOff + i + 1, bStart: bOff, bEnd: bOff });
    for (let j = 0; j < m; j += 1) ops.push({ type: 'insert', aStart: aOff + a.length, aEnd: aOff + a.length, bStart: bOff + j, bEnd: bOff + j + 1 });
    return ops;
  }
  if (n * m > MAX_LCS_CELLS) {
    // 兜底：文本过长时退化为「整体替换」，避免 O(n*m) 爆内存
    return [{ type: 'delete', aStart: aOff, aEnd: aOff + n, bStart: bOff, bEnd: bOff }].concat(
      Array.from({ length: m }, (_, j) => ({
        type: 'insert', aStart: aOff + n, aEnd: aOff + n, bStart: bOff + j, bEnd: bOff + j + 1
      }))
    );
  }

  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * width + j] = a[i] === b[j]
        ? dp[(i + 1) * width + j + 1] + 1
        : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: 'equal', aStart: aOff + i, aEnd: aOff + i + 1, bStart: bOff + j, bEnd: bOff + j + 1 });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      ops.push({ type: 'delete', aStart: aOff + i, aEnd: aOff + i + 1, bStart: bOff + j, bEnd: bOff + j });
      i += 1;
    } else {
      ops.push({ type: 'insert', aStart: aOff + i, aEnd: aOff + i, bStart: bOff + j, bEnd: bOff + j + 1 });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ type: 'delete', aStart: aOff + i, aEnd: aOff + i + 1, bStart: bOff + j, bEnd: bOff + j });
    i += 1;
  }
  while (j < m) {
    ops.push({ type: 'insert', aStart: aOff + i, aEnd: aOff + i, bStart: bOff + j, bEnd: bOff + j + 1 });
    j += 1;
  }
  return ops;
}

function groupConflicts(ops, aText, bText) {
  const blocks = [];
  let current = null;
  let prevEqual = null;
  const CONTEXT = 24;

  const sliceOf = (text, range) => text.slice(range.start, range.end);
  const flush = (nextEqual) => {
    if (!current) return;
    current.context_before = prevEqual
      ? {
        asr: sliceOf(aText, { start: prevEqual.aStart, end: prevEqual.aEnd }).slice(-CONTEXT),
        subtitle: sliceOf(bText, { start: prevEqual.bStart, end: prevEqual.bEnd }).slice(-CONTEXT)
      }
      : null;
    current.context_after = nextEqual
      ? {
        asr: sliceOf(aText, { start: nextEqual.aStart, end: nextEqual.aEnd }).slice(0, CONTEXT),
        subtitle: sliceOf(bText, { start: nextEqual.bStart, end: nextEqual.bEnd }).slice(0, CONTEXT)
      }
      : null;
    blocks.push(current);
    current = null;
  };

  for (const op of ops) {
    if (op.type === 'equal') {
      flush(op);
      prevEqual = op;
      continue;
    }
    if (!current) {
      current = { aStart: op.aStart, aEnd: op.aEnd, bStart: op.bStart, bEnd: op.bEnd };
    } else {
      current.aEnd = Math.max(current.aEnd, op.aEnd);
      current.bEnd = Math.max(current.bEnd, op.bEnd);
    }
  }
  flush(null);
  return blocks;
}

function pickSegments(segments, owner, ranges, start, end) {
  const indices = new Set();
  for (let i = start; i < end && i < owner.length; i += 1) indices.add(owner[i]);
  if (indices.size === 0) {
    // 该侧在这个位置没有字符（整段缺失或整段多出）：
    // 退化为取该位置所在、或最接近的分段，让模型仍能看到这一侧原本写了什么。
    let best = null;
    let bestDistance = Infinity;
    for (const r of ranges) {
      if (start >= r.start && start < r.end) { best = r.index; break; }
      const distance = Math.min(Math.abs(r.start - start), Math.abs(r.end - start));
      if (distance < bestDistance) { bestDistance = distance; best = r.index; }
    }
    if (best !== null) indices.add(best);
  }
  return [...indices].sort((x, y) => x - y).map((i) => segments[i]);
}

export function alignTranscripts(asrSegments, subSegments, options = {}) {
  const threshold = options.threshold ?? 0.95;
  const a = buildNormalized(asrSegments);
  const b = buildNormalized(subSegments);

  const ops = diffChars(a.text, b.text);
  const blocks = groupConflicts(ops, a.text, b.text);

  const conflicts = [];
  for (const block of blocks) {
    const asrParts = pickSegments(asrSegments, a.owner, a.ranges, block.aStart, block.aEnd);
    const subParts = pickSegments(subSegments, b.owner, b.ranges, block.bStart, block.bEnd);
    const asrText = asrParts.map((s) => s.text).join('');
    const subText = subParts.map((s) => s.text).join('');
    const asrLen = block.aEnd - block.aStart;
    const subLen = block.bEnd - block.bStart;

    // 整段缺失 vs 局部差异：只有当受影响的分段被冲突块完整覆盖时才算「整段缺失」
    const fullyCovered = (parts, ranges, start, end) =>
      parts.length > 0 && parts.every((seg) => {
        const r = ranges[seg.index];
        return r && r.start >= start && r.end <= end;
      });
    const asrWhole = fullyCovered(asrParts, a.ranges, block.aStart, block.aEnd);
    const subWhole = fullyCovered(subParts, b.ranges, block.bStart, block.bEnd);

    let kind;
    if (asrLen > 0 && subLen > 0) kind = 'mismatch';
    else if (asrLen > 0 && asrWhole) kind = 'asr_only';
    else if (subLen > 0 && subWhole) kind = 'sub_only';
    else kind = 'mismatch';

    const sim = similarity(asrText, subText);
    if (kind === 'mismatch' && sim >= threshold) kind = 'match';

    // 块级差异：两侧都很短 -> 多半是错别字/同音字；差异大 -> 内容不一致
    const blockAsr = a.text.slice(block.aStart, block.aEnd);
    const blockSub = b.text.slice(block.bStart, block.bEnd);
    const severity = (blockAsr.length <= 6 && blockSub.length <= 6) ? 'typo' : 'content';

    conflicts.push({
      kind,
      start: asrParts.length ? Number(asrParts[0].start) : (subParts.length ? Number(subParts[0].global_start ?? subParts[0].start) : 0),
      end: asrParts.length ? Number(asrParts[asrParts.length - 1].end) : (subParts.length ? Number(subParts[subParts.length - 1].global_end ?? subParts[subParts.length - 1].end) : 0),
      asr_text: asrText || null,
      subtitle_text: subText || null,
      similarity: sim,
      block_similarity: similarity(blockAsr, blockSub),
      severity,
      asr_block_text: blockAsr || null,
      subtitle_block_text: blockSub || null,
      context_before: block.context_before || null,
      context_after: block.context_after || null,
      asr_segments: asrParts.map((s) => ({ index: s.index, start: s.start, end: s.end, text: s.text })),
      subtitle_segments: subParts.map((s) => ({
        index: s.index, start: s.start, end: s.end, global_start: s.global_start, global_end: s.global_end, text: s.text
      }))
    });
  }

  const real = conflicts.filter((c) => c.kind !== 'match');
  const matched = conflicts.filter((c) => c.kind === 'match');
  const scored = real.length ? real : matched;
  const equalRegions = ops.filter((op) => op.type === 'equal').length;

  return {
    conflicts: real,
    matches: matched,
    stats: {
      asr_count: asrSegments.length,
      subtitle_count: subSegments.length,
      asr_chars: a.text.length,
      subtitle_chars: b.text.length,
      matched: equalRegions,
      identical: equalRegions > 0 && real.length === 0,
      mismatch: real.filter((c) => c.kind === 'mismatch').length,
      typo: real.filter((c) => c.severity === 'typo').length,
      asr_only: real.filter((c) => c.kind === 'asr_only').length,
      sub_only: real.filter((c) => c.kind === 'sub_only').length,
      avg_similarity: scored.length
        ? round3(scored.reduce((s, c) => s + c.similarity, 0) / scored.length)
        : null,
      threshold
    }
  };
}

async function main() {
  const args = parseArgs();
  const asr = await readJson(path.resolve(requireArg(args, 'asr')));
  const out = path.resolve(requireArg(args, 'out'));

  let subSegments;
  let subSource = null;
  if (args['subtitle-track']) {
    const track = await readJson(path.resolve(String(args['subtitle-track'])));
    subSource = track.source;
    subSegments = (track.per_part || {})[args.part] || [];
    if (!subSegments.length) {
      process.stdout.write(`[ALIGN] subtitle track has no cues for part=${args.part}, skipping dual-path compare\n`);
    }
  } else {
    const sub = await readJson(path.resolve(requireArg(args, 'subtitle')));
    subSource = sub.source;
    subSegments = sub.segments || sub.per_part?.[args.part] || [];
  }

  const asrSegments = asr.segments || [];
  const config = await loadConfig(skillRootFrom(import.meta.url));
  const alignmentCfg = config.alignment || {};
  const threshold = args.threshold ? Number(args.threshold) : (alignmentCfg.similarity_threshold ?? 0.95);
  const result = alignTranscripts(asrSegments, subSegments, { threshold });
  await writeJson(out, { ...result, subtitle_source: subSource });

  process.stdout.write(
    `[ALIGN] matched=${result.stats.matched} mismatch=${result.stats.mismatch} ` +
    `asr_only=${result.stats.asr_only} sub_only=${result.stats.sub_only} ` +
    `avg_sim=${result.stats.avg_similarity ?? 'n/a'} -> ${out}\n`
  );
  for (const c of result.conflicts) {
    process.stdout.write(`  [${c.kind}] asr=${JSON.stringify(c.asr_text)}\n         sub=${JSON.stringify(c.subtitle_text)}\n`);
  }
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
