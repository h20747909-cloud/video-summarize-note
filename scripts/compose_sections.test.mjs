import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSkeleton, normalizeItems } from './compose_sections.mjs';
import { mergeNotes } from './merge_notes.mjs';

const summaries = [
  {
    part_id: 'part-01',
    start: 0,
    end: 120,
    keypoints: [{ text: '要点甲', t: 10 }, { text: '要点乙', t: 80 }],
    quotes: [{ text: '金句一', t: 20 }],
    images: [{ file: 'assets/a.png', t: 30, caption: '图一' }],
    details: [{ kind: 'command', text: 'npm install', t: 40 }]
  },
  {
    part_id: 'part-02',
    start: 120,
    end: 240,
    keypoints: [{ text: '要点丙', t: 150 }],
    quotes: [],
    images: [],
    details: [{ kind: 'filename', text: 'AGENTS.md', t: 200 }]
  }
];

test('keypoints 兼容新对象形态与老字符串形态', () => {
  const objects = normalizeItems([{ text: 'a', t: 1 }]);
  assert.deepEqual(objects, [{ text: 'a', t: 1 }]);
  const strings = normalizeItems(['b'], 5);
  assert.deepEqual(strings, [{ text: 'b', t: 5 }]);
});

test('要点按 t 落到对应章节', () => {
  const skeleton = buildSkeleton({
    summaries,
    candidates: [{ start: 0, end: 120 }, { start: 120, end: 240 }]
  });
  assert.equal(skeleton.sections.length, 2);
  assert.equal(skeleton.sections[0].points.length, 2);
  assert.equal(skeleton.sections[1].points.length, 1);
  assert.equal(skeleton.sections[0].points[0].text, '要点甲');
});

test('金句、图片、details 也按 t 落位', () => {
  const skeleton = buildSkeleton({
    summaries,
    candidates: [{ start: 0, end: 120 }, { start: 120, end: 240 }]
  });
  assert.equal(skeleton.sections[0].quotes.length, 1);
  assert.equal(skeleton.sections[0].images.length, 1);
  assert.equal(skeleton.sections[0].images[0].file, 'assets/a.png');
  assert.equal(skeleton.sections[0].details[0].text, 'npm install');
  assert.equal(skeleton.sections[1].details[0].text, 'AGENTS.md');
});

test('没有候选点时退化成一段一章', () => {
  const skeleton = buildSkeleton({ summaries, candidates: [] });
  assert.equal(skeleton.sections.length, 2);
  assert.equal(skeleton.sections[0].start, 0);
  assert.equal(skeleton.sections[1].start, 120);
});

test('没有 t 的要点也有去处，不会丢', () => {
  const skeleton = buildSkeleton({
    summaries: [{ part_id: 'p1', start: 0, end: 60, keypoints: ['裸字符串要点'] }],
    candidates: [{ start: 0, end: 60 }]
  });
  assert.equal(skeleton.sections[0].points.length, 1);
  assert.equal(skeleton.sections[0].points[0].text, '裸字符串要点');
});

test('合并：编辑层只补标题与行动项，要点保留骨架的', () => {
  const skeleton = buildSkeleton({ summaries, candidates: [{ start: 0, end: 120 }, { start: 120, end: 240 }] });
  const content = mergeNotes(skeleton, {
    title: '测试笔记',
    summary: '一段摘要',
    sections: [
      { id: 'sec-01', title: '开场', actions: ['做一件事'] },
      { id: 'sec-02', title: '深入' }
    ]
  });
  assert.equal(content.title, '测试笔记');
  assert.equal(content.sections[0].title, '开场');
  assert.equal(content.sections[0].points.length, 2);
  assert.deepEqual(content.sections[0].actions, ['做一件事']);
});

test('合并：编辑层可以整段覆盖要点', () => {
  const skeleton = buildSkeleton({ summaries, candidates: [{ start: 0, end: 120 }] });
  const content = mergeNotes(skeleton, {
    sections: [{ id: 'sec-01', title: '重写', points: [{ text: '我改写的要点', t: 5 }] }]
  });
  assert.equal(content.sections[0].points.length, 1);
  assert.equal(content.sections[0].points[0].text, '我改写的要点');
});

test('合并：缺标题报错', () => {
  const skeleton = buildSkeleton({ summaries, candidates: [{ start: 0, end: 120 }] });
  assert.throws(() => mergeNotes(skeleton, { sections: [{ id: 'sec-01' }] }), /SECTION_TITLE_MISSING/);
});

test('合并：标题重复报错', () => {
  const skeleton = buildSkeleton({ summaries, candidates: [{ start: 0, end: 120 }, { start: 120, end: 240 }] });
  assert.throws(() => mergeNotes(skeleton, {
    sections: [{ id: 'sec-01', title: '同一个' }, { id: 'sec-02', title: '同一个' }]
  }), /SECTION_TITLE_DUPLICATED/);
});
