#!/usr/bin/env node
// 发布版本一致性门禁：标签、tauri.conf.json、package.json、Cargo.toml 必须完全一致。
// 用法：node scripts/check-release-version.mjs v0.1.0
// 退出码：0 一致；1 版本不一致或文件读取失败；2 用法错误。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');

function fail(message) {
  console.error(message);
  process.exit(1);
}

function readText(relativePath) {
  const absolutePath = path.join(repoRoot, relativePath);
  try {
    return readFileSync(absolutePath, 'utf8');
  } catch (error) {
    fail(`无法读取 ${relativePath}: ${error.message}`);
  }
}

function readJsonVersion(relativePath) {
  const text = readText(relativePath);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    fail(`无法解析 ${relativePath}: ${error.message}`);
  }
  if (typeof parsed.version !== 'string' || parsed.version.length === 0) {
    fail(`${relativePath} 缺少字符串 version 字段`);
  }
  return parsed.version;
}

function readCargoPackageVersion(relativePath) {
  const lines = readText(relativePath).split(/\r?\n/);
  let inPackageSection = false;
  for (const line of lines) {
    const trimmed = line.trim();
    const section = /^\[([^\]]+)\]$/.exec(trimmed);
    if (section) {
      inPackageSection = section[1].trim() === 'package';
      continue;
    }
    if (!inPackageSection) {
      continue;
    }
    const match = /^version\s*=\s*"([^"]*)"\s*(?:#.*)?$/.exec(trimmed);
    if (match) {
      if (match[1].length === 0) {
        fail(`${relativePath} 的 [package].version 为空`);
      }
      return match[1];
    }
  }
  fail(`${relativePath} 的 [package] 段缺少 version 字段`);
}

const tag = process.argv[2];
if (typeof tag !== 'string' || tag.length === 0) {
  console.error('用法: node scripts/check-release-version.mjs <tag>（例如 v0.1.0）');
  process.exit(2);
}
if (!tag.startsWith('v')) {
  console.error(`标签必须以 v 开头: ${tag}`);
  process.exit(2);
}

const expected = tag.slice(1);
const sources = [
  ['src-tauri/tauri.conf.json', readJsonVersion('src-tauri/tauri.conf.json')],
  ['package.json', readJsonVersion('package.json')],
  ['src-tauri/Cargo.toml', readCargoPackageVersion('src-tauri/Cargo.toml')],
];

const mismatches = sources.filter(([, actual]) => actual !== expected);
if (mismatches.length > 0) {
  console.error(`版本不一致: 标签要求 ${expected}（来自 ${tag}）`);
  for (const [relativePath, actual] of sources) {
    const mark = actual === expected ? 'ok' : '不一致';
    console.error(`  ${relativePath}: ${actual} (${mark})`);
  }
  process.exit(1);
}

console.log(`version ok: ${tag}`);
