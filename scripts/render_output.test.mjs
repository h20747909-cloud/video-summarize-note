import assert from 'node:assert/strict';
import test from 'node:test';
import { renderNotes, escapeCell } from './render_output.mjs';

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

test('escapeCell：竖线转义、竖线前的整段反斜杠翻倍、换行压平', () => {
  assert.equal(escapeCell('A|B'), 'A\\|B');
  // 一个反斜杠 + 竖线 -> 两个反斜杠 + 转义竖线
  assert.equal(escapeCell('A\\|B'), `A${'\\'.repeat(2)}\\|B`);
  // 两个反斜杠 + 竖线 -> 四个反斜杠 + 转义竖线（整段翻倍，只翻最后一个会让竖线变成分隔符）
  assert.equal(escapeCell(`A${'\\'.repeat(2)}|B`), `A${'\\'.repeat(4)}\\|B`);
  assert.equal(escapeCell('第一行\n第二行'), '第一行 第二行');
  assert.equal(escapeCell(null), '');
});

test('escapeCell：不含竖线的反斜杠原样保留（行内代码里的 Windows 路径不能翻倍）', () => {
  assert.equal(escapeCell('`C:\\Users\\周子聪\\a.txt`'), '`C:\\Users\\周子聪\\a.txt`');
  assert.equal(escapeCell('C:\\Users'), 'C:\\Users');
});

test('表格行保持 2 列：单元格里的竖线、反斜杠、换行都不会把表格打散', () => {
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
        blocks: [{
          type: 'table',
          headers: ['项', '说明'],
          rows: [
            ['A|B', '裸竖线'],
            ['A\\|B', '一个反斜杠'],
            [`A${'\\'.repeat(2)}|B`, '两个反斜杠'],
            ['`a|b`', '代码里的裸竖线'],
            ['`C:\\dir\\|x`', '代码里反斜杠加竖线'],
            ['第一行\n第二行', '换行']
          ],
          t: 1
        }]
      }]
    }],
    appendices: [],
    glossary: []
  }, {});
  const rows = md.split('\n').filter((line) => line.startsWith('| ') && !line.includes('---'));
  assert.equal(rows.length, 7, '表头 + 6 个数据行');
  for (const row of rows) {
    // 去掉被转义的竖线后，剩下的竖线只应是列分隔符
    const separators = row.replace(/\\\|/g, '').split('|').length - 2;
    assert.equal(separators, 2, `应保持 2 列：${row}`);
  }
  // 纯文本单元格的转义形式：竖线前反斜杠数量翻倍，竖线本身加一个反斜杠
  assert.ok(md.includes('| A\\|B |'), '裸竖线');
  assert.ok(md.includes(`| A${'\\'.repeat(3)}|B |`), '一个反斜杠应变成两个 + 转义竖线');
  assert.ok(md.includes(`| A${'\\'.repeat(5)}|B |`), '两个反斜杠应变成四个 + 转义竖线');
  assert.ok(md.includes('第一行 第二行'), '换行应压成空格');
  // 已知局限：行内代码里紧挨竖线的反斜杠会多出一个（GFM 在代码里也按转义处理 \|）
});

test('术语表单元格同样转义', () => {
  const md = renderNotes({
    ...content,
    glossary: [{ term: 'A|B', definition: 'x|y' }]
  }, {});
  assert.ok(md.includes('| A\\|B | x\\|y |'));
});
