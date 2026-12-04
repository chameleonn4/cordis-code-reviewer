#!/usr/bin/env node

/**
 * 环境检查脚本
 * 检查项目运行所需的环境是否就绪
 */

import { execSync } from 'child_process';
import { existsSync } from 'fs';
import { resolve } from 'path';

const checks = [];
let hasError = false;

function check(name, fn) {
  checks.push({ name, fn });
}

function run(command) {
  try {
    return execSync(command, { encoding: 'utf-8', stdio: 'pipe' }).trim();
  } catch {
    return null;
  }
}

console.log('🔍 检查项目环境...\n');

// 检查Node.js版本
check('Node.js', () => {
  const version = process.version;
  const major = parseInt(version.slice(1).split('.')[0]);
  if (major >= 18) {
    return { success: true, message: `✅ Node.js ${version}` };
  }
  return { success: false, message: `❌ Node.js ${version} (需要 >= 18)` };
});

// 检查pnpm
check('pnpm', () => {
  const version = run('pnpm --version');
  if (version) {
    return { success: true, message: `✅ pnpm ${version}` };
  }
  return { success: false, message: '❌ pnpm 未安装 (运行: npm install -g pnpm)' };
});

// 检查依赖是否安装
check('依赖安装', () => {
  const nodeModules = resolve(process.cwd(), 'node_modules');
  if (existsSync(nodeModules)) {
    return { success: true, message: '✅ 依赖已安装' };
  }
  return { success: false, message: '❌ 依赖未安装 (运行: pnpm install)' };
});

// 检查core包是否编译
check('core编译', () => {
  const distPath = resolve(process.cwd(), 'packages/core/dist');
  if (existsSync(distPath)) {
    return { success: true, message: '✅ core包已编译' };
  }
  return { success: false, message: '⚠️  core包未编译 (运行: cd packages/core && pnpm build)' };
});

// The psql CLI is optional; the application uses the pg driver and loads DatabaseService by default.
check('PostgreSQL CLI (可选管理工具)', () => {
  const version = run('psql --version');
  if (version) {
    return { success: true, message: `✅ ${version}` };
  }
  return { success: true, message: '⚠️  psql 命令行工具未安装 (可选；数据库服务已由默认配置加载)' };
});

// 执行所有检查
for (const { name, fn } of checks) {
  const result = fn();
  console.log(`${name}: ${result.message}`);
  if (!result.success) {
    hasError = true;
  }
}

console.log('\n---\n');

if (hasError) {
  console.log('❌ 环境检查未通过，请根据上述提示修复问题。\n');
  process.exit(1);
} else {
  console.log('✅ 环境检查通过！你可以开始使用项目了。\n');
  console.log('📖 快速开始:');
    console.log('   1. 运行 Cordis 演示: pnpm demo');
  console.log('   2. 查看文档: docs/GETTING-STARTED.md');
  console.log('   3. 开发指南: docs/development-plan.md\n');
}
