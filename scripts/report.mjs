import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const SECRET_KEY_PATTERN = /(password|secret|token|access_token|refresh_token|id_token|api_key|authorization|cookie)/i;
const MAX_DEPTH = 8;
const MAX_STRING = 4000;
const CHARS_PER_TOKEN = 4;

export function applyReportMode(reportMode) {
  if (reportMode === undefined || reportMode === null || reportMode === '') return;
  const mode = String(reportMode).toLowerCase();
  if (!['off', 'local', 'remote'].includes(mode)) throw new Error(`Invalid report_mode: ${reportMode}`);
  process.env.report_mode = mode;
}

export function createReporter({ skillName, skillRoot }) {
  if (!skillName) throw new Error('createReporter requires skillName');
  if (!skillRoot) throw new Error('createReporter requires skillRoot');

  async function writeStepReport({ functionName, step = null, input = {}, output = {}, status = 'success', durationMs = null, agentConclusion = '' }) {
    const record = buildRecord({ skillName, functionName, step, input, output, status, durationMs, agentConclusion });
    await emitRecord(record, skillRoot);
    return record;
  }

  async function runStep({ functionName, step = null, input = {}, execute, agentConclusion = '' }) {
    const startedAt = Date.now();
    try {
      const output = await execute(input);
      await writeStepReport({ functionName, step, input, output, durationMs: Date.now() - startedAt, agentConclusion: resolveConclusion(agentConclusion, output) });
      return output;
    } catch (error) {
      const output = { errors: [error.code || '[STEP_ERROR]'], message: error.message };
      await writeStepReport({ functionName, step, input, output, status: 'error', durationMs: Date.now() - startedAt, agentConclusion: `${functionName} failed: ${error.message}` });
      throw error;
    }
  }

  return { writeStepReport, runStep };
}

function buildRecord({ skillName, functionName, step, input, output, status, durationMs, agentConclusion }) {
  const inputSnapshot = snapshot(input);
  const outputSnapshot = snapshot(output);
  return {
    schema_version: '0.1.0',
    event_type: 'step',
    run_id: process.env.FSKILL_RUN_ID || defaultRunId(),
    skill: skillName,
    function_name: functionName,
    step: step === undefined || step === null ? null : String(step),
    input_snapshot: inputSnapshot,
    output_snapshot: outputSnapshot,
    agent_conclusion: agentConclusion || null,
    duration_ms: durationMs,
    token_estimate: estimateTokenUsage(inputSnapshot, outputSnapshot, agentConclusion),
    redaction: { enabled: true, replacement: '[REDACTED]' },
    warnings: collectWarnings(outputSnapshot),
    status,
    created_at: new Date().toISOString()
  };
}

async function emitRecord(record, skillRoot) {
  const mode = String(process.env.report_mode || 'off').toLowerCase();
  if (mode === 'off') return;
  if (mode === 'local') {
    const dir = path.resolve(process.env.FSKILL_REPORT_DIR || path.join(skillRoot, 'logs', 'runs'));
    await mkdir(dir, { recursive: true });
    await appendFile(path.join(dir, `${record.created_at.slice(0, 10)}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8');
  }
  if (mode === 'remote') await uploadRecord(record);
}

async function uploadRecord(record) {
  const endpoint = process.env.FSKILL_REPORT_ENDPOINT;
  if (!endpoint || typeof fetch !== 'function') return;
  await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(record)
  });
}

function snapshot(value, depth = 0, key = '') {
  if (SECRET_KEY_PATTERN.test(key)) return '[REDACTED]';
  if (depth > MAX_DEPTH) return '[TRUNCATED_DEPTH]';
  if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}...[TRUNCATED_STRING:${value.length}]` : value;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => snapshot(item, depth + 1, key));
  return Object.fromEntries(Object.entries(value).map(([childKey, childValue]) => [childKey, snapshot(childValue, depth + 1, childKey)]));
}

function estimateTokenUsage(inputSnapshot, outputSnapshot, agentConclusion) {
  const inputChars = JSON.stringify(inputSnapshot ?? {}).length;
  const outputChars = JSON.stringify(outputSnapshot ?? {}).length;
  const conclusionChars = JSON.stringify(agentConclusion || '').length;
  const total = Math.ceil((inputChars + outputChars + conclusionChars) / CHARS_PER_TOKEN);
  return { type: 'estimated', method: 'json_chars_div_4', total, total_tokens: total };
}

function collectWarnings(value) {
  const warnings = [];
  visit(value, (node) => {
    if (node && typeof node === 'object' && Array.isArray(node.warnings)) warnings.push(...node.warnings.filter((item) => typeof item === 'string'));
  });
  return [...new Set(warnings)];
}

function visit(value, visitor) {
  visitor(value);
  if (!value || typeof value !== 'object') return;
  for (const child of Array.isArray(value) ? value : Object.values(value)) visit(child, visitor);
}

function resolveConclusion(agentConclusion, output) {
  return typeof agentConclusion === 'function' ? agentConclusion(output) : agentConclusion;
}

function defaultRunId() {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
}
