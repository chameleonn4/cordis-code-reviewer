import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createRuntimeLoaderConfig } from '../scripts/official-loader.js';

describe('official Cordis Loader entry point', () => {
  it('loads all configured services before rejecting an invalid Git revision without calling the model', () => {
    const tempDir = mkdtempSync(join(process.cwd(), '.cordis-loader-smoke-'));
    const configPath = resolve(process.cwd(), 'cordis.aixj.yml');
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
          env: { ...process.env, AIXJ_API_KEY: 'loader-smoke-test-key' },
          timeout: 30_000,
        }
      );
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status).not.toBe(0);
      expect(output).toContain('Agent管理器已初始化');
      expect(output).toContain("bad revision 'definitely-not-a-real-commit'");
      expect(output).not.toContain("Cannot read properties of undefined (reading 'entries')");
      expect(output).not.toContain('TypeError:');
      expect(output).not.toContain('fetch failed');
      expect(readFileSync(configPath, 'utf8')).toBe(config);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('starts the review services with the methodology plugin disabled', () => {
    const tempDir = mkdtempSync(join(process.cwd(), '.cordis-no-method-smoke-'));
    const modulePath = (path: string) => `../dist/${path}`;
    const entries = [
      ['agentRegistry', 'plugins/services/agent-registry.js'],
      ['git', 'plugins/services/git.js'],
      ['contextProvider', 'plugins/services/context-provider.js'],
      ['reviewAggregator', 'plugins/services/review-aggregator.js'],
      ['methodMemory', 'plugins/services/method-memory.js'],
      ['llm', 'plugins/services/llm.js'],
      ['defectAgent', 'plugins/agents/defect-agent.js'],
      ['securityAgent', 'plugins/agents/security-agent.js'],
      ['maintainabilityAgent', 'plugins/agents/maintainability-agent.js'],
      ['performanceAgent', 'plugins/agents/performance-agent.js'],
      ['reviewBaseline', 'plugins/services/review-baseline.js'],
      ['aacrEvaluation', 'plugins/services/aacr-evaluation.js'],
      ['agentManager', 'plugins/services/agent-manager.js'],
    ];
    const config = entries
      .map(([id, file]) => {
        const llmConfig = id === 'llm'
          ? '\n  config:\n    provider: bciflash\n'
          : '';
        const managerConfig = id === 'agentManager' ? '\n  config:\n    defaultConcurrency: 2\n' : '';
        return `- id: ${id}\n  name: ${modulePath(file)}${llmConfig}${managerConfig}\n`;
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
      expect(output).toContain('PROFILE_RESULT:{"methodMemoryLoaded":false,"reviewBaselineLoaded":true,"agentManagerLoaded":true,"methodMemoryDisabled":true}');
      expect(output).not.toContain('TypeError:');
      expect(output).not.toContain('fetch failed');
    } finally {
      disabledConfig.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
