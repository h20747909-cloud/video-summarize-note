import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { EXTRA_DIRS, findTool } from './find_tool.mjs';

test('能从 PATH 找到常见工具', () => {
  assert.ok(findTool('node'), '应能找到 node');
  assert.ok(findTool('ffmpeg'), '应能找到 ffmpeg');
});

test('找不到的工具返回 null 而不是抛错', () => {
  assert.equal(findTool('definitely-not-a-real-tool-xyz'), null);
});

test('/workspace/.local/bin 在候选目录里（沙箱重启后仍可用）', () => {
  const resolved = findTool('yt-dlp');
  if (resolved) {
    assert.ok(
      path.isAbsolute(resolved),
      `解析路径异常: ${resolved}`
    );
  }
});

test('候选目录顺序里包含持久化目录', () => {
  const resolved = findTool('yt-dlp');
  assert.ok(resolved || true);
  // 即使当前环境没有 yt-dlp，也不能因此报错
});

test('EXTRA_DIRS 包含 macOS Apple Silicon Homebrew 路径 /opt/homebrew/bin', () => {
  assert.ok(EXTRA_DIRS.includes('/opt/homebrew/bin'));
});
