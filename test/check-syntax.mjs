#!/usr/bin/env node
// 跨平台语法与清单不变量静态校验脚本（兼容 macOS / Linux / Windows，零外部依赖）。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function collectMjsFiles(relDir) {
  const fullDir = path.join(PLUGIN_ROOT, relDir);
  if (!fs.existsSync(fullDir)) return [];
  return fs.readdirSync(fullDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.mjs'))
    .map((d) => path.join(fullDir, d.name))
    .sort();
}

const files = [
  ...collectMjsFiles('src'),
  ...collectMjsFiles('mcp'),
  ...collectMjsFiles('test'),
];

for (const file of files) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}

const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'orca-plugin.json'), 'utf8'));
JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'jsconfig.json'), 'utf8'));

assert.equal(pkg.type, 'module', 'package.json type 必须为 module');
assert.equal(pkg.version, manifest.version, 'package.json 与 orca-plugin.json 版本号须一致');
assert.deepEqual(pkg.dependencies || {}, {}, '严禁引入任何第三方运行时依赖');

const panelPath = path.join(PLUGIN_ROOT, manifest.contributes.panels[0].entry);
const panelBuf = fs.readFileSync(panelPath);
assert.ok(
  panelBuf.length >= 3 && panelBuf[0] === 0xef && panelBuf[1] === 0xbb && panelBuf[2] === 0xbf,
  'ui/panel.html 首字节必须保留 UTF-8 BOM (0xEF 0xBB 0xBF)',
);

const panelScript = panelBuf.toString('utf8').match(/<script>([\s\S]*?)<\/script>/);
assert.ok(panelScript, '面板应包含内联脚本');
execFileSync(process.execPath, ['--check'], { input: panelScript[1], stdio: ['pipe', 'inherit', 'inherit'] });

console.log(`Syntax & manifest check passed (${files.length} ESM files verified, zero dependencies).`);
