import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveExecutionMode, buildExecutionPlan } from './execution_adapter.mjs';

const skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function readSkillConfig() {
  return JSON.parse(await readFile(path.join(skillRoot, 'references', 'pipeline-config.json'), 'utf8'));
}

test('auto 模式下单段视频优先走 single-pass，多段按宿主能力分流到 subagent 或 serial-batch', async () => {
  const cfg = await readSkillConfig();
  assert.equal(resolveExecutionMode({ segmentCount: 1, supportsSubagent: true, config: cfg }), 'single-pass');
  assert.equal(resolveExecutionMode({ segmentCount: 1, supportsSubagent: false, config: cfg }), 'single-pass');
  assert.equal(resolveExecutionMode({ segmentCount: 3, supportsSubagent: true, config: cfg }), 'subagent');
  assert.equal(resolveExecutionMode({ segmentCount: 3, supportsSubagent: false, config: cfg }), 'serial-batch');
});

test('显式指定执行模式覆盖自动判定，非法模式报错', async () => {
  const cfg = await readSkillConfig();
  assert.equal(resolveExecutionMode({ mode: 'serial-batch', segmentCount: 3, supportsSubagent: true, config: cfg }), 'serial-batch');
  assert.equal(resolveExecutionMode({ mode: 'subagent', segmentCount: 1, supportsSubagent: false, config: cfg }), 'subagent');
  assert.throws(
    () => resolveExecutionMode({ mode: 'invalid-mode', segmentCount: 2, config: cfg }),
    /UNKNOWN_EXECUTION_MODE/
  );
});

test('subagent 模式生成分批派发清单（带 worker_manual 与 template_file）', async () => {
  const cfg = await readSkillConfig();
  const segments = [
    { part_id: 'part-01', start: 0, end: 3000 },
    { part_id: 'part-02', start: 2940, end: 5000 }
  ];
  const plan = await buildExecutionPlan({
    segments,
    supportsSubagent: true,
    workDir: '/tmp/work',
    skillRoot,
    config: cfg
  });
  assert.equal(plan.mode, 'subagent');
  assert.equal(plan.batches.length, 1);
  assert.equal(plan.batches[0].length, 2);
  assert.ok(plan.batches[0][0].worker_manual.endsWith(path.join('sub-skills', 'segment-worker', 'SKILL.md')));
});

test('serial-batch 模式在无 sub-agent 环境下生成完整串行命令链，并受 profile 路由控制', async () => {
  const cfg = await readSkillConfig();
  const segments = [
    { part_id: 'part-01', start: 0, end: 3000 },
    { part_id: 'part-02', start: 2940, end: 5000 }
  ];
  const planFull = await buildExecutionPlan({
    segments,
    supportsSubagent: false,
    workDir: '/tmp/work',
    skillRoot,
    sourceMedia: '/tmp/video.mp4',
    profileName: 'local-full',
    config: cfg
  });
  assert.equal(planFull.mode, 'serial-batch');
  assert.equal(planFull.tasks.length, 2);
  assert.deepEqual(
    planFull.tasks[0].commands.map((c) => c.step),
    ['asr_transcribe', 'extract_frames', 'ocr_frames', 'selection_budget']
  );

  const planLite = await buildExecutionPlan({
    segments,
    supportsSubagent: false,
    workDir: '/tmp/work',
    skillRoot,
    sourceMedia: '/tmp/video.mp4',
    subtitleTrack: '/tmp/work/artifacts/cut/subtitle_track_0.json',
    profileName: 'local-lite',
    config: cfg
  });
  assert.equal(planLite.asr_strategy, 'subtitle_only');
  assert.deepEqual(
    planLite.tasks[0].commands.map((c) => c.step),
    ['align_transcripts']
  );
});
