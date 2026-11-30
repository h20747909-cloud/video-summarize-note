import assert from 'node:assert/strict';
import { readdir, readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

async function pathExists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function walk(dirPath) {
  if (!(await pathExists(dirPath))) return [];
  const entries = await readdir(dirPath, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const child = path.join(dirPath, entry.name);
    if (entry.isDirectory()) files.push(...await walk(child));
    if (entry.isFile() && entry.name.endsWith('.case.json')) files.push(child);
  }
  return files;
}

function getPathValue(context, expression) {
  const normalized = String(expression || '').replace(/\[(\d+)\]/g, '.$1');
  const [root, ...segments] = normalized.split('.').filter(Boolean);
  let current = context[root];
  for (const segment of segments) {
    if (current == null) return undefined;
    current = current[segment];
  }
  return current;
}

function defaultAssertions() {
  return [{ type: 'deep_equal', actual: 'output', expected: 'expected_output' }];
}

export function evaluateAssertion(assertion, context) {
  const type = assertion.type || 'deep_equal';
  const actual = getPathValue(context, assertion.actual || 'output');
  const expected = getPathValue(context, assertion.expected || 'expected_output');
  try {
    if (type === 'deep_equal') assert.deepStrictEqual(actual, expected);
    else if (type === 'equal' || type === 'strict_equal') assert.strictEqual(actual, expected);
    else if (type === 'contains' && typeof actual === 'string') assert.ok(actual.includes(String(expected)));
    else if (type === 'matches') assert.match(String(actual), new RegExp(String(expected)));
    else throw new Error(`Unsupported assertion type: ${type}`);
    return { ok: true, type, actual: assertion.actual || 'output', expected: assertion.expected || 'expected_output' };
  } catch (error) {
    return { ok: false, type, actual: assertion.actual || 'output', expected: assertion.expected || 'expected_output', message: error.message };
  }
}

export async function runTestcases(rootDir = process.cwd()) {
  const files = await walk(path.join(rootDir, 'testcases'));
  const results = [];
  for (const file of files) {
    const data = JSON.parse(await readFile(file, 'utf8'));
    const output = Object.prototype.hasOwnProperty.call(data, 'actual_output') ? data.actual_output : (data.mock_output ?? data.expected_output ?? {});
    const expectedOutput = data.expected_output ?? {};
    const assertions = (data.assertions?.length ? data.assertions : defaultAssertions()).map((assertion) => evaluateAssertion(assertion, {
      input: data.input ?? {},
      output,
      actual_output: output,
      mock_output: output,
      expected_output: expectedOutput
    }));
    results.push({ file: path.relative(rootDir, file), ok: assertions.every((item) => item.ok), function_name: data.function_name, assertions });
  }
  return { ok: results.every((item) => item.ok), count: results.length, results };
}

export async function exportCaseFromRecord(record, outDir) {
  const testCase = {
    schema_version: '0.1.0',
    kind: 'functional_skill_testcase',
    case_id: `${record.skill || 'skill'}__${record.function_name || 'function'}__${record.run_id || 'run'}`,
    skill: record.skill || 'unknown',
    function_name: record.function_name || 'unknown',
    input: record.input_snapshot ?? {},
    actual_output: record.output_snapshot ?? {},
    expected_output: record.output_snapshot ?? {},
    source_trace: { run_id: record.run_id, created_at: record.created_at },
    assertions: defaultAssertions()
  };
  await mkdir(outDir, { recursive: true });
  const filePath = path.join(outDir, `${testCase.case_id.replace(/[^a-zA-Z0-9_.-]+/g, '_')}.case.json`);
  await writeFile(filePath, `${JSON.stringify(testCase, null, 2)}\n`);
  return filePath;
}


function sameFile(a, b) {
  if (!a || !b) return false;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  runTestcases(path.resolve(process.argv[2] || '.'))
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      if (!result.ok) process.exitCode = 1;
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
