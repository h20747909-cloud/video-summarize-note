import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseFrontMatter, parseTags, collectEntries, renderIndex, renderCategoryIndex } from './library_index.mjs';

async function makeLibrary() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'v2n-lib-'));
  await mkdir(path.join(root, 'AI与大模型', '大模型应用'), { recursive: true });
  await mkdir(path.join(root, '软件工程', '重构实践'), { recursive: true });
  await writeFile(
    path.join(root, 'AI与大模型', '大模型应用', 'notes.md'),
    '---\ntitle: 大模型应用\ncategory: AI 与大模型\ncategory_id: ai\n' +
    'tags: [AI 与大模型, 大模型]\nsource: "https://b23.tv/abc"\nduration: 3120.5\ngenerated_at: "2026-11-30T13:00:40.679Z"\n---\n# 正文\n'
  );
  await writeFile(
    path.join(root, 'AI与大模型', '大模型应用', 'meta.json'),
    JSON.stringify({
      title: '大模型应用', category_id: 'ai', category_name: 'AI 与大模型',
      tags: ['AI 与大模型', '大模型'], source: 'https://b23.tv/abc', duration: '3120.5',
      generated_at: '2026-11-30T13:00:40.679Z'
    })
  );
  await writeFile(
    path.join(root, '软件工程', '重构实践', 'notes.md'),
    '---\ntitle: 重构实践\ncategory: 软件工程\ncategory_id: engineering\ntags: [重构]\nduration: 600\n---\n# 正文\n'
  );
  return root;
}

test('front-matter 解析', () => {
  const front = parseFrontMatter('---\ntitle: "带: 冒号"\ntags: [a, b]\n---\n正文\n');
  assert.equal(front.title, '带: 冒号');
  assert.equal(front.tags, '[a, b]');
});

test('没有 front-matter 时返回空对象', () => {
  assert.deepEqual(parseFrontMatter('# 直接是正文\n'), {});
});

test('tags 解析', () => {
  assert.deepEqual(parseTags('[AI 与大模型, 大模型, Prompt]'), ['AI 与大模型', '大模型', 'Prompt']);
  assert.deepEqual(parseTags(''), []);
});

test('扫出分类与条目', async () => {
  const root = await makeLibrary();
  const { categories, entries } = await collectEntries(root);
  assert.equal(categories.length, 2);
  assert.equal(entries.length, 2);
  const ai = entries.find((e) => e.title === '大模型应用');
  assert.equal(ai.category, 'AI与大模型');
  assert.deepEqual(ai.tags, ['AI 与大模型', '大模型']);
  assert.equal(ai.source, 'https://b23.tv/abc');
});

test('缺 meta.json 时退到 front-matter', async () => {
  const root = await makeLibrary();
  const { entries } = await collectEntries(root);
  const dev = entries.find((e) => e.title === '重构实践');
  assert.equal(dev.category_id, 'engineering');
  assert.equal(dev.duration, '600');
});

test('总索引按分类列出条目', async () => {
  const root = await makeLibrary();
  const { categories, entries } = await collectEntries(root);
  const index = renderIndex({ categories, entries, generatedAt: '2026-11-30T00:00:00.000Z' });
  assert.match(index, /# 知识库索引/);
  assert.match(index, /共 2 条，2 个分类/);
  assert.match(index, /大模型应用/);
  assert.match(index, /重构实践/);
  assert.match(index, /#大模型/);
});

test('分类索引带返回总索引的链接', async () => {
  const root = await makeLibrary();
  const { categories, entries } = await collectEntries(root);
  const items = entries.filter((e) => e.category === '软件工程');
  const page = renderCategoryIndex('软件工程', items, '2026-11-30T00:00:00.000Z');
  assert.match(page, /# 软件工程/);
  assert.match(page, /\[\← 返回总索引\]\(\.\.\/index\.md\)/);
});

test('空目录不报错', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'v2n-empty-'));
  const { categories, entries } = await collectEntries(root);
  assert.deepEqual(entries, []);
  assert.doesNotThrow(() => renderIndex({ categories, entries, generatedAt: 'x' }));
});

test('发布到飞书后索引带飞书链接', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'v2n-feishu-'));
  const dir = path.join(root, '分类', '条目');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'notes.md'), '---\ntitle: 条目\n---\n# 正文\n');
  await writeFile(
    path.join(dir, 'meta.json'),
    JSON.stringify({
      title: '条目',
      feishu_url: 'https://example.feishu.cn/docx/doxcnFAKE',
      feishu_doc_id: 'doxcnFAKE'
    })
  );
  const { categories, entries } = await collectEntries(root);
  assert.equal(entries[0].feishu_url, 'https://example.feishu.cn/docx/doxcnFAKE');
  const index = renderIndex({ categories, entries, generatedAt: 'x' });
  assert.match(index, /\[飞书\]\(https:\/\/example\.feishu\.cn\/docx\/doxcnFAKE\)/);
});

test('没发布过的条目不带飞书链接', async () => {
  const root = await makeLibrary();
  const { categories, entries } = await collectEntries(root);
  const index = renderIndex({ categories, entries, generatedAt: 'x' });
  assert.doesNotMatch(index, /\[飞书\]/);
});
