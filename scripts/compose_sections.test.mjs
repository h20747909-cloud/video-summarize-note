import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSkeleton, collectBlocks, normalizeItems } from './compose_sections.mjs';
import { mergeNotes } from './merge_notes.mjs';
import { suggestSections } from './suggest_sections.mjs';

const sections = [
  {
    id: 'sec-01',
    title: '谁在为低工资买单',
    start: 0,
    end: 120,
    paragraphs: [{ text: '第一段正文', t: 10 }],
    lists: [{ ordered: false, items: [{ text: '并列要点', t: 30 }] }],
    tables: [{ caption: '对比表', headers: ['A', 'B'], rows: [['x', 'y']], t: 40 }],
    quotes: [{ text: '金句一', t: 20 }],
    images: [{ file: 'assets/a.png', t: 30, caption: '图一' }],
    emphasis: [{ text: '加粗句', t: 50 }],
    gaps: [{ at: 60, note: '这里没转写出来' }]
  },
  {
    id: 'sec-02',
    title: '低工资的真实代价',
    start: 120,
    end: 240,
    paragraphs: [{ text: '第二段正文', t: 150 }]
  }
];

const summaries = [
  {
    part_id: 'part-01',
    start: 0,
    end: 240,
    details: [{ kind: 'command', text: 'npm install', t: 40 }],
    timeline: [{ time: '1914.1.5', name: '福特五美元日薪', meaning: '离职率从 370% 降到 16%' }],
    claims: [{ text: '低工资≠低成本', t: 130 }]
  }
];

test('keypoints 兼容新对象形态与老字符串形态', () => {
  const objects = normalizeItems([{ text: 'a', t: 1 }]);
  assert.deepEqual(objects, [{ text: 'a', t: 1 }]);
  const strings = normalizeItems(['b'], 5);
  assert.deepEqual(strings, [{ text: 'b', t: 5 }]);
});

test('小节内容摊平成按时间排序的块', () => {
  const blocks = collectBlocks(sections[0]);
  // 按 t 排序：段落 10 / 金句 20 / 列表 30 / 图片 30 / 表格 40
  assert.deepEqual(blocks.map((b) => b.type), ['paragraph', 'quote', 'list', 'image', 'table']);
  assert.equal(blocks[0].text, '第一段正文');
  assert.equal(blocks[0].t, 10);
  assert.deepEqual(blocks[1], { type: 'quote', text: '金句一', t: 20 });
  assert.deepEqual(blocks[4].rows, [['x', 'y']]);
});

test('骨架沿用子 agent 给的小节，段落落在对应小节', () => {
  const skeleton = buildSkeleton({ sections, summaries });
  assert.equal(skeleton.sections.length, 2);
  assert.equal(skeleton.sections[0].id, 'sec-01');
  assert.equal(skeleton.sections[0].title, '谁在为低工资买单');
  assert.equal(skeleton.sections[0].blocks.length, 5);
  assert.equal(skeleton.sections[1].blocks.length, 1);
  assert.equal(skeleton.sections[1].blocks[0].text, '第二段正文');
});

test('details、timeline、claims 汇总到骨架顶层', () => {
  const skeleton = buildSkeleton({ sections, summaries });
  assert.equal(skeleton.details.length, 1);
  assert.equal(skeleton.details[0].text, 'npm install');
  assert.equal(skeleton.timeline.length, 1);
  assert.equal(skeleton.timeline[0].name, '福特五美元日薪');
  assert.equal(skeleton.claims.length, 1);
  assert.equal(skeleton.claims[0].text, '低工资≠低成本');
});

test('子 agent 没给小节时用候选切点兜底', () => {
  const skeleton = buildSkeleton({
    sections: [],
    summaries,
    candidates: [{ start: 0, end: 120 }, { start: 120, end: 240 }]
  });
  assert.equal(skeleton.sections.length, 2);
  assert.equal(skeleton.sections[0].start, 0);
  assert.equal(skeleton.sections[1].start, 120);
});

test('按静音间隔算候选切点的兜底路径可用', () => {
  const segments = [
    { start: 0, end: 5, text: '第一句。' },
    { start: 5, end: 10, text: '第二句。' },
    { start: 60, end: 65, text: '停顿之后。' }
  ];
  const candidates = suggestSections(segments, { min_gap_seconds: 8, max_section_seconds: 240, min_section_seconds: 45 }).sections;
  assert.ok(candidates.length >= 1, '长停顿应当切出候选小节');
  assert.equal(candidates[0].start, 0);
});

test('合并：编辑层编章，小节内容保留骨架的', () => {
  const skeleton = buildSkeleton({ sections, summaries });
  const content = mergeNotes(skeleton, {
    title: '测试笔记',
    summary: '一段摘要',
    chapters: [
      {
        id: 'ch-01',
        title: '第一部分',
        lead: '本章导语',
        sections: [{ id: 'sec-01', title: '谁在为低工资买单' }]
      },
      {
        id: 'ch-02',
        title: '第二部分',
        sections: [{ id: 'sec-02', title: '低工资的真实代价' }]
      }
    ]
  });
  assert.equal(content.title, '测试笔记');
  assert.equal(content.chapters.length, 2);
  assert.equal(content.chapters[0].title, '第一部分');
  assert.equal(content.chapters[0].lead, '本章导语');
  assert.equal(content.chapters[0].sections[0].title, '谁在为低工资买单');
  assert.equal(content.chapters[0].sections[0].blocks.length, 5);
  assert.equal(content.chapters[1].sections[0].blocks.length, 1);
});

test('合并：有 timeline 与 claims 时生成两个附录', () => {
  const skeleton = buildSkeleton({ sections, summaries });
  const content = mergeNotes(skeleton, {
    chapters: [{ title: '一章', sections: [{ id: 'sec-01', title: '小节一' }, { id: 'sec-02', title: '小节二' }] }]
  });
  assert.equal(content.appendices.length, 2);
  const timeline = content.appendices.find((a) => a.type === 'table');
  assert.deepEqual(timeline.headers, ['时间', '人物/事件', '意义']);
  assert.deepEqual(timeline.rows, [['1914.1.5', '福特五美元日薪', '离职率从 370% 降到 16%']]);
  const claims = content.appendices.find((a) => a.type === 'list');
  assert.deepEqual(claims.items, ['低工资≠低成本']);
});

test('合并：没有 timeline / claims 时不生成附录', () => {
  const skeleton = buildSkeleton({ sections, summaries: [] });
  const content = mergeNotes(skeleton, {
    chapters: [{ title: '一章', sections: [{ id: 'sec-01', title: '小节一' }, { id: 'sec-02', title: '小节二' }] }]
  });
  assert.equal(content.appendices.length, 0);
});

test('合并：编辑层可以整段覆盖内容块', () => {
  const skeleton = buildSkeleton({ sections, summaries });
  const content = mergeNotes(skeleton, {
    chapters: [{
      title: '一章',
      sections: [{
        id: 'sec-01',
        title: '小节一',
        blocks: [{ type: 'paragraph', text: '我改写的段落', t: 5 }]
      }, { id: 'sec-02', title: '小节二' }]
    }]
  });
  assert.equal(content.chapters[0].sections[0].blocks.length, 1);
  assert.equal(content.chapters[0].sections[0].blocks[0].text, '我改写的段落');
});

test('合并：引用不存在的小节报错', () => {
  const skeleton = buildSkeleton({ sections, summaries });
  assert.throws(() => mergeNotes(skeleton, {
    chapters: [{ title: '一章', sections: [{ id: 'sec-99', title: '不存在' }] }]
  }), /SECTION_UNKNOWN/);
});

test('合并：小节没被编进任何章时报错', () => {
  const skeleton = buildSkeleton({ sections, summaries });
  assert.throws(() => mergeNotes(skeleton, {
    chapters: [{ title: '一章', sections: [{ id: 'sec-01', title: '小节一' }] }]
  }), /SECTION_UNASSIGNED/);
});

test('合并：编辑层和骨架都没有标题时报错', () => {
  const untitled = buildSkeleton({
    sections: [{ id: 'sec-01', title: '', start: 0, end: 120 }],
    summaries
  });
  assert.throws(() => mergeNotes(untitled, {
    chapters: [{ title: '一章', sections: [{ id: 'sec-01' }] }]
  }), /SECTION_TITLE_MISSING/);
});

test('合并：同一层标题重复报错', () => {
  const skeleton = buildSkeleton({ sections, summaries });
  assert.throws(() => mergeNotes(skeleton, {
    chapters: [{ title: '一章', sections: [{ id: 'sec-01', title: '同名' }, { id: 'sec-02', title: '同名' }] }]
  }), /SECTION_TITLE_DUPLICATED/);
});

test('合并：章标题重复报错', () => {
  const skeleton = buildSkeleton({ sections, summaries });
  assert.throws(() => mergeNotes(skeleton, {
    chapters: [
      { title: '同名章', sections: [{ id: 'sec-01', title: '小节一' }] },
      { title: '同名章', sections: [{ id: 'sec-02', title: '小节二' }] }
    ]
  }), /CHAPTER_TITLE_DUPLICATED/);
});
