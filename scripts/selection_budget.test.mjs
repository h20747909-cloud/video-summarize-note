import assert from 'node:assert/strict';
import test from 'node:test';
import { selectionBudget, DEFAULT_SELECTION_CONFIG } from './selection_budget.mjs';

test('短视频不会被硬凑到绝对下限（13 秒片段不该要 4 张图）', () => {
  const budget = selectionBudget(13.6, 1);
  const densityCeiling = Math.ceil(budget.minutes * DEFAULT_SELECTION_CONFIG.images_per_minute_max);
  assert.ok(budget.total_target <= Math.max(1, densityCeiling), `实际 ${budget.total_target} 张`);
  assert.ok(budget.total_target < DEFAULT_SELECTION_CONFIG.total_min);
});

test('时长越长目标张数越多（密度折算生效）', () => {
  const short = selectionBudget(25 * 60, 1);
  const mid = selectionBudget(50 * 60, 1);
  const long = selectionBudget(150 * 60, 3);
  assert.ok(mid.total_target > short.total_target);
  assert.ok(long.total_target > mid.total_target);
});

test('50 分钟单段的目标张数明显高于旧版固定上限 4', () => {
  const budget = selectionBudget(50 * 60, 1);
  assert.ok(budget.total_target >= 12, `实际 ${budget.total_target} 张`);
  assert.ok(budget.per_segment_target >= 12);
});

test('100 分钟拆成 2 段时每段目标合理', () => {
  const budget = selectionBudget(100 * 60, 2);
  assert.ok(budget.total_target >= 24);
  assert.ok(budget.per_segment_target >= 10);
  assert.ok(budget.per_segment_target <= budget.per_segment_hard_max);
});

test('超过 total_max 时被夹住', () => {
  const budget = selectionBudget(60 * 60 * 60, 1);
  assert.equal(budget.total_target, DEFAULT_SELECTION_CONFIG.total_max);
});

test('每段目标不低于按密度上限折算出的下限', () => {
  const budget = selectionBudget(600, 10);
  const ceiling = Math.max(1, Math.ceil((budget.minutes / budget.segment_count) * DEFAULT_SELECTION_CONFIG.images_per_minute_max));
  assert.ok(budget.per_segment_target >= Math.min(DEFAULT_SELECTION_CONFIG.per_segment_min, ceiling));
  assert.ok(budget.per_segment_target >= 1);
});

test('密度实际值可回算', () => {
  const budget = selectionBudget(50 * 60, 1);
  assert.ok(Math.abs(budget.density_actual - budget.total_target / budget.minutes) < 0.01);
});

test('配置可覆盖默认值', () => {
  const budget = selectionBudget(50 * 60, 1, { images_per_minute: 0.5 });
  assert.ok(budget.total_target >= 24);
  assert.equal(budget.images_per_minute, 0.5);
});
