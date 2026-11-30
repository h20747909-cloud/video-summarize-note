import assert from 'node:assert/strict';
import test from 'node:test';
import { planSegments, DEFAULT_CONFIG } from './plan_segments.mjs';

const MIN = 60;
const HOUR = 3600;

test('50 分钟以内直接处理，不分割', () => {
  const plan = planSegments(40 * MIN);
  assert.equal(plan.mode, 'direct');
  assert.equal(plan.segment_count, 1);
  assert.equal(plan.segments[0].start, 0);
  assert.equal(plan.segments[0].end, 2400);
  assert.equal(plan.segments[0].merged_tail, false);
});

test('恰好 50 分钟仍然直切', () => {
  const plan = planSegments(50 * MIN);
  assert.equal(plan.mode, 'direct');
  assert.equal(plan.segment_count, 1);
  assert.equal(plan.segments[0].end, 3000);
});

test('50-60 分钟的中间区间按直切处理（不切）', () => {
  const plan = planSegments(55 * MIN);
  assert.equal(plan.mode, 'direct');
  assert.equal(plan.segment_count, 1);
  assert.equal(plan.segments[0].end, 3300);
  assert.match(plan.decision, /split_min_seconds/);
});

test('60 分钟仍然直切', () => {
  const plan = planSegments(60 * MIN);
  assert.equal(plan.mode, 'direct');
  assert.equal(plan.segment_count, 1);
});

test('80 分钟 -> 0-50 / 49-80（用户示例，两段不合并）', () => {
  const plan = planSegments(80 * MIN);
  assert.equal(plan.segment_count, 2);
  assert.equal(plan.segments[0].start, 0);
  assert.equal(plan.segments[0].end, 3000);
  assert.equal(plan.segments[1].start, 2940);
  assert.equal(plan.segments[1].end, 4800);
  assert.equal(plan.segments[1].merged_tail, false);
});

test('100 分钟 -> 0-50 / 49-100（用户示例：末段 2 分钟并入第二段）', () => {
  const plan = planSegments(100 * MIN);
  assert.equal(plan.segment_count, 2);
  assert.equal(plan.segments[0].start, 0);
  assert.equal(plan.segments[0].end, 3000);
  assert.equal(plan.segments[1].start, 2940);
  assert.equal(plan.segments[1].end, 6000);
  assert.equal(plan.segments[1].merged_tail, true);
});

test('65 分钟 -> 末段 16 分钟不足 20 分钟并入 -> 退化成单段', () => {
  const plan = planSegments(65 * MIN);
  assert.equal(plan.segment_count, 1);
  assert.equal(plan.segments[0].start, 0);
  assert.equal(plan.segments[0].end, 3900);
  assert.equal(plan.mode, 'direct');
});

test('69 分钟 -> 末段恰好 20 分钟，不合并，两段', () => {
  const plan = planSegments(69 * MIN);
  assert.equal(plan.segment_count, 2);
  assert.equal(plan.segments[1].start, 2940);
  assert.equal(plan.segments[1].end, 4140);
  assert.equal(plan.segments[1].merged_tail, false);
});

test('150 分钟 -> 三段，末段 2 分钟并入第三段', () => {
  const plan = planSegments(150 * MIN);
  assert.equal(plan.segment_count, 3);
  assert.equal(plan.segments[0].start, 0);
  assert.equal(plan.segments[0].end, 3000);
  assert.equal(plan.segments[1].start, 2940);
  assert.equal(plan.segments[1].end, 5940);
  assert.equal(plan.segments[2].start, 5880);
  assert.equal(plan.segments[2].end, 9000);
  assert.equal(plan.segments[2].merged_tail, true);
});

test('相邻段重叠恒为 60 秒', () => {
  for (const duration of [80 * MIN, 100 * MIN, 149 * MIN, 200 * MIN]) {
    const plan = planSegments(duration);
    for (let i = 1; i < plan.segments.length; i += 1) {
      const overlap = plan.segments[i - 1].end - plan.segments[i].start;
      assert.equal(Math.round(overlap * 1000) / 1000, 60, `duration=${duration} 第 ${i + 1} 段重叠 ${overlap}s`);
    }
  }
});

test('除末段合并外，每段都是 50 分钟', () => {
  const plan = planSegments(200 * MIN);
  for (const seg of plan.segments.slice(0, -1)) {
    assert.equal(seg.duration, 3000);
  }
});

test('末段合并后不超过 50 + 20 分钟', () => {
  for (let minutes = 61; minutes <= 400; minutes += 1) {
    const plan = planSegments(minutes * MIN);
    for (const seg of plan.segments) {
      assert.ok(
        seg.duration <= 3000 + 1200,
        `时长 ${minutes} 分钟的段 ${seg.duration}s 超过上界`
      );
    }
  }
});

test('合并后的末段永远贴着视频结尾', () => {
  for (let minutes = 61; minutes <= 300; minutes += 1) {
    const plan = planSegments(minutes * MIN);
    assert.equal(plan.segments[plan.segments.length - 1].end, minutes * MIN);
  }
});

test('非法时长报错', () => {
  assert.throws(() => planSegments(0), /INVALID_DURATION/);
});

test('模块默认参数必须与 references/pipeline-config.json 一致', async () => {
  const { readFile } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const path = await import('node:path');
  const skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const cfg = JSON.parse(await readFile(path.join(skillRoot, 'references', 'pipeline-config.json'), 'utf8'));
  const { _comment, ...declared } = cfg.segmentation;
  assert.deepEqual(DEFAULT_CONFIG, declared);
});

test('任何一段都不会超过本地引擎的处理上限（不设硬上限，但不允许出现负数或越界）', async () => {
  const { readFile } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const path = await import('node:path');
  const skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const cfg = JSON.parse(await readFile(path.join(skillRoot, 'references', 'pipeline-config.json'), 'utf8'));
  const seg = cfg.segmentation;
  for (let minutes = 1; minutes <= 600; minutes += 1) {
    const plan = planSegments(minutes * MIN);
    for (const item of plan.segments) {
      assert.ok(item.start >= 0, `duration=${minutes} start=${item.start}`);
      assert.ok(item.end <= minutes * MIN + 0.001, `duration=${minutes} end=${item.end}`);
      assert.ok(item.duration > 0, `duration=${minutes} 段长 ${item.duration}`);
    }
  }
});
