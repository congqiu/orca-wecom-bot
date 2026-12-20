#!/usr/bin/env node
// WeCom Bot (orca-wecom-bot) 跨平台 node:test 自动化测试入口（零第三方依赖，支持转发 --test-name-pattern 等参数）。

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const suiteFiles = fs
  .readdirSync(__dirname)
  .filter((name) => name.endsWith('.test.mjs'))
  .sort()
  .map((name) => path.join(__dirname, name));

if (suiteFiles.length === 0) {
  console.error('未找到任何 *.test.mjs 测试文件。');
  process.exit(1);
}

const extraArgs = process.argv.slice(2);
const result = spawnSync(process.execPath, ['--test', ...extraArgs, ...suiteFiles], {
  stdio: 'inherit',
  env: process.env,
});

if (result.error) {
  console.error(result.error);
  process.exit(1);
}
process.exit(result.status ?? 1);
