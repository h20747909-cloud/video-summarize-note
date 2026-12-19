import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultWorkDir, fillWriterCommand, runJob, slugifySource } from './job_runner.mjs';

const SKILL_SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 测试用的假 writer：按 {task} 写出合法产物，用来验证「后台挂着跑 + writer_cmd 自动衔接」。
const WRITER_SOURCE = [
  "import { readFile, writeFile } from 'node:fs/promises';",
  "import path from 'node:path';",
  "const env = process.env;",
  "const task = env.V2N_JOB_TASK || process.argv[2] || '';",
  "const partId = env.V2N_JOB_PART_ID || '';",
  "const workDir = env.V2N_JOB_WORK_DIR || '';",
  "const promptFile = env.V2N_JOB_PROMPT_FILE || '';",
  "const cut = path.join(workDir, 'artifacts', 'cut');",
  "const dump = (file, value) => writeFile(file, JSON.stringify(value, null, 2), 'utf8');",
  "if (task === 'segment') {",
  "  await dump(path.join(cut, partId + '.transcript.json'), { segments: [",
  "    { index: 0, start: 0, end: 2, text: '第一句字幕测试。' },",
  "    { index: 1, start: 2, end: 4, text: '第二句字幕测试。' }",
  '  ] });',
  "  await dump(path.join(cut, partId + '.summary.json'), {",
  "    part_id: partId, correction_mode: 'asr_only',",
  "    sections: [{ title: '开场', start: 0, end: 4 }],",
  "    details: [{ text: '第一句字幕测试', t: 0.5 }], timeline: [], claims: []",
  '  });',
  "} else if (task === 'editorial') {",
  "  const outline = JSON.parse(await readFile(path.join(workDir, 'artifacts', 'sections.json'), 'utf8'));",
  '  const section = outline.sections[0];',
  "  await dump(path.join(workDir, 'artifacts', 'notes.editorial.json'), {",
  "    title: '字幕测试视频', summary: '四秒字幕测试。',",
  "    chapters: [{ id: 'ch-01', title: '第一章 开场', lead: '开场白', sections: [{ id: section.id, title: '开场', blocks: [{ type: 'paragraph', text: '第一句字幕测试。第二句字幕测试。', t: 0 }] }] }],",
  '    glossary: [], open_questions: []',
  '  });',
  '}'
].join('\n');

let tmpRoot = '';
let skillRoot = '';
let workRoot = '';
let libraryRoot = '';
let sample = '';
let writerFile = '';
let hasFfmpeg = false;

function patchConfig(patch) {
  const file = path.join(skillRoot, 'references', 'pipeline-config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  if (patch.onboarding !== undefined) config.onboarding.completed = patch.onboarding;
  if (patch.workRoot !== undefined) config.workspace.work_root = patch.workRoot;
  if (patch.libraryRoot !== undefined) config.library.root = patch.libraryRoot;
  if (patch.writerCmd !== undefined) config.background.writer_cmd = patch.writerCmd;
  writeFileSync(file, JSON.stringify(config, null, 2));
}

function makeSample() {
  const dir = path.join(tmpRoot, 'media');
  mkdirSync(dir, { recursive: true });
  const srt = path.join(dir, 'sub.srt');
  writeFileSync(srt, '1\n00:00:00,000 --> 00:00:02,000\n第一句字幕测试\n\n2\n00:00:02,000 --> 00:00:04,000\n第二句字幕测试\n');
  const out = path.join(dir, 'sample.mp4');
  const base = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=4',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
    '-i', srt,
    '-map', '0:v', '-map', '1:a', '-map', '2:s',
    '-c:a', 'aac', '-c:s', 'mov_text', '-t', '4', out
  ];
  for (const codec of ['libx264', 'mpeg4']) {
    const res = spawnSync('ffmpeg', ['-c:v', codec, ...base], { encoding: 'utf8' });
    if (res.status === 0) return out;
  }
  throw new Error('ffmpeg 造样本失败');
}

function cli(args, options = {}) {
  const res = spawnSync(process.execPath, ['scripts/job_runner.mjs', ...args], {
    cwd: options.cwd || skillRoot,
    encoding: 'utf8',
    env: { ...process.env, ...(options.env || {}) }
  });
  return { code: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function writeSegmentFixtures(workDir, partId) {
  const cut = path.join(workDir, 'artifacts', 'cut');
  await writeFile(path.join(cut, partId + '.transcript.json'), JSON.stringify({
    segments: [
      { index: 0, start: 0, end: 2, text: '第一句字幕测试。' },
      { index: 1, start: 2, end: 4, text: '第二句字幕测试。' }
    ]
  }, null, 2));
  await writeFile(path.join(cut, partId + '.summary.json'), JSON.stringify({
    part_id: partId,
    correction_mode: 'asr_only',
    sections: [{ title: '开场', start: 0, end: 4 }],
    details: [{ text: '第一句字幕测试', t: 0.5 }],
    timeline: [],
    claims: []
  }, null, 2));
}

async function writeEditorialFixture(workDir, { bad = false } = {}) {
  const outline = JSON.parse(await readFile(path.join(workDir, 'artifacts', 'sections.json'), 'utf8'));
  const section = outline.sections[0];
  const blocks = bad
    ? [{ type: 'quote', text: '逐字稿里根本没有的假金句。', t: 1 }]
    : [{ type: 'paragraph', text: '第一句字幕测试。第二句字幕测试。', t: 0 }];
  await writeFile(path.join(workDir, 'artifacts', 'notes.editorial.json'), JSON.stringify({
    title: '字幕测试视频',
    summary: '四秒字幕测试。',
    chapters: [{
      id: 'ch-01', title: '第一章 开场', lead: '开场白',
      sections: [{ id: section.id, title: '开场', blocks }]
    }],
    glossary: [],
    open_questions: []
  }, null, 2));
}

before(() => {
  tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'v2n-job-'));
  skillRoot = path.join(tmpRoot, 'skill');
  cpSync(SKILL_SOURCE, skillRoot, {
    recursive: true,
    filter: (src) => !/(^|[\\/])(\.git|node_modules|state|coverage)([\\/]|$)/.test(src)
  });
  workRoot = path.join(tmpRoot, 'workroot');
  libraryRoot = path.join(tmpRoot, 'library');
  mkdirSync(workRoot, { recursive: true });
  mkdirSync(libraryRoot, { recursive: true });
  writerFile = path.join(tmpRoot, 'writer.mjs');
  writeFileSync(writerFile, WRITER_SOURCE);
  patchConfig({ onboarding: true, workRoot, libraryRoot, writerCmd: null });
  hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
  if (hasFfmpeg) sample = makeSample();
});

after(() => {
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------- 纯函数 ----------

test('slugifySource 把链接与本地路径都折成安全目录名', () => {
  assert.equal(slugifySource('https://www.bilibili.com/video/BV1xx411c7mD/?p=2'), 'BV1xx411c7mD');
  assert.equal(slugifySource('https://www.youtube.com/watch?v=abc123&t=10'), 'abc123');
  assert.equal(slugifySource('/tmp/我的 视频.mp4'), '我的-视频');
  assert.equal(slugifySource('/tmp/100%纯.mp4'), '100%纯');
  assert.equal(slugifySource(''), 'video-job');
  assert.ok(slugifySource('/tmp/' + 'x'.repeat(200) + '.mp4').length <= 80);
});

test('defaultWorkDir 优先用 name，否则用 slug', () => {
  assert.equal(defaultWorkDir('/root/work', 'https://youtu.be/xyz', 'my-job'), path.join('/root/work', 'my-job'));
  assert.equal(defaultWorkDir('/root/work', '/tmp/我的 视频.mp4'), path.join('/root/work', '我的-视频'));
});

test('fillWriterCommand 只替换已知占位符', () => {
  const filled = fillWriterCommand('node w.mjs {task} {part_id} "{prompt_file}" {unknown}', {
    task: 'segment', partId: 'part-01', promptFile: '/tmp/p.md'
  });
  assert.equal(filled, 'node w.mjs segment part-01 "/tmp/p.md" {unknown}');
  assert.equal(fillWriterCommand('echo {work_dir}{skill_root}', { workDir: '/w', skillRoot: '/s' }), 'echo /w/s');
  assert.equal(fillWriterCommand('no placeholders', {}), 'no placeholders');
});

// ---------- 交接点与错误路径 ----------

test('后台预检：onboarding 未完成直接失败，不提问', { skip: !hasFfmpeg }, () => {
  patchConfig({ onboarding: false });
  const res = cli(['start', '--source', sample, '--profile', 'local-lite',
    '--work-dir', path.join(workRoot, 'onboarding'), '--foreground', '--json']);
  patchConfig({ onboarding: true });
  assert.equal(res.code, 1);
  const job = JSON.parse(res.stdout);
  assert.equal(job.state, 'failed');
  assert.equal(job.error.code, 'ONBOARDING_INCOMPLETE');
});

test('工作目录落在知识库内会被拒绝', () => {
  const res = cli(['start', '--source', sample || path.join(tmpRoot, 'no.mp4'),
    '--work-dir', path.join(libraryRoot, 'bad-work'), '--foreground', '--json']);
  assert.equal(res.code, 1);
  assert.equal(JSON.parse(res.stdout).error.code, 'WORK_INSIDE_LIBRARY');
});

test('来源不存在报 SOURCE_NOT_FOUND，并把状态落盘', () => {
  const workDir = path.join(workRoot, 'missing-source');
  const res = cli(['start', '--source', path.join(tmpRoot, 'missing.mp4'), '--work-dir', workDir, '--foreground', '--json']);
  assert.equal(res.code, 1);
  const job = JSON.parse(res.stdout);
  assert.equal(job.error.code, 'SOURCE_NOT_FOUND');
  assert.ok(existsSync(path.join(workDir, 'artifacts', 'job.json')));
});

test('作业被占用时报 JOB_RUNNING，不并发跑', async () => {
  const workDir = path.join(workRoot, 'locked');
  await mkdir(path.join(workDir, 'artifacts'), { recursive: true });
  await writeFile(path.join(workDir, 'artifacts', 'job.json'), JSON.stringify({
    schema_version: 1, job_id: 'locked', work_dir: workDir, state: 'running',
    stages_done: {}, task_steps: {}
  }));
  writeFileSync(path.join(workDir, 'job.lock'), String(process.pid));
  await assert.rejects(() => runJob({ workDir, skillRoot, echo: false }), /JOB_RUNNING/);
});

test('start 冒烟：跑到分段写作交接点停下，并写出可用的提示词', { skip: !hasFfmpeg }, () => {
  const res = cli(['start', '--source', sample, '--profile', 'local-lite', '--name', 'handoff', '--foreground', '--json']);
  assert.equal(res.code, 0, res.stderr);
  const job = JSON.parse(res.stdout);
  assert.equal(job.state, 'awaiting_model');
  assert.equal(job.stage, 'awaiting_model_writing');
  assert.equal(job.execution_mode, 'single-pass');
  assert.equal(job.asr_strategy, 'subtitle_only');
  assert.ok(job.stages_done.segment_commands);
  assert.deepEqual(job.handoff.missing[0].files, ['part-01.transcript.json', 'part-01.summary.json']);
  const prompt = readFileSync(path.join(job.work_dir, 'artifacts', 'writing', 'part-01.prompt.md'), 'utf8');
  assert.ok(prompt.includes('artifacts/cut/part-01.transcript.json'), '提示词里的产物路径要和 worker 手册一致');
  assert.ok(!prompt.includes('{{'), '占位符应全部替换完');
  assert.ok(existsSync(path.join(job.work_dir, 'logs', 'job.log')));
});

test('模型写完分段产物后 resume，到成稿编辑层交接点停下', { skip: !hasFfmpeg }, async () => {
  const workDir = path.join(workRoot, 'handoff');
  await writeSegmentFixtures(workDir, 'part-01');
  const res = cli(['resume', workDir, '--json']);
  assert.equal(res.code, 0, res.stderr);
  const job = JSON.parse(res.stdout);
  assert.equal(job.state, 'awaiting_model');
  assert.equal(job.stage, 'awaiting_model_editorial');
  assert.ok(job.stages_done.stitch && job.stages_done.compose_sections);
  assert.ok(existsSync(path.join(workDir, 'artifacts', 'sections.json')));
  const promptFile = path.join(workDir, 'artifacts', 'writing', 'editorial.prompt.md');
  assert.ok(job.handoff.prompts.includes(promptFile));
  assert.ok(readFileSync(promptFile, 'utf8').includes('notes.editorial.json'));
});

test('补上编辑层后 resume 一路跑到 done 并交付，重复 resume 幂等', { skip: !hasFfmpeg }, async () => {
  const workDir = path.join(workRoot, 'handoff');
  await writeEditorialFixture(workDir);
  const res = cli(['resume', workDir, '--json']);
  assert.equal(res.code, 0, res.stderr);
  const job = JSON.parse(res.stdout);
  assert.equal(job.state, 'done');
  assert.equal(job.delivery.ok, true);
  assert.equal(job.result.notes_md, path.join(workDir, 'notes.md'));
  assert.ok(existsSync(path.join(workDir, 'notes.md')));
  assert.ok(existsSync(path.join(workDir, 'transcript.md')));
  const verify = JSON.parse(readFileSync(path.join(workDir, 'artifacts', 'verify.json'), 'utf8'));
  assert.equal(verify.ok, true, JSON.stringify(verify.errors));
  assert.ok(existsSync(path.join(workDir, 'artifacts', 'metrics.json')));
  assert.ok(existsSync(path.join(workDir, 'artifacts', 'delivery_report.json')));
  const again = cli(['resume', workDir, '--json']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).state, 'done');
});

test('verify 失败回退 merge/render/verify，改完编辑层 resume 只重跑这三步', { skip: !hasFfmpeg }, async () => {
  const workDir = path.join(workRoot, 'verify-fail');
  const start = cli(['start', '--source', sample, '--profile', 'local-lite', '--work-dir', workDir, '--foreground', '--json']);
  assert.equal(JSON.parse(start.stdout).state, 'awaiting_model');
  await writeSegmentFixtures(workDir, 'part-01');
  let job = JSON.parse(cli(['resume', workDir, '--json']).stdout);
  assert.equal(job.stage, 'awaiting_model_editorial');
  await writeEditorialFixture(workDir, { bad: true });
  const failed = cli(['resume', workDir, '--json']);
  assert.equal(failed.code, 1);
  job = JSON.parse(failed.stdout);
  assert.equal(job.state, 'failed');
  assert.equal(job.error.code, 'VERIFY_FAILED');
  assert.ok(!job.stages_done.merge_notes && !job.stages_done.render_output && !job.stages_done.verify_notes);
  assert.ok(job.stages_done.stitch, '转写产物不该被回退');
  await writeEditorialFixture(workDir);
  const ok = cli(['resume', workDir, '--json']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).state, 'done');
});

// ---------- 无人值守：writer_cmd 钩子 ----------

test('writer_cmd 钩子让整条流水线无人值守跑完', { skip: !hasFfmpeg }, () => {
  const workDir = path.join(workRoot, 'writer-job');
  const template = JSON.stringify(process.execPath) + ' ' + JSON.stringify(writerFile) + ' {task} {part_id} {prompt_file} {work_dir}';
  const res = cli(['start', '--source', sample, '--profile', 'local-lite',
    '--work-dir', workDir, '--writer-cmd', template, '--foreground', '--json']);
  assert.equal(res.code, 0, res.stdout.slice(0, 500) + res.stderr);
  const job = JSON.parse(res.stdout);
  assert.equal(job.state, 'done');
  assert.equal(job.delivery.ok, true);
  assert.equal(job.handoff, null);
  assert.ok(existsSync(path.join(workDir, 'notes.md')));
});

test('配置里的 background.writer_cmd 也能生效（不用每次传参）', { skip: !hasFfmpeg }, () => {
  const workDir = path.join(workRoot, 'writer-config');
  const template = JSON.stringify(process.execPath) + ' ' + JSON.stringify(writerFile) + ' {task} {part_id} {prompt_file} {work_dir}';
  patchConfig({ writerCmd: template });
  try {
    const res = cli(['start', '--source', sample, '--profile', 'local-lite', '--work-dir', workDir, '--foreground', '--json']);
    assert.equal(res.code, 0, res.stdout.slice(0, 500) + res.stderr);
    assert.equal(JSON.parse(res.stdout).state, 'done');
  } finally {
    patchConfig({ writerCmd: null });
  }
});

// ---------- 后台常驻与命令行 ----------

test('start 默认放手在后台跑，status / logs 能看进度', { skip: !hasFfmpeg }, async () => {
  const name = 'bg-job';
  const res = cli(['start', '--source', sample, '--profile', 'local-lite', '--name', name, '--json']);
  assert.equal(res.code, 0, res.stderr);
  const started = JSON.parse(res.stdout);
  assert.equal(started.detached, true);
  const workDir = path.join(workRoot, name);
  assert.equal(started.work_dir, workDir);
  let job = started;
  for (let i = 0; i < 100; i += 1) {
    await delay(200);
    job = JSON.parse(cli(['status', workDir, '--json']).stdout);
    if (job.state === 'awaiting_model' || job.state === 'failed' || job.state === 'done') break;
  }
  assert.equal(job.state, 'awaiting_model', job.error ? job.error.message : '');
  assert.ok(job.stages_done.precheck);
  const jobs = JSON.parse(cli(['status', '--json']).stdout);
  assert.ok(jobs.some((item) => item.job_id === name));
  const logs = cli(['logs', workDir, '--tail', '5']);
  assert.equal(logs.code, 0);
  assert.ok(logs.stdout.trim().length > 0);
});

test('同名目录：同来源复用，不同来源自动加序号', { skip: !hasFfmpeg }, () => {
  const first = JSON.parse(cli(['start', '--source', sample, '--profile', 'local-lite', '--name', 'reuse', '--foreground', '--json']).stdout);
  assert.equal(first.work_dir, path.join(workRoot, 'reuse'));
  const second = JSON.parse(cli(['start', '--source', sample, '--profile', 'local-lite', '--name', 'reuse', '--foreground', '--json']).stdout);
  assert.equal(second.work_dir, first.work_dir, '同一来源应复用已有作业目录');
  assert.equal(second.state, 'awaiting_model');
  const other = JSON.parse(cli(['start', '--source', path.join(tmpRoot, 'other.mp4'), '--name', 'reuse', '--foreground', '--json']).stdout);
  assert.equal(other.work_dir, path.join(workRoot, 'reuse-2'));
  assert.equal(other.error.code, 'SOURCE_NOT_FOUND');
});

test('未知子命令与缺参给出明确错误码', () => {
  const unknown = cli(['whatever']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /UNKNOWN_COMMAND/);
  const missing = cli(['start']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /MISSING_ARG/);
});
