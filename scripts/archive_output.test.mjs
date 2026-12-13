import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { sanitizeName, buildFrontMatter } from './archive_output.mjs';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'archive_output.mjs');

function runArchive(args) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  return { code: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

async function makeWorkDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v2n-archive-'));
  await mkdir(path.join(dir, 'assets'), { recursive: true });
  await writeFile(path.join(dir, 'notes.md'), '# 测试视频\n\n## 第一节\n\n![图](assets/f_001.png)\n', 'utf8');
  await writeFile(path.join(dir, 'transcript.md'), '# 逐字稿 — 测试视频\n\n- `00:00` 内容\n', 'utf8');
  await writeFile(path.join(dir, 'assets', 'f_001.png'), 'fake-png', 'utf8');
  return dir;
}

test('目录名会去掉文件系统非法字符', () => {
  assert.equal(sanitizeName('a/b:c*d?e'), 'a b c d e');
  assert.equal(sanitizeName('  正常标题  '), '正常标题');
  assert.equal(sanitizeName(''), '未命名');
  assert.ok(sanitizeName('x'.repeat(200)).length <= 80);
});

test('front-matter 含有分类、标签与归档路径', () => {
  const text = buildFrontMatter({
    title: '标题: 带冒号',
    category_name: 'AI 与大模型',
    category_id: 'ai',
    tags: ['AI 与大模型', '大模型'],
    source: 'C:/videos/a.mp4',
    duration: '25:00',
    generated_at: '2026-11-29T00:00:00.000Z',
    archived_to: 'C:/lib/AI与大模型/标题'
  });
  assert.ok(text.startsWith('---\n'));
  assert.ok(text.includes('category: AI 与大模型'));
  assert.ok(text.includes('category_id: ai'));
  assert.ok(text.includes('tags: [AI 与大模型, 大模型]'));
  assert.ok(text.includes('title: "标题: 带冒号"'));
  assert.ok(text.includes('archived_to:'));
});

test('归档后目录里有笔记、逐字稿、图片与 meta.json', async () => {
  const workDir = await makeWorkDir();
  const root = await mkdtemp(path.join(os.tmpdir(), 'v2n-lib-'));
  const tagPath = path.join(workDir, 'tag.json');
  await writeFile(tagPath, JSON.stringify({
    category: { id: 'ai', name: 'AI 与大模型', dir: 'AI与大模型' },
    title: '测试视频',
    score: 9,
    confidence: 0.8,
    fallback: false,
    matched: [{ category_id: 'ai', keyword: '大模型', count: 3 }]
  }), 'utf8');

  const result = runArchive([
    '--work-dir', workDir, '--root', root, '--tag', tagPath, '--title', '测试视频'
  ]);
  assert.equal(result.code, 0, result.stderr);

  const target = path.join(root, 'AI与大模型', '测试视频');
  const files = await readdir(target);
  assert.ok(files.includes('notes.md'));
  assert.ok(files.includes('transcript.md'));
  assert.ok(files.includes('meta.json'));
  assert.ok(files.includes('assets'));

  const notes = await readFile(path.join(target, 'notes.md'), 'utf8');
  assert.ok(notes.startsWith('---\n'), '归档副本应带 front-matter');
  assert.ok(notes.includes('![图](assets/f_001.png)'), '图片相对链接要保持有效');

  const meta = JSON.parse(await readFile(path.join(target, 'meta.json'), 'utf8'));
  assert.equal(meta.category_id, 'ai');
  assert.equal(meta.title, '测试视频');
  assert.ok(meta.archived_to.endsWith('测试视频'));
});

test('同名归档不会覆盖，会自动加序号', async () => {
  const workDir = await makeWorkDir();
  const root = await mkdtemp(path.join(os.tmpdir(), 'v2n-lib-'));
  const tagPath = path.join(workDir, 'tag.json');
  await writeFile(tagPath, JSON.stringify({
    category: { id: 'ai', name: 'AI 与大模型', dir: 'AI与大模型' },
    title: '重名视频', score: 5, confidence: 0.5, fallback: false, matched: []
  }), 'utf8');

  const first = runArchive(['--work-dir', workDir, '--root', root, '--tag', tagPath, '--title', '重名视频']);
  const second = runArchive(['--work-dir', workDir, '--root', root, '--tag', tagPath, '--title', '重名视频']);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(second.code, 0, second.stderr);

  const categoryDir = path.join(root, 'AI与大模型');
  const entries = await readdir(categoryDir);
  assert.ok(entries.includes('重名视频'));
  assert.ok(entries.includes('重名视频-2'));
});
