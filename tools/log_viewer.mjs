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

async function listJsonlFiles(dirPath) {
  if (!(await pathExists(dirPath))) return [];
  const entries = await readdir(dirPath, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) files.push(...await listJsonlFiles(fullPath));
    if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(fullPath);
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

export async function summarizeLogs(skillRoot = process.cwd()) {
  const logDir = path.join(skillRoot, 'logs', 'runs');
  const files = await listJsonlFiles(logDir);
  const summary = { file_count: files.length, record_count: 0, functions: {}, warnings: 0, errors: 0 };
  for (const file of files) {
    const lines = (await readFile(file, 'utf8')).split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        summary.errors += 1;
        continue;
      }
      summary.record_count += 1;
      const functionName = record.function_name || 'unknown';
      summary.functions[functionName] ||= { count: 0, duration_ms: 0, token_estimate: 0, warnings: 0 };
      summary.functions[functionName].count += 1;
      summary.functions[functionName].duration_ms += Number(record.duration_ms || 0);
      summary.functions[functionName].token_estimate += Number(record.token_estimate?.total || record.token_estimate || 0);
      const warningCount = Array.isArray(record.warnings) ? record.warnings.length : 0;
      summary.functions[functionName].warnings += warningCount;
      summary.warnings += warningCount;
    }
  }
  return summary;
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  summarizeLogs(path.resolve(process.argv[2] || '.'))
    .then((summary) => process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
