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
