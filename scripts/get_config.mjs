#!/usr/bin/env node
/**
 * get_config.mjs — 按需读取 pipeline-config.json 的指定配置段，避免把整份配置塞进上下文。
 */
import { fileURLToPath } from 'node:url';
import { parseArgs, loadConfig, skillRootFrom, sameFile } from './lib.mjs';

async function main() {
  const args = parseArgs();
  const config = await loadConfig(skillRootFrom(import.meta.url));
  const section = args.section && args.section !== true ? String(args.section) : null;
  const out = section ? { [section]: config[section] ?? null } : config;
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
