import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recommendModel } from './self_check.mjs';

const skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const execFileAsync = promisify(execFile);

const options = {
  base: { fit: '≤1 核 / ≤2GB' },
  small: { fit: '1-2 核 / ≤4GB' },
  medium: { fit: '≥4 核 / ≥8GB' },
  'large-v3': { fit: '≥8 核 / ≥16GB' }
};

test('1 核 / 3GB 的目标服务器推荐 small', () => {
  const result = recommendModel({ cpu_count: 1, ram_gb: 3 }, { driver_devices: 0 }, options);
  assert.equal(result.recommended, 'small');
  assert.match(result.reason, /1 核/);
});

test('2 核 / 4GB 也是 small', () => {
  const result = recommendModel({ cpu_count: 2, ram_gb: 4 }, { driver_devices: 0 }, options);
  assert.equal(result.recommended, 'small');
});

test('4 核 / 8GB 推荐 medium', () => {
  const result = recommendModel({ cpu_count: 4, ram_gb: 8 }, { driver_devices: 0 }, options);
  assert.equal(result.recommended, 'medium');
});

test('8 核 / 16GB 推荐 large-v3', () => {
  const result = recommendModel({ cpu_count: 8, ram_gb: 16 }, { driver_devices: 0 }, options);
  assert.equal(result.recommended, 'large-v3');
});

test('资源极少时降到 base', () => {
  const result = recommendModel({ cpu_count: 1, ram_gb: 1.5 }, { driver_devices: 0 }, options);
  assert.equal(result.recommended, 'base');
});

test('有可用 GPU 且内存够时推荐 large-v3（哪怕核少）', () => {
  const result = recommendModel(
    { cpu_count: 2, ram_gb: 12 },
    { driver_devices: 1, probe: 'ok' },
    options
  );
  assert.equal(result.recommended, 'large-v3');
  assert.equal(result.has_gpu, true);
});

test('GPU 存在但探测失败时不算数', () => {
  const result = recommendModel(
    { cpu_count: 2, ram_gb: 12 },
    { driver_devices: 1, probe: 'failed' },
    options
  );
  assert.equal(result.has_gpu, false);
  assert.equal(result.recommended, 'small');
});

test('选项表带出推荐标记', () => {
  const result = recommendModel({ cpu_count: 1, ram_gb: 3 }, { driver_devices: 0 }, options);
  const recommended = result.options.filter((o) => o.recommended);
  assert.equal(recommended.length, 1);
  assert.equal(recommended[0].id, 'small');
  assert.equal(result.options.length, 4);
});

import { checkPathSeparation, evaluateOnboarding, shouldSkipSelfCheck, writeOnboardingToConfig, resolveExitCode } from './self_check.mjs';

test('work_root 不能与 library.root 相同或在其内部', () => {
  assert.equal(checkPathSeparation('/home/ubuntu/videos', '/home/ubuntu/Documents/视频笔记库').ok, true);
  const same = checkPathSeparation('/home/ubuntu/Documents/视频笔记库', '/home/ubuntu/Documents/视频笔记库');
  assert.equal(same.ok, false);
  assert.equal(same.code, 'WORK_EQUALS_LIBRARY');
  const inside = checkPathSeparation('/home/ubuntu/Documents/视频笔记库/_work', '/home/ubuntu/Documents/视频笔记库');
  assert.equal(inside.ok, false);
  assert.equal(inside.code, 'WORK_INSIDE_LIBRARY');
});

test('evaluateOnboarding 在未配置路径与模型时要求引导，完成后放行', () => {
  const initial = evaluateOnboarding({
    whisper: { model: 'small' },
    workspace: { work_root: null, default_work_root: '~/videos' },
    library: { root: null, default_root: '~/Documents/视频笔记库' },
    onboarding: { completed: false }
  }, false);
  assert.equal(initial.onboarding_required, true);
  assert.ok(initial.missing_items.some((item) => item.key === 'workspace.work_root'));
  assert.ok(initial.missing_items.some((item) => item.key === 'library.root'));

  const done = evaluateOnboarding({
    whisper: { model: 'small' },
    workspace: { work_root: '/home/ubuntu/videos' },
    library: { root: '/home/ubuntu/Documents/视频笔记库' },
    download: { cookies_file: '/home/ubuntu/cookies.txt' },
    onboarding: { completed: true }
  }, true);
  assert.equal(done.completed, true);
  assert.equal(done.onboarding_required, false);
  assert.equal(done.missing_items.length, 0);
});

test('只有上一次真的通过（ok=true）才允许跳过复检', () => {
  const fresh = new Date().toISOString();
  const old = new Date(Date.now() - 31 * 86400000).toISOString();
  const base = { maxAgeDays: 30, modelConfirmed: true, onboardingRequired: false };

  // 之前漏了 ok 检查：失败过的体检结果被缓存 30 天当成「已通过」
  assert.equal(
    shouldSkipSelfCheck({ existing: { ok: false, checked_at: fresh, model_confirmed: true }, ...base }),
    false
  );
  assert.equal(
    shouldSkipSelfCheck({ existing: { ok: true, checked_at: fresh, model_confirmed: true }, ...base }),
    true
  );
  assert.equal(
    shouldSkipSelfCheck({ existing: { ok: true, checked_at: old, model_confirmed: true }, ...base }),
    false
  );
  assert.equal(
    shouldSkipSelfCheck({ existing: { ok: true, checked_at: fresh, model_confirmed: true }, ...base, modelConfirmed: false }),
    false
  );
  assert.equal(
    shouldSkipSelfCheck({ existing: { ok: true, checked_at: fresh, model_confirmed: true }, ...base, onboardingRequired: true }),
    false
  );
  assert.equal(shouldSkipSelfCheck({ existing: null, ...base }), false);
});

test('退出码：有致命错误时是 1（退出码 2 不能盖掉错误）', () => {
  assert.equal(resolveExitCode({ errorCount: 1, modelConfirmationRequired: false, onboardingRequired: false }), 1);
  assert.equal(resolveExitCode({ errorCount: 1, modelConfirmationRequired: true, onboardingRequired: true }), 1);
  assert.equal(resolveExitCode({ errorCount: 0, modelConfirmationRequired: true, onboardingRequired: false }), 2);
  assert.equal(resolveExitCode({ errorCount: 0, modelConfirmationRequired: false, onboardingRequired: true }), 2);
  assert.equal(resolveExitCode({ errorCount: 0, modelConfirmationRequired: false, onboardingRequired: false }), 0);
});

async function makeTempSkillRoot(overrides = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'v2n-skill-'));
  await mkdir(path.join(root, 'references'), { recursive: true });
  const base = {
    whisper: { model: 'small' },
    workspace: { work_root: null },
    library: { root: null },
    delivery: { feishu: { enabled: false }, default_targets: [] },
    onboarding: { completed: false, completed_at: null, version: 1 }
  };
  await writeFile(
    path.join(root, 'references', 'pipeline-config.json'),
    JSON.stringify({ ...base, ...overrides }, null, 2),
    'utf8'
  );
  return root;
}

test('writeOnboardingToConfig 拒绝把 work_root 写进 library.root（路径隔离是硬约束）', async () => {
  const root = await makeTempSkillRoot();
  const lib = path.join(os.tmpdir(), 'v2n-lib-isolated');

  await assert.rejects(
    writeOnboardingToConfig(root, { workRoot: path.join(lib, 'work'), libraryRoot: lib }),
    /WORK_INSIDE_LIBRARY/
  );
  await assert.rejects(
    writeOnboardingToConfig(root, { workRoot: lib, libraryRoot: lib }),
    /WORK_EQUALS_LIBRARY/
  );

  const cfg = JSON.parse(
    await readFile(path.join(root, 'references', 'pipeline-config.json'), 'utf8')
  );
  assert.equal(cfg.onboarding.completed, false);
  assert.equal(cfg.library.root, null);
});

test('writeOnboardingToConfig 写回交付出口时同步 delivery.feishu.enabled 并标记完成', async () => {
  const root = await makeTempSkillRoot();
  const cfg = await writeOnboardingToConfig(root, {
    model: 'small',
    profile: 'local-full',
    workRoot: path.join(os.tmpdir(), 'v2n-ok-work'),
    libraryRoot: path.join(os.tmpdir(), 'v2n-ok-lib'),
    cookiesFile: 'none',
    targets: 'local-markdown,feishu-doc',
    feishuAdapter: 'lark-cli',
    feishuFolder: '视频笔记',
    completeOnboarding: true
  });
  assert.equal(cfg.delivery.feishu.enabled, true);
  assert.equal(cfg.delivery.feishu.adapter, 'lark-cli');
  assert.equal(cfg.delivery.feishu.target_folder, '视频笔记');
  assert.deepEqual(cfg.delivery.default_targets, ['local-markdown', 'feishu-doc']);
  assert.equal(cfg.download.cookies_file, null);
  assert.equal(cfg.onboarding.completed, true);
  assert.equal(cfg.active_profile, 'local-full');
});

async function runSelfCheckCli(args) {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [path.join(skillRoot, 'scripts', 'self_check.mjs'), ...args],
      { maxBuffer: 8 * 1024 * 1024 }
    );
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: String(error.stdout || ''), stderr: String(error.stderr || error.message || '') };
  }
}

test('--complete-onboarding 缺项报 [ONBOARDING_INCOMPLETE]，未知出口报 [UNKNOWN_DELIVERY_TARGET]', async () => {
  // 只给部分参数：必须在写配置前被拦下（以前的实现会直接当成 completed）
  const partial = await runSelfCheckCli(['--complete-onboarding', '--model', 'small']);
  assert.notEqual(partial.code, 0);
  assert.match(partial.stderr, /ONBOARDING_INCOMPLETE/);
  assert.match(partial.stderr, /--profile/);
  assert.match(partial.stderr, /--cookies-file/);

  const badTarget = await runSelfCheckCli([
    '--complete-onboarding',
    '--model', 'small',
    '--profile', 'local-full',
    '--work-root', path.join(os.tmpdir(), 'v2n-w'),
    '--library-root', path.join(os.tmpdir(), 'v2n-lib'),
    '--cookies-file', 'none',
    '--targets', 'bogus-exporter'
  ]);
  assert.notEqual(badTarget.code, 0);
  assert.match(badTarget.stderr, /UNKNOWN_DELIVERY_TARGET/);
});
