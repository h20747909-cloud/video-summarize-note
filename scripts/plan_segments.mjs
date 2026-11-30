#!/usr/bin/env node
/**
 * plan_segments.mjs — 把媒体总时长换算成语义段计划。
 *
 * 规则（全部来自 references/pipeline-config.json 的 segmentation 段）：
 *   1. duration <= direct_max_seconds（50 分钟） -> 单段直切，不分割
 *   2. duration <= split_min_seconds（60 分钟）  -> 同样直切（中间区间，不切）
 *   3. duration >  split_min_seconds            -> 按 segment_seconds（50 分钟）切段，
 *      相邻段重叠 overlap_seconds（1 分钟），每段起点 = 上一段终点往前 overlap_seconds
 *   4. 切完后末段长度 < min_tail_seconds（20 分钟） -> 并入上一段（上一段终点延到视频结尾）
 *
 * 例（direct 3000 / split 3600 / 段长 3000 / 重叠 60 / 尾段阈值 1200）：
 *   2400s  (40 分)  -> 单段 [0,2400]
 *   3000s  (50 分)  -> 单段 [0,3000]
 *   3300s  (55 分)  -> 单段 [0,3300]        中间区间，仍直切
 *   3600s  (60 分)  -> 单段 [0,3600]
 *   3900s  (65 分)  -> [0,3000] [2940,3900] 末段 960s < 1200 -> 并入 -> 单段 [0,3900]
 *   4800s  (80 分)  -> [0,3000] [2940,4800] 末段 1860s >= 1200 -> 保持两段
 *   6000s  (100 分) -> [0,3000] [2940,5940] [5880,6000] 末段 120s < 1200
 *                      -> 并入 -> [0,3000] [2940,6000]
 *
 * 本地 faster-whisper 没有单次时长上限，所以「段长」只服务于并行度与显存，
 * 不再受云端 ASR 的 500 秒限制。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseArgs, requireArg, readJson, writeJson, round3, loadConfig, skillRootFrom, sameFile
} from './lib.mjs';

export const DEFAULT_CONFIG = {
  direct_max_seconds: 3000,
  split_min_seconds: 3600,
  segment_seconds: 3000,
  overlap_seconds: 60,
  min_tail_seconds: 1200
};

export function planSegments(duration, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const total = Number(duration) || 0;
  if (total <= 0) throw new Error('[INVALID_DURATION] duration must be > 0');

  const raw = [];
  let decision = '';
  let mode = 'direct';

  if (total <= cfg.direct_max_seconds) {
    // 规则①：50 分钟以内直接处理
    raw.push({ index: 0, start: 0, end: total, merged_tail: false });
    decision = `direct: duration <= direct_max_seconds (${cfg.direct_max_seconds}s)`;
  } else if (total <= cfg.split_min_seconds) {
    // 中间区间：50-60 分钟，同样直切
    raw.push({ index: 0, start: 0, end: total, merged_tail: false });
    decision = `direct: duration <= split_min_seconds (${cfg.split_min_seconds}s)`;
  } else {
    // 规则②：超过 60 分钟才切段
    const step = Math.max(1, cfg.segment_seconds - cfg.overlap_seconds);
    let cursor = 0;
    while (cursor < total - 0.001) {
      const end = Math.min(cursor + cfg.segment_seconds, total);
      raw.push({ index: raw.length, start: cursor, end, merged_tail: false });
      if (end >= total - 0.001) break;
      cursor += step;
    }
    mode = 'segmented';
    decision = `segmented: duration > split_min_seconds (${cfg.split_min_seconds}s), segment=${cfg.segment_seconds}s overlap=${cfg.overlap_seconds}s`;

    // 规则③：末段不足 min_tail_seconds -> 并入上一段
    const last = raw[raw.length - 1];
    const lastLength = last.end - last.start;
    if (raw.length > 1 && lastLength < cfg.min_tail_seconds) {
      raw.pop();
      const prev = raw[raw.length - 1];
      prev.end = total;
      prev.merged_tail = true;
      decision += `; tail ${Math.round(lastLength)}s < min_tail_seconds (${cfg.min_tail_seconds}s) -> merged into segment ${prev.index + 1}`;
      if (raw.length === 1) {
        decision += ' (collapsed to a single segment -> direct)';
      }
    }
  }

  const segments = raw.map((seg) => ({
    ...seg,
    start: round3(seg.start),
    end: round3(seg.end),
    duration: round3(seg.end - seg.start),
    part_id: `part-${String(seg.index + 1).padStart(2, '0')}`
  }));

  if (segments.length === 1) mode = 'direct';

  return {
    duration: round3(total),
    mode,
    decision,
    config: cfg,
    segment_count: segments.length,
    max_segment_seconds: round3(Math.max(...segments.map((s) => s.duration))),
    segments
  };
}

async function main() {
  const args = parseArgs();
  let duration;
  let overrides = {};

  if (args.duration) {
    duration = Number(args.duration);
  } else {
    const infoPath = requireArg(args, 'media-info');
    const info = await readJson(path.resolve(infoPath));
    duration = Number(info.duration);
  }
  if (args.config) {
    overrides = (await readJson(path.resolve(String(args.config)))).segmentation || {};
  }
  const config = await loadConfig(skillRootFrom(import.meta.url), { segmentation: overrides });
  const plan = planSegments(duration, config.segmentation);

  const out = args.out ? path.resolve(String(args.out)) : null;
  if (out) {
    await writeJson(out, plan);
    process.stdout.write(
      `[PLAN] mode=${plan.mode} segments=${plan.segment_count} max_seg=${plan.max_segment_seconds}s ` +
      `ranges=${plan.segments.map((s) => `${s.start}-${s.end}`).join(',')} -> ${out}\n` +
      `[PLAN] ${plan.decision}\n`
    );
  } else {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  }
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
