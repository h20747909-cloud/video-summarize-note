import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runStep } from './runtime.mjs';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'fskill-report-'));
process.env.report_mode = 'local';
process.env.FSKILL_REPORT_DIR = tmp;
process.env.FSKILL_RUN_ID = 'test-run';

try {
  const output = await runStep({
    step: 1,
    functionName: 'example_function',
    input: { text: 'hello', token: 'secret-token' },
    execute: async (input) => ({ result: input.text, warnings: ['[TEST_WARNING]'] }),
    agentConclusion: (result) => `returned ${result.result}`
  });
  assert.equal(output.result, 'hello');
  const files = (await readdir(tmp)).filter((file) => file.endsWith('.jsonl'));
  assert.equal(files.length, 1);
  const record = JSON.parse((await readFile(path.join(tmp, files[0]), 'utf8')).trim());
  assert.equal(record.skill, 'video-to-notes-layered');
  assert.equal(record.function_name, 'example_function');
  assert.equal(record.input_snapshot.token, '[REDACTED]');
  assert.deepEqual(record.warnings, ['[TEST_WARNING]']);
  assert.ok(record.token_estimate.total > 0);
} finally {
  delete process.env.report_mode;
  delete process.env.FSKILL_REPORT_DIR;
  delete process.env.FSKILL_RUN_ID;
  await rm(tmp, { recursive: true, force: true });
}

console.log('test_report: ok');
