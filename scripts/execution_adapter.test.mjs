import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveExecutionMode, buildExecutionPlan } from './execution_adapter.mjs';

const execFileAsync = promisify(execFile);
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
    ['asr_transcribe', 'flag_low_confidence', 'asr_retry', 'extract_frames', 'ocr_frames', 'selection_budget']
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
    ['subtitle_to_asr']
  );
  assert.match(planLite.tasks[0].commands[0].command, /subtitle_to_asr\.mjs/);
});

test('serial-batch 的本地转写链包含低置信标注与二次重转（无字幕也不丢纠错第二路）', async () => {
  const cfg = await readSkillConfig();
  const plan = await buildExecutionPlan({
    segments: [{ part_id: 'part-01', start: 0, end: 1200 }],
    supportsSubagent: false,
    workDir: '/tmp/work',
    skillRoot,
    sourceMedia: '/tmp/video.mp4',
    profileName: 'local-full',
    config: cfg
  });
  const steps = plan.tasks[0].commands.map((c) => c.step);
  assert.deepEqual(steps, [
    'asr_transcribe',
    'flag_low_confidence',
    'asr_retry',
    'extract_frames',
    'ocr_frames',
    'selection_budget'
  ]);
  const retryCmd = plan.tasks[0].commands[2].command;
  assert.match(retryCmd, /--lowconf/);
  assert.match(retryCmd, /--glossary/);
});

test('auto 模式下 local-lite 与开启 remote_ssh 的预设强制走 serial-batch，不被 subagent 吞掉', async () => {
  const cfg = await readSkillConfig();
  assert.equal(
    resolveExecutionMode({ segmentCount: 3, supportsSubagent: true, profileName: 'local-lite', config: cfg }),
    'serial-batch'
  );

  const cfgSsh = JSON.parse(JSON.stringify(cfg));
  cfgSsh.active_profile = 'cloud-server';
  cfgSsh.profiles['cloud-server'].remote_ssh = {
    ...(cfgSsh.profiles['cloud-server'].remote_ssh || {}),
    enabled: true,
    host: 'gpu.example'
  };
  assert.equal(
    resolveExecutionMode({ segmentCount: 3, supportsSubagent: true, config: cfgSsh }),
    'serial-batch'
  );
});

test('local-lite 无字幕且无外部钩子时报错，不再静默生成空计划', async () => {
  const cfg = await readSkillConfig();
  await assert.rejects(
    buildExecutionPlan({
      segments: [
        { part_id: 'part-01', start: 0, end: 600 },
        { part_id: 'part-02', start: 600, end: 1200 }
      ],
      supportsSubagent: false,
      workDir: '/tmp/work',
      skillRoot,
      sourceMedia: '/tmp/video.mp4',
      profileName: 'local-lite',
      config: cfg
    }),
    /LOCAL_LITE_NO_ASR_SOURCE/
  );
});

test('local-lite 配置 external_asr_hook 时生成钩子命令并替换占位符', async () => {
  const cfg = await readSkillConfig();
  const cfgHook = JSON.parse(JSON.stringify(cfg));
  cfgHook.profiles['local-lite'].external_asr_hook =
    'my-asr --audio {audio} --offset {offset} --out {out}';
  const plan = await buildExecutionPlan({
    segments: [{ part_id: 'part-01', start: 120, end: 720 }],
    supportsSubagent: false,
    workDir: '/tmp/work',
    skillRoot,
    sourceMedia: '/tmp/video.mp4',
    profileName: 'local-lite',
    config: cfgHook
  });
  assert.equal(plan.asr_strategy, 'external_hook');
  assert.deepEqual(plan.tasks[0].commands.map((c) => c.step), ['external_asr_hook']);
  const cmd = plan.tasks[0].commands[0].command;
  assert.match(cmd, /my-asr --audio .*part-01\.wav --offset 120 --out .*part-01\.asr\.json/);
});

test('显式 --mode subagent 与需要命令规划路径的预设冲突时报错', async () => {
  const cfg = await readSkillConfig();
  await assert.rejects(
    buildExecutionPlan({
      segments: [
        { part_id: 'part-01', start: 0, end: 600 },
        { part_id: 'part-02', start: 600, end: 1200 }
      ],
      mode: 'subagent',
      supportsSubagent: true,
      workDir: '/tmp/work',
      skillRoot,
      sourceMedia: '/tmp/video.mp4',
      subtitleTrack: '/tmp/work/artifacts/cut/subtitle_track_0.json',
      profileName: 'local-lite',
      config: cfg
    }),
    /PROFILE_REQUIRES_SERIAL/
  );
});

test('subagent 派发项携带预设与抽帧开关，worker 才能服从同一路由', async () => {
  const cfg = await readSkillConfig();
  const plan = await buildExecutionPlan({
    segments: [
      { part_id: 'part-01', start: 0, end: 3000 },
      { part_id: 'part-02', start: 2940, end: 5000 }
    ],
    supportsSubagent: true,
    workDir: '/tmp/work',
    skillRoot,
    config: cfg
  });
  const item = plan.batches[0][0];
  assert.equal(item.profile, 'local-full');
  assert.equal(item.asr_strategy, 'local_whisper');
  assert.equal(item.extract_frames, true);
  assert.equal(item.ocr_frames, true);
});

test('execution_adapter CLI 默认不假设宿主支持子代理，并能读到 skill 自身配置', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'v2n-exec-'));
  const planPath = path.join(tmp, 'segment_plan.json');
  await writeFile(
    planPath,
    JSON.stringify({
      segments: [
        { part_id: 'part-01', start: 0, end: 600 },
        { part_id: 'part-02', start: 600, end: 1200 }
      ]
    }),
    'utf8'
  );

  const auto = await runNode([
    path.join(skillRoot, 'scripts', 'execution_adapter.mjs'),
    '--plan', planPath,
    '--work-dir', tmp
  ]);
  assert.equal(auto.code, 0, auto.stderr);
  const autoPlan = JSON.parse(auto.stdout);
  assert.equal(autoPlan.mode, 'serial-batch');
  assert.equal(autoPlan.profile, 'local-full');

  const forced = await runNode([
    path.join(skillRoot, 'scripts', 'execution_adapter.mjs'),
    '--plan', planPath,
    '--work-dir', tmp,
    '--supports-subagent', 'true'
  ]);
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(JSON.parse(forced.stdout).mode, 'subagent');
});

async function runNode(args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, args, {
      maxBuffer: 8 * 1024 * 1024
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return {
      code: error.code ?? 1,
      stdout: String(error.stdout || ''),
      stderr: String(error.stderr || error.message || '')
    };
  }
}
