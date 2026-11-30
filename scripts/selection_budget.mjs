#!/usr/bin/env node
/**
 * selection_budget.mjs — 算「这一段 / 这一篇该配多少张关键画面」。
 *
 * 为什么需要它：旧的选图上限是固定条数（每段 2–4、全篇 8–15），那是按
 * 「7 分钟一段」的设计写的。切段规则改成 50 分钟一段之后，长视频的图片密度
 * 直接塌了 4–6 倍（150 分钟只剩 15 张 = 0.1 张/分钟）。
 *
 * 所以上限改成**密度**：目标张数 = 时长(分钟) × images_per_minute，
 * 绝对上下限只做兜底，防止纯口播视频也要凑图、或超长视频爆量。
 *
 * 同一份算法给两处用，保证不打架：
 *   - 子 agent 选图时按「本段目标张数」选
 *   - verify_notes.mjs 校验时按「全篇目标张数」判
 *
 * 用法：
 *   node scripts/selection_budget.mjs --duration 3000 --segments 1
 *   node scripts/selection_budget.mjs --duration 6000 --segments 2 --json
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import {
  parseArgs, requireArg, round3, loadConfig, skillRootFrom, sameFile
} from './lib.mjs';

export const DEFAULT_SELECTION_CONFIG = {
  images_per_minute: 0.25,
  images_per_minute_max: 0.5,
  per_segment_min: 2,
  per_segment_hard_max: 20,
  per_section_max: 8,
  total_min: 4,
  total_max: 60
};

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * @param {number} durationSeconds 视频总时长（秒）
 * @param {number} segmentCount    段数
 * @param {object} config          pipeline-config.json 的 selection 段
 */
export function selectionBudget(durationSeconds, segmentCount, config = {}) {
  const cfg = { ...DEFAULT_SELECTION_CONFIG, ...config };
  const duration = Math.max(0, Number(durationSeconds) || 0);
  const segments = Math.max(1, Number(segmentCount) || 1);
  const minutes = duration / 60;

  // 绝对下限不能大过密度上限允许的量 —— 否则 13 秒的短片也会被要求凑 4 张图
  const floor = Math.min(cfg.total_min, Math.ceil(minutes * cfg.images_per_minute_max));

  const totalTarget = clamp(
    Math.round(minutes * cfg.images_per_minute),
    floor,
    cfg.total_max
  );
  const perSegmentFloor = Math.min(cfg.per_segment_min, Math.max(1, Math.ceil(minutes / segments * cfg.images_per_minute_max)));
  const perSegmentTarget = clamp(
    Math.round(minutes / segments * cfg.images_per_minute),
    perSegmentFloor,
    cfg.per_segment_hard_max
  );
  const perSegmentMax = clamp(
    Math.round(minutes / segments * cfg.images_per_minute_max),
    perSegmentFloor,
    cfg.per_segment_hard_max
  );

  return {
    duration_seconds: round3(duration),
    minutes: round3(minutes),
    segment_count: segments,
    images_per_minute: cfg.images_per_minute,
    total_target: totalTarget,
    total_floor: floor,
    total_min: cfg.total_min,
    total_max: cfg.total_max,
    per_segment_target: perSegmentTarget,
    per_segment_min: cfg.per_segment_min,
    per_segment_max: perSegmentMax,
    per_segment_hard_max: cfg.per_segment_hard_max,
    per_section_max: cfg.per_section_max,
    density_actual: minutes > 0 ? round3(totalTarget / minutes) : 0
  };
}

async function main() {
  const args = parseArgs();
  const config = await loadConfig(skillRootFrom(import.meta.url));
  const selection = config.selection || {};
  const duration = Number(args.duration || 0);
  const segments = Number(args.segments || 1);
  const budget = selectionBudget(duration, segments, selection);

  if (args.json) {
    process.stdout.write(`${JSON.stringify(budget, null, 2)}\n`);
    return;
  }
  process.stdout.write(
    `[BUDGET] duration=${budget.minutes}min segments=${budget.segment_count} ` +
    `per_segment=${budget.per_segment_target}(max ${budget.per_segment_max}) ` +
    `total=${budget.total_target}(${budget.total_min}-${budget.total_max}) ` +
    `density=${budget.density_actual}/min\n`
  );
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
