import assert from 'node:assert/strict';
import test from 'node:test';
import { collectSections, phraseGrounding, verifyNotes } from './verify_notes.mjs';

const transcript = {
  segments: [
    { start: 0, end: 5, text: '最近听到一个比较多的词叫奴工理论。' },
    { start: 5, end: 12, text: '企业以为占了低薪的便宜，到头来要为口碑支付代价。' }
  ]
};

test('章不算小节，只有它下面的小节参与校验', () => {
  const sections = collectSections({
    chapters: [{
      title: '第一章',
      lead: '章导语',
      sections: [{ id: 'sec-01', title: '小节一', blocks: [{ type: 'paragraph', text: '正文', t: 1 }] }]
    }]
  });
  assert.equal(sections.length, 1);
  assert.equal(sections[0].title, '小节一');
});

test('v1 平铺格式照样能遍历', () => {
  const sections = collectSections({
    sections: [{ title: '老格式', points: [{ text: '要点', t: 1 }], quotes: [], images: [] }]
  });
  assert.equal(sections.length, 1);
  assert.equal(sections[0].points.length, 1);
});

test('短语级落地率：原文里有的短语算命中，改写的也算', () => {
  const raw = '最近听到一个比较多的词叫奴工理论。';
  assert.ok(phraseGrounding('奴工理论的定义', raw) > 0.5, '改写尾词不该拉垮整体落地率');
  assert.ok(phraseGrounding('完全不相干的另一套说法量子纠缠', raw) < 0.3);
});

test('段落级幻觉被落地率抓出来', async () => {
  const result = await verifyNotes({
    chapters: [{
      title: '一章',
      sections: [{
        title: '小节',
        blocks: [{ type: 'paragraph', text: '这一段讲的是量子纠缠与超导磁场，实验数据完全对不上。', t: 1 }]
      }]
    }]
  }, transcript, { duration: 20 });
  assert.equal(result.ok, true, '落地率不足只是告警，不阻断');
  assert.ok(result.warnings.some((w) => w.code === 'POINT_NOT_IN_TRANSCRIPT'));
});

test('金句找不到出处是错误级', async () => {
  const result = await verifyNotes({
    chapters: [{
      title: '一章',
      sections: [{
        title: '小节',
        blocks: [{ type: 'quote', text: '逐字稿里根本没有这句话。', t: 1 }]
      }]
    }]
  }, transcript, { duration: 20 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'QUOTE_NOT_IN_TRANSCRIPT'));
});

test('表格列数与表头不一致报错', async () => {
  const result = await verifyNotes({
    chapters: [{
      title: '一章',
      sections: [{
        title: '小节',
        blocks: [{ type: 'table', headers: ['A', 'B'], rows: [['只有一列']], t: 1 }]
      }]
    }]
  }, transcript, { duration: 20 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'TABLE_ROW_MISMATCH'));
});

test('表格没有表头报错', async () => {
  const result = await verifyNotes({
    chapters: [{
      title: '一章',
      sections: [{
        title: '小节',
        blocks: [{ type: 'table', headers: [], rows: [['x']], t: 1 }]
      }]
    }]
  }, transcript, { duration: 20 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'TABLE_EMPTY'));
});

test('时间戳超出时长是错误级', async () => {
  const result = await verifyNotes({
    chapters: [{
      title: '一章',
      sections: [{
        title: '小节',
        blocks: [{ type: 'paragraph', text: '正文', t: 999 }]
      }]
    }]
  }, transcript, { duration: 20 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'TIMESTAMP_OUT_OF_RANGE'));
});

test('details 缺失是错误级', async () => {
  const result = await verifyNotes({
    chapters: [{ title: '一章', sections: [{ title: '小节', blocks: [{ type: 'paragraph', text: '正文', t: 1 }] }] }]
  }, transcript, { duration: 20, summaries: [{ part_id: 'part-01', details: [] }] });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'DETAILS_EMPTY'));
});

test('嵌套小节里的金句同样受检', async () => {
  const result = await verifyNotes({
    chapters: [{
      title: '一章',
      sections: [{
        title: '小节',
        blocks: [{ type: 'paragraph', text: '正文', t: 1 }],
        sections: [{
          title: '子小节',
          blocks: [{ type: 'quote', text: '子小节里的假金句。', t: 2 }]
        }]
      }]
    }]
  }, transcript, { duration: 20 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'QUOTE_NOT_IN_TRANSCRIPT'));
});
