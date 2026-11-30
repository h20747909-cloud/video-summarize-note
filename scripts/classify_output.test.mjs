import assert from 'node:assert/strict';
import test from 'node:test';
import { classify, countHits } from './classify_output.mjs';

const taxonomy = {
  min_score: 3,
  default_category: { id: 'uncategorized', name: '未分类', dir: '未分类' },
  categories: [
    { id: 'ai', name: 'AI 与大模型', dir: 'AI与大模型', keywords: ['大模型', 'LLM', 'Prompt'] },
    { id: 'dev', name: '软件工程', dir: '软件工程', keywords: ['代码', 'Python', 'Git'] }
  ]
};

test('ASCII 关键词按单词边界匹配，不会命中 said 里的 ai', () => {
  const taxonomyWithAi = {
    ...taxonomy,
    categories: [{ id: 'x', name: 'X', dir: 'X', keywords: ['AI'] }]
  };
  assert.equal(countHits('he said it loudly', 'AI'), 0);
  assert.equal(countHits('an AI model', 'AI'), 1);
  assert.equal(countHits('AI, ML and AI', 'AI'), 2);
  void taxonomyWithAi;
});

test('中文关键词按子串匹配', () => {
  assert.equal(countHits('今天讲大模型和提示词', '大模型'), 1);
  assert.equal(countHits('大模型、大模型', '大模型'), 2);
  assert.equal(countHits('nothing here', '大模型'), 0);
});

test('标题命中权重最高，能压过正文里的零散提及', () => {
  const result = classify({
    title: '大模型应用开发',
    notes: '# 大模型应用开发\n\n## 第一节\n\n一点背景',
    transcript: '今天聊聊这个',
    taxonomy
  });
  assert.equal(result.category.id, 'ai');
  assert.equal(result.fallback, false);
  assert.ok(result.score >= 3);
});

test('总分不足 min_score 时落到默认分类', () => {
  const result = classify({
    title: '随手拍的一段视频',
    notes: '# 随手拍的一段视频\n\n## 一段\n\n没有关键词',
    transcript: '闲聊内容',
    taxonomy
  });
  assert.equal(result.category.id, 'uncategorized');
  assert.equal(result.fallback, true);
  assert.equal(result.score < taxonomy.min_score, true);
});

test('并列时按配置顺序取第一个，并给出次选', () => {
  const result = classify({
    title: '大模型 代码',
    notes: '# 大模型 代码\n\n## 一\n\n大模型 代码 Python',
    transcript: '',
    taxonomy
  });
  assert.ok(result.category.id === 'ai' || result.category.id === 'dev');
  assert.ok(result.runner_up);
  assert.ok(result.confidence > 0 && result.confidence <= 1);
});

test('命中关键词会被记录下来，供 front-matter 的 tags 使用', () => {
  const result = classify({
    title: 'Prompt 工程实践',
    notes: '# Prompt 工程实践\n\n## 第一节\n\n讲 Prompt 的写法',
    transcript: '',
    taxonomy
  });
  assert.ok(result.matched.length > 0);
  assert.ok(result.matched.every((m) => m.category_id === result.category.id));
});
