import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));

test('每个可执行脚本的入口守卫都用 sameFile 比较（symlink 下才不会静默失效）', () => {
  const files = readdirSync(scriptsDir).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'));
  assert.ok(files.length >= 10, `脚本数量异常: ${files.length}`);
  for (const file of files) {
    const text = readFileSync(path.join(scriptsDir, file), 'utf8');
    // 没有入口（不含 process.argv[1]）的是纯库（如 lib.mjs），跳过
    if (!text.includes('process.argv[1]')) continue;
    assert.match(
      text,
      /sameFile\(fileURLToPath\(import\.meta\.url\),\s*process\.argv\[1\]\)/,
      `${file} 的入口守卫没有用 sameFile —— 在 symlink 路径下会静默不执行`
    );
  }
});

test('脚本不得硬编码属于 pipeline-config 的参数', () => {
  const config = JSON.parse(readFileSync(path.join(scriptsDir, '..', 'references', 'pipeline-config.json'), 'utf8'));
  const forbidden = [
    config.segmentation.direct_max_seconds,
    config.segmentation.split_min_seconds,
    config.segmentation.segment_seconds,
    config.segmentation.overlap_seconds,
    config.segmentation.min_tail_seconds,
    config.alignment.similarity_threshold
  ];
  for (const file of readdirSync(scriptsDir).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'))) {
    const text = readFileSync(path.join(scriptsDir, file), 'utf8');
    // 只检查赋值/比较位置，允许出现在注释与报错文案里
    const code = text.split('\n').filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*')).join('\n');
    for (const value of forbidden) {
      const pattern = new RegExp(`=\\s*${value}\\b`);
      assert.ok(!pattern.test(code), `${file} 里出现硬编码参数 ${value}，应改读 pipeline-config.json`);
    }
  }
});

test('全流程不调用云端 API：脚本里不得出现云端 ASR 端点或密钥变量', () => {
  const banned = [/api\.minimax/i, /MINIMAX_API_KEY/, /speech_to_text/];
  for (const file of readdirSync(scriptsDir).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'))) {
    const text = readFileSync(path.join(scriptsDir, file), 'utf8');
    for (const pattern of banned) {
      assert.ok(!pattern.test(text), `${file} 里仍然引用了云端 ASR 接口（${pattern}）`);
    }
  }
});

test('本地转写脚本存在且以 faster-whisper 为引擎', () => {
  const script = path.join(scriptsDir, 'whisper_local.py');
  assert.ok(readFileSync(script, 'utf8').includes('from faster_whisper import WhisperModel'));
});
