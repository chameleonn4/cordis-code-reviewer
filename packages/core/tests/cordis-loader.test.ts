import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createRuntimeLoaderConfig } from '../scripts/official-loader.js';

describe('official Cordis Loader entry point', () => {
  it('loads all dual-system services from cordis.yml without mutating the source config', () => {
    const tempDir = mkdtempSync(join(process.cwd(), '.cordis-loader-smoke-'));
    const configPath = resolve(process.cwd(), 'cordis.yml');
    const originalConfig = readFileSync(configPath, 'utf8');
    const runtimeConfig = createRuntimeLoaderConfig(configPath);
    const probePath = join(tempDir, 'loader-probe.mjs');
    const officialLoaderUrl = pathToFileURL(resolve(process.cwd(), 'scripts/official-loader.ts')).href;
    writeFileSync(
      probePath,
      `
      import { Context } from 'cordis';
      import Loader from '@cordisjs/loader';
      import {
        configureOfficialLoader,
        getLoaderService,
        stopOfficialLoader,
      } from ${JSON.stringify(officialLoaderUrl)};

      const ctx = new Context();
      ctx.plugin(Loader, { name: 'cordis', filename: process.argv[2] });
      configureOfficialLoader(ctx);
      await ctx.start();
      await ctx.lifecycle.flush();

      const requiredServices = [
        'agentRegistry',
        'git',
        'reviewAggregator',
        'evidenceVerifier',
        'llm',
        'judgeLlm',
        'sys1Decision',
        'reviewBrainAgent',
        'repoContextRetriever',
        'dualSystemOrchestrator',
        'martianEvaluation',
        'rsiEvolver',
      ];
      const loaded = Object.fromEntries(
        requiredServices.map((name) => [name, Boolean(getLoaderService(ctx, name))])
      );
      console.log('LOADER_RESULT:' + JSON.stringify(loaded));
      await ctx.stop();
      await stopOfficialLoader(ctx);
      `,
      'utf8',
    );
    try {
      const result = spawnSync(
        process.execPath,
        ['--expose-internals', '--import', 'tsx', probePath, runtimeConfig.path],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
          env: {
            ...process.env,
            BCILITE_API_KEY: 'loader-smoke-test-key',
            BCILAB_PRO_KEY: 'loader-smoke-judge-key',
          },
          timeout: 30_000,
        },
      );
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toContain('深度缺陷审查大脑');
      expect(output).toContain('"dualSystemOrchestrator":true');
      expect(output).toContain('"reviewBrainAgent":true');
      expect(output).toContain('"sys1Decision":true');
      expect(output).toContain('"repoContextRetriever":true');
      expect(output).toContain('"martianEvaluation":true');
      expect(output).toContain('"rsiEvolver":true');
      expect(output).not.toContain('TypeError:');
      expect(output).not.toContain('fetch failed');
      expect(readFileSync(configPath, 'utf8')).toBe(originalConfig);
    } finally {
      runtimeConfig.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('supports disabling optional sys1Decision plugin while keeping dualSystemOrchestrator loaded', () => {
    const tempDir = mkdtempSync(join(process.cwd(), '.cordis-disable-sys1-smoke-'));
    const configPath = resolve(process.cwd(), 'cordis.yml');
    const disabledConfig = createRuntimeLoaderConfig(configPath, ['sys1Decision']);
    const probePath = join(tempDir, 'profile-probe.mjs');
    const officialLoaderUrl = pathToFileURL(resolve(process.cwd(), 'scripts/official-loader.ts')).href;
    writeFileSync(
      probePath,
      `
      import { Context } from 'cordis';
      import Loader from '@cordisjs/loader';
      import { configureOfficialLoader, stopOfficialLoader } from ${JSON.stringify(officialLoaderUrl)};

      const ctx = new Context();
      ctx.plugin(Loader, { name: 'cordis', filename: process.argv[2] });
      configureOfficialLoader(ctx);
      await ctx.start();
      await ctx.lifecycle.flush();

      const loader = ctx.get('loader');
      const entries = [...loader.entries()];
      const state = {
        sys1Loaded: entries.some((entry) => Boolean(entry.context.get('sys1Decision'))),
        sys1Disabled: entries.find((entry) => entry.id === 'sys1Decision')?.disabled,
        brainLoaded: entries.some((entry) => Boolean(entry.context.get('reviewBrainAgent'))),
        orchestratorLoaded: entries.some((entry) => Boolean(entry.context.get('dualSystemOrchestrator'))),
      };
      console.log('PROFILE_RESULT:' + JSON.stringify(state));
      await ctx.stop();
      await stopOfficialLoader(ctx);
      `,
      'utf8',
    );
    try {
      const result = spawnSync(
        process.execPath,
        ['--expose-internals', '--import', 'tsx', probePath, disabledConfig.path],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
          env: {
            ...process.env,
            BCILITE_API_KEY: 'loader-smoke-test-key',
            BCILAB_PRO_KEY: 'loader-smoke-judge-key',
          },
          timeout: 30_000,
        },
      );
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toContain('"sys1Loaded":false');
      expect(output).toContain('"sys1Disabled":true');
      expect(output).toContain('"brainLoaded":true');
      expect(output).toContain('"orchestratorLoaded":true');
      expect(output).not.toContain('TypeError:');
      expect(output).not.toContain('fetch failed');
    } finally {
      disabledConfig.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
