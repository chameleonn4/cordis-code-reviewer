// Run the fast context contracts in the mutator's isolated Windows worker.
const { spawnSync } = require('node:child_process');
const { readFileSync, writeFileSync, lstatSync, unlinkSync } = require('node:fs');
const { join, resolve, relative, isAbsolute } = require('node:path');

const projectRoot = resolve(__dirname, '../../..');
const workerRoot = join(projectRoot, 'packages/core/target/mutation-workers');
const worker = relative(workerRoot, process.cwd());
if (worker && !worker.startsWith('..') && !isAbsolute(worker)) {
  // A copied core tsconfig cannot resolve its repository-relative extends.
  // Materialize only the private worker config; never write through a symlink.
  const configPath = join(process.cwd(), 'tsconfig.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const base = JSON.parse(readFileSync(join(projectRoot, 'tsconfig.json'), 'utf8'));
  if (lstatSync(configPath).isSymbolicLink()) unlinkSync(configPath);
  delete config.extends;
  config.compilerOptions = { ...base.compilerOptions, ...config.compilerOptions };
  writeFileSync(configPath, JSON.stringify(config));
}
const result = spawnSync(
  process.execPath,
  [
    join(projectRoot, 'node_modules/vitest/vitest.mjs'),
    'run',
    'tests/context-unit.test.ts',
    'tests/context-calls.test.ts',
  ],
  { cwd: process.cwd(), encoding: 'utf8' }
);
process.stdout.write(result.stdout ?? '');
process.stderr.write(result.stderr ?? '');
process.exit(result.status ?? 1);
