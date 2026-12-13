import assert from 'node:assert/strict';
import test from 'node:test';
import { recommendModel } from './self_check.mjs';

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

import { checkPathSeparation, evaluateOnboarding } from './self_check.mjs';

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
