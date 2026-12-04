import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createRuntimeLoaderConfig } from '../scripts/official-loader.js';

describe('official Cordis Loader entry point', () => {
  it('loads all configured services before rejecting an invalid Git revision without calling the model', () => {
    const tempDir = mkdtempSync(join(process.cwd(), '.cordis-loader-smoke-'));
    const configPath = resolve(process.cwd(), 'cordis.yml');
    const config = readFileSync(configPath, 'utf8');
    try {
      const result = spawnSync(
        process.execPath,
        [
          '--expose-internals',
          '--import',
          'tsx',
          'scripts/review-local.ts',
          '--repo',
          process.cwd(),
          '--base',
          'definitely-not-a-real-commit',
          '--config',
          configPath,
        ],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
          env: { ...process.env, BCILITE_API_KEY: 'loader-smoke-test-key' },
          timeout: 30_000,
        }
      );
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status).not.toBe(0);
      expect(output).toContain('Agent管理器已初始化');
      expect(output).toContain('深度缺陷审查大脑');
      expect(output).toContain('Git 提交引用无效: definitely-not-a-real-commit');
      expect(output).not.toContain("Cannot read properties of undefined (reading 'entries')");
      expect(output).not.toContain('TypeError:');
      expect(output).not.toContain('fetch failed');
      expect(readFileSync(configPath, 'utf8')).toBe(config);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('does not expose model review services when the required methodology plugin is disabled', () => {
    const tempDir = mkdtempSync(join(process.cwd(), '.cordis-no-method-smoke-'));
    const modulePath = (path: string) => `../dist/${path}`;
    const entries = [
      ['agentRegistry', 'plugins/services/agent-registry.js'],
      ['database', 'plugins/services/database.js'],
      ['git', 'plugins/services/git.js'],
      ['harnessRegistry', 'plugins/harness/harness-registry.js'],
      ['harnessLifecycle', 'plugins/harness/harness-lifecycle.js'],
      ['contextPolicies', 'plugins/harness/context-policies.js'],
      ['harnessRuntime', 'plugins/harness/harness-runtime.js'],
      ['contextProvider', 'plugins/services/context-provider.js'],
      ['reviewAggregator', 'plugins/services/review-aggregator.js'],
      ['evidenceVerifier', 'plugins/services/evidence-verifier.js'],
      ['reviewWorkflow', 'plugins/services/review-workflow.js'],
      ['methodMemory', 'plugins/services/method-memory.js'],
      ['llm', 'plugins/services/llm.js'],
      ['reviewBrainAgent', 'plugins/agents/review-brain-agent.js'],
      ['reviewBaseline', 'plugins/services/review-baseline.js'],
      ['martianEvaluation', 'plugins/services/martian-evaluation.js'],
      ['agentManager', 'plugins/services/agent-manager.js'],
    ];
    const config = entries
      .map(([id, file]) => {
        const llmConfig = id === 'llm'
          ? '\n  config:\n    provider: bciflash\n'
          : '';
        const managerConfig = id === 'agentManager' ? '\n  config:\n    defaultConcurrency: 2\n' : '';
        const harnessConfig = id === 'harnessRuntime'
          ? '\n  config:\n    spec:\n      schemaVersion: 1\n      id: loader-test\n      context:\n        id: file\n        version: 1.0.0\n        config: {}\n' : '';
        return `- id: ${id}\n  name: ${modulePath(file)}${llmConfig}${managerConfig}${harnessConfig}\n`;
      })
      .join('\n');
    const configPath = join(tempDir, 'cordis.yml');
    writeFileSync(configPath, config, 'utf8');
    const disabledConfig = createRuntimeLoaderConfig(configPath, ['methodMemory']);
    const probePath = join(tempDir, 'profile-probe.mjs');
    const officialLoaderUrl = pathToFileURL(resolve(process.cwd(), 'scripts/official-loader.ts')).href;
    writeFileSync(probePath, `
      import { Context } from 'cordis';
      import Loader from '@cordisjs/loader';
      import { configureOfficialLoader, stopOfficialLoader } from ${JSON.stringify(officialLoaderUrl)};
      const ctx = new Context();
      ctx.plugin(Loader, { name: 'cordis', filename: process.argv[2] });
      configureOfficialLoader(ctx);
      await ctx.start();
      const loader = ctx.get('loader');
      const entries = [...loader.entries()];
      const state = {
        methodMemoryLoaded: entries.some((entry) => Boolean(entry.context.get('methodMemory'))),
        reviewBaselineLoaded: entries.some((entry) => Boolean(entry.context.get('reviewBaseline'))),
        specializedAgentsLoaded: entries.filter(entry => entry.id.endsWith('Agent')).some(entry => Boolean(entry.context.get('reviewBrainAgent'))),
        agentManagerLoaded: entries.some((entry) => Boolean(entry.context.get('agentManager'))),
        methodMemoryDisabled: entries.find((entry) => entry.id === 'methodMemory')?.disabled,
      };
      console.log('PROFILE_RESULT:' + JSON.stringify(state));
      await ctx.stop();
      await stopOfficialLoader(ctx);
    `, 'utf8');
    try {
      const result = spawnSync(
        process.execPath,
        ['--expose-internals', '--import', 'tsx', probePath, disabledConfig.path],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
          env: { ...process.env, BCIFLASH_API_KEY: 'loader-smoke-test-key' },
          timeout: 30_000,
        }
      );
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toContain('"methodMemoryLoaded":false');
      expect(output).toContain('"reviewBaselineLoaded":false');
      expect(output).toContain('"agentManagerLoaded":true');
      expect(output).toContain('"methodMemoryDisabled":true');
      expect(output).not.toContain('TypeError:');
      expect(output).not.toContain('fetch failed');
    } finally {
      disabledConfig.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
