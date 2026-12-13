import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  stripFrontMatter,
  parseFrontMatter,
  escapeBody,
  rewriteImages,
  stripLeadingH1
} from './feishu/prepare_md.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.join(HERE, 'testdata');

test('剥掉 front-matter，正文保留', () => {
  const { text, frontMatter } = stripFrontMatter('---\ntitle: x\n---\n# 正文\n');
  assert.equal(frontMatter.trim(), 'title: x');
  assert.equal(text.trim(), '# 正文');
});

test('没有 front-matter 时原样返回', () => {
  const { text, frontMatter } = stripFrontMatter('# 正文\n');
  assert.equal(text, '# 正文\n');
  assert.equal(frontMatter, '');
});

test('正文里的 --- 不被当成 front-matter', () => {
  const { text } = stripFrontMatter('# 标题\n\n---\n\n## 下一章\n');
  assert.match(text, /---/);
});

test('front-matter 解析 key: value', () => {
  const meta = parseFrontMatter('title: "带: 冒号"\ntags: [a, b]\n');
  assert.equal(meta.title, '带: 冒号');
  assert.equal(meta.tags, '[a, b]');
});

test('转义 < 与 $，但不动 Markdown 结构字符', () => {
  const out = escapeBody('a < b 与 $100，还有 **加粗** 和 *斜体*');
  assert.match(out, /a \\< b/);
  assert.match(out, /\\\$100/);
  assert.match(out, /\*\*加粗\*\*/);
  assert.match(out, /\*斜体\*/);
});

test('代码块与行内代码里的字符不转义', () => {
  const out = escapeBody('前 `a < b` 后\n\n```\nx < y\n```\n');
  assert.match(out, /`a < b`/);
  assert.match(out, /x < y/);
});

test('图片路径改写成 @./ 形式', () => {
  const stats = { images: 0, missing: [] };
  const out = rewriteImages('![说明](assets/a.png)', ASSETS, path.join(ASSETS, 'assets'), stats);
  assert.equal(out, '![说明](@./assets/a.png)');
  assert.equal(stats.images, 1);
  assert.deepEqual(stats.missing, []);
});

test('图片缺失时降级成占位文字并计数', () => {
  const stats = { images: 0, missing: [] };
  const out = rewriteImages('![说明](assets/nope.png)', ASSETS, path.join(ASSETS, 'assets'), stats);
  assert.match(out, /⚠️ 图片缺失：assets\/nope\.png/);
  assert.deepEqual(stats.missing, ['assets/nope.png']);
  assert.equal(stats.images, 0);
});

test('远程图片原样保留', () => {
  const stats = { images: 0, missing: [] };
  const out = rewriteImages('![说明](https://example.com/a.png)', ASSETS, null, stats);
  assert.equal(out, '![说明](https://example.com/a.png)');
  assert.equal(stats.images, 0);
});

test('已有 @./ 写法不重复改写', () => {
  const stats = { images: 0, missing: [] };
  const out = rewriteImages('![说明](@./assets/a.png)', ASSETS, null, stats);
  assert.equal(out, '![说明](@./assets/a.png)');
});

test('剥掉首个 H1 并取出标题', () => {
  const { text, title } = stripLeadingH1('# 我的标题\n\n正文');
  assert.equal(title, '我的标题');
  assert.doesNotMatch(text, /^#/m);
});

test('没有 H1 时标题为空且正文不变', () => {
  const { text, title } = stripLeadingH1('正文第一行\n');
  assert.equal(title, '');
  assert.equal(text, '正文第一行\n');
});
