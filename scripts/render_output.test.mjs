import assert from 'node:assert/strict';
import test from 'node:test';
import { renderNotes } from './render_output.mjs';

const content = {
  title: '奴工理论',
  summary: '全篇导语。',
  chapters: [
    {
      id: 'ch-01',
      title: '核心概念：什么是「奴工理论」',
      lead: '视频开篇就给出了定义。',
      sections: [
        {
          id: 'sec-01',
          title: '奴工理论的因果链条',
          start: 0,
          end: 142,
          blocks: [
            { type: 'paragraph', text: '视频提出一个核心命题。', t: 12 },
            {
              type: 'table',
              caption: '表面节省 vs 暗地代价',
              headers: ['表面节省', '暗地代价'],
              rows: [['极低的薪水', '极高的员工离职率']],
              t: 30
            },
            { type: 'quote', text: '企业把我当畜生，那我做出来的产品就是给畜生吃的。', t: 50 }
          ]
        }
      ]
    },
    {
      id: 'ch-02',
      title: '案例一：1906 年辛克莱《丛林》',
      lead: '',
      sections: [
        {
          id: 'sec-02',
          title: '时代背景',
          start: 142,
          end: 369,
          blocks: [
            { type: 'paragraph', text: '19 世纪末到 20 世纪初的美国。', t: 150 },
            { type: 'list', ordered: false, items: [{ text: '工人来源：欧洲贫苦移民', t: 160 }], t: 160 }
          ]
        }
      ]
    }
  ],
  appendices: [
    {
      id: 'ap-timeline',
      title: '关键人物/事件速查表',
      type: 'table',
      headers: ['时间', '人物/事件', '意义'],
      rows: [['1906', '辛克莱《丛林》出版', '推动食品安全立法']]
    },
    {
      id: 'ap-claims',
      title: '视频核心论点（可摘录）',
      type: 'list',
      ordered: true,
      items: ['低工资≠低成本']
    }
  ],
  glossary: [{ term: '木桶理论', definition: '短板决定整体水平' }],
  open_questions: ['作者如何定义「效率工资理论」']
};

test('一级章节用中文数字编号，二级用父章节序号', () => {
  const md = renderNotes(content, {});
  assert.match(md, /## 一、核心概念：什么是「奴工理论」/);
  assert.match(md, /### 1\.1 奴工理论的因果链条/);
  assert.match(md, /## 二、案例一：1906 年辛克莱《丛林》/);
  assert.match(md, /### 2\.1 时代背景/);
});

test('章导语渲染在标题下', () => {
  const md = renderNotes(content, {});
  assert.match(md, /视频开篇就给出了定义。/);
});

test('段落带时间戳，表格与引用块各自成型', () => {
  const md = renderNotes(content, {});
  assert.match(md, /〔00:12〕视频提出一个核心命题。/);
  assert.match(md, /\| 表面节省 \| 暗地代价 \|/);
  assert.match(md, /\| 极低的薪水 \| 极高的员工离职率 \|/);
  assert.match(md, /> 企业把我当畜生，那我做出来的产品就是给畜生吃的。/);
});

test('列表渲染成 bullet 并带时间戳', () => {
  const md = renderNotes(content, {});
  assert.match(md, /- 〔02:40〕工人来源：欧洲贫苦移民/);
});

test('结尾两个附表都在，核心论点带编号', () => {
  const md = renderNotes(content, {});
  assert.match(md, /## 附：关键人物\/事件速查表/);
  assert.match(md, /\| 1906 \| 辛克莱《丛林》出版 \| 推动食品安全立法 \|/);
  assert.match(md, /## 附：视频核心论点（可摘录）/);
  assert.match(md, /1\. 低工资≠低成本/);
});

test('术语表与未解问题保留', () => {
  const md = renderNotes(content, {});
  assert.match(md, /## 术语表/);
  assert.match(md, /\| 木桶理论 \| 短板决定整体水平 \|/);
  assert.match(md, /## 未解问题/);
  assert.match(md, /- 作者如何定义「效率工资理论」/);
});

test('元信息渲染在标题下', () => {
  const md = renderNotes(content, { source: 'v.mp4', duration: 1872, generated_at: '2026-12-01T00:00:00Z' });
  assert.match(md, /- 来源：`v\.mp4`/);
  assert.match(md, /- 时长：31:12/);
});

test('没有附表数据时不渲染附表标题', () => {
  const md = renderNotes({ ...content, appendices: [] }, {});
  assert.ok(!md.includes('关键人物/事件速查表'));
  assert.ok(!md.includes('视频核心论点'));
});

test('表格列数不齐时补空列，不截断内容', () => {
  const md = renderNotes({
    ...content,
    chapters: [{
      id: 'ch-01',
      title: '一章',
      sections: [{
        id: 'sec-01',
        title: '小节',
        start: 0,
        end: 10,
        blocks: [{ type: 'table', headers: ['A', 'B'], rows: [['x']], t: 1 }]
      }]
    }],
    appendices: []
  }, {});
  assert.match(md, /\| x \|  \|/);
});
