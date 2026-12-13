import { readdir, readFile, stat } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

async function pathExists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function listCaseFiles(dirPath) {
  if (!(await pathExists(dirPath))) return [];
  const entries = await readdir(dirPath, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) files.push(...await listCaseFiles(fullPath));
    if (entry.isFile() && entry.name.endsWith('.case.json')) files.push(fullPath);
  }
  return files;
}

function sameFile(left, right) {
  if (!left || !right) return false;
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return path.resolve(left) === path.resolve(right);
  }
}

export async function summarizeTestcases(skillRoot = process.cwd()) {
  const testcaseDir = path.join(skillRoot, 'testcases');
  const files = await listCaseFiles(testcaseDir);
  const summary = { file_count: files.length, assertion_count: 0, functions: {}, invalid_cases: [] };
  for (const file of files) {
    try {
      const testcase = JSON.parse(await readFile(file, 'utf8'));
      const functionName = testcase.function_name || 'unknown';
      const assertionCount = Array.isArray(testcase.assertions) ? testcase.assertions.length : 0;
      summary.functions[functionName] ||= { case_count: 0, assertion_count: 0 };
      summary.functions[functionName].case_count += 1;
      summary.functions[functionName].assertion_count += assertionCount;
      summary.assertion_count += assertionCount;
    } catch (error) {
      summary.invalid_cases.push({ file: path.relative(skillRoot, file), error: error.message });
    }
  }
  return summary;
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  summarizeTestcases(path.resolve(process.argv[2] || '.'))
    .then((summary) => process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
