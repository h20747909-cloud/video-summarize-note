import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTargets, buildSummaryCard, deliverOutputs } from './deliver_output.mjs';

const skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function readSkillConfig() {
  return JSON.parse(await readFile(path.join(skillRoot, 'references', 'pipeline-config.json'), 'utf8'));
}

test('parseTargets 解析默认与自定义交付出口，非法出口报错', async () => {
  const cfg = await readSkillConfig();
  assert.deepEqual(parseTargets(null, cfg), ['local-markdown', 'archive-library']);
  assert.deepEqual(parseTargets('local-markdown,summary-card,local-markdown', cfg), [
    'local-markdown',
    'summary-card'
  ]);
  assert.throws(() => parseTargets('unknown-exporter', cfg), /UNKNOWN_DELIVERY_TARGET/);
});

test('buildSummaryCard 生成精简 IM 摘要卡片与结构化 JSON', async () => {
  const cfg = await readSkillConfig();
  const notes = [
    '# 分布式系统架构课',
    '',
    '## 一、核心原则',
    '- 幂等性与重试分离',
    '- 状态机驱动恢复',
    '',
    '## 附录：视频核心论点（可摘录）',
    '1. 没有观测性的并发等于盲飞'
  ].join('\n');

  const { cardJson, cardMarkdown } = buildSummaryCard({
    notesText: notes,
    category: '系统架构',
    duration: 320,
    source: 'https://example.com/v/1',
    config: cfg
  });

  assert.equal(cardJson.title, '分布式系统架构课');
  assert.equal(cardJson.duration, '05:20');
  assert.deepEqual(cardJson.bullets, ['幂等性与重试分离', '状态机驱动恢复']);
  assert.deepEqual(cardJson.claims, ['没有观测性的并发等于盲飞']);
  assert.match(cardMarkdown, /\*\*分布式系统架构课\*\*/);
  assert.match(cardMarkdown, /分类: 系统架构 \| 时长: 05:20/);
  assert.match(cardMarkdown, /没有观测性的并发等于盲飞/);
});

test('deliverOutputs 支持仅 local-markdown + summary-card（不触发飞书或知识库归档）', async () => {
  const cfg = await readSkillConfig();
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'v2n-deliver-'));
  await mkdir(path.join(workDir, 'assets'), { recursive: true });
  await writeFile(path.join(workDir, 'notes.md'), '# 测试笔记\n\n- 要点一\n- 要点二\n', 'utf8');
  await writeFile(path.join(workDir, 'transcript.md'), '# 测试逐字稿\n', 'utf8');

  const res = await deliverOutputs({
    workDir,
    targets: 'local-markdown,summary-card',
    title: '测试笔记',
    config: cfg
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.targets, ['local-markdown', 'summary-card']);
  assert.equal(res.results['local-markdown'].status, 'ok');
  assert.equal(res.results['summary-card'].status, 'ok');
  const cardText = await readFile(res.results['summary-card'].card_md, 'utf8');
  assert.match(cardText, /要点一/);
});

test('deliverOutputs 支持 archive-library 端到端归档并刷新索引', async () => {
  const cfg = await readSkillConfig();
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'v2n-work-'));
  const libRoot = await mkdtemp(path.join(os.tmpdir(), 'v2n-lib-'));
  await mkdir(path.join(workDir, 'assets'), { recursive: true });
  await writeFile(path.join(workDir, 'notes.md'), '# AI Agent 编排实践\n\n- Agent 工具调度\n', 'utf8');
  await writeFile(path.join(workDir, 'transcript.md'), '# 逐字稿\n\n今天讲 Agent 架构。\n', 'utf8');

  const res = await deliverOutputs({
    workDir,
    targets: 'local-markdown,archive-library,summary-card',
    title: 'AI Agent 编排实践',
    source: 'local.mp4',
    duration: '10:00',
    libraryRoot: libRoot,
    skillRoot,
    config: cfg
  });

  assert.equal(res.ok, true);
  assert.equal(res.results['archive-library'].status, 'ok');
  assert.equal(res.results['archive-library'].index_updated, true);
  const indexMd = await readFile(path.join(libRoot, 'index.md'), 'utf8');
  assert.match(indexMd, /AI Agent 编排实践/);
});
