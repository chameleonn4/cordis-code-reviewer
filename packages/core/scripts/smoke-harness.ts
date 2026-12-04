import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { Context } from 'cordis';
import Loader from '@cordisjs/loader';
import type { HarnessRegistryService } from '../src/plugins/harness/harness-registry.js';
import type { HarnessRuntimeService } from '../src/plugins/harness/harness-runtime.js';
import type { AgentManager } from '../src/plugins/services/agent-manager.js';
import type { GitService } from '../src/plugins/services/git.js';
import type { ReviewBaselineService } from '../src/plugins/services/review-baseline.js';
import {
  configureOfficialLoader,
  getLoaderService,
  stopOfficialLoader,
  updateHarnessPlugins,
  requireMethodMemory,
} from './official-loader.js';

type LoaderEntry = {
  id: string;
  context: Context;
  update(options: { disabled: boolean }): Promise<void>;
};

async function main(): Promise<void> {
  let requests = 0;
  const server = createServer((request, response) => {
    request.resume();
    requests++;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        model: 'harness-mock',
        choices: [{ finish_reason: 'stop', message: { content: '{"findings":[]}' } }],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
      })
    );
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const directory = mkdtempSync(resolve('.cordis-harness-smoke-'));
  const contexts: Context[] = [];
  const registries: HarnessRegistryService[] = [];
  try {
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('config', 'user.name', 'Harness Smoke');
    git('config', 'user.email', 'harness@example.invalid');
    writeFileSync(join(directory, 'sample.ts'), 'export const value = 1;\n');
    git('add', 'sample.ts');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    writeFileSync(join(directory, 'sample.ts'), 'export const value = 2;\n');
    git('add', 'sample.ts');
    git('commit', '-qm', 'head');
    const head = git('rev-parse', 'HEAD');
    const require = createRequire(import.meta.url);
    const yaml = createRequire(require.resolve('@cordisjs/loader'))('js-yaml') as {
      load(source: string): Array<{ id: string; name: string; config?: Record<string, unknown> }>;
      dump(value: unknown): string;
    };
    const source = yaml.load(readFileSync(resolve('cordis.yml'), 'utf8'));
    for (const entry of source) {
      entry.name = entry.name.replace('./dist/', '../dist/');
      if (entry.id === 'llm') {
        entry.config = {
          provider: 'custom',
          baseURL: `http://127.0.0.1:${address.port}/v1`,
          apiKey: 'local-smoke-key',
          model: 'harness-mock',
        };
      }
    }
    const localConfig = yaml.dump(source);
    // This alternate plugin is a disposable fixture: it reuses the one production builder.
    writeFileSync(
      join(directory, 'probe.mjs'),
      `
      import { FilePolicy } from '../dist/context/policies.js';
      const filePolicy = new FilePolicy();
      export const inject = ['git', 'harnessRegistry'];
      export function apply(ctx) {
        const resource = { closed: false };
        ctx.effect(() => () => { resource.closed = true; });
        ctx.effect(() => ctx.harnessRegistry.register({
          descriptor: { kind: 'context', id: 'probe-context', version: '1.0.0', defaultConfig: filePolicy.descriptor.defaultConfig, requiredServices: ['git'] },
          validateConfig: (config) => filePolicy.validateConfig(config),
          async createFileContext(change, diff, config) {
            if (resource.closed) throw new Error('probe resource closed before task finished');
            const context = await filePolicy.createFileContext(change, diff, config);
            context.policy = { id: 'probe-context', version: '1.0.0' };
            context.metadata = { probe: true, resource: { isClosed: () => resource.closed } };
            return context;
          },
        }));
      }
    `
    );
    const load = async (name: string, probe: boolean) => {
      const configPath = join(directory, `${name}.yml`);
      const config = probe
        ? localConfig.replace('id: file', 'id: probe-context') +
          '- id: probeContext\n  name: ./probe.mjs\n'
        : localConfig;
      writeFileSync(configPath, config);
      const ctx = new Context();
      contexts.push(ctx);
      const errors: unknown[] = [];
      ctx.on('internal/error', (error) => {
        errors.push(error);
      });
      ctx.plugin(Loader, { name: 'cordis', filename: configPath });
      configureOfficialLoader(ctx);
      await ctx.start();
      assert.equal(errors.length, 0, String(errors));
      const entries = [...ctx.loader.entries()] as unknown as LoaderEntry[];
      assert.equal(entries.filter((entry) => entry.id === 'harnessRegistry').length, 1);
      assert.equal(entries.filter((entry) => entry.id === 'harnessRuntime').length, 1);
      const registry = getLoaderService<HarnessRegistryService>(ctx, 'harnessRegistry');
      registries.push(registry);
      return {
        ctx,
        entries,
        registry,
        runtime: getLoaderService<HarnessRuntimeService>(ctx, 'harnessRuntime'),
        git: getLoaderService<GitService>(ctx, 'git'),
        manager: getLoaderService<AgentManager>(ctx, 'agentManager'),
        baseline: getLoaderService<ReviewBaselineService>(ctx, 'reviewBaseline'),
      };
    };
    const standard = await load('standard', false);
    const alternate = await load('alternate', true);
    assert.notEqual(standard.registry, alternate.registry);
    assert.equal(standard.registry.list().length, 4);
    assert.equal(alternate.registry.list().length, 5);
    const diff = await standard.git.getDiff(base, head, directory);
    const first = await standard.manager.reviewPullRequest(diff);
    const second = await alternate.baseline.run(diff, 'single-model');
    assert(first.success && second.success);
    assert.equal(first.harness?.context.id, 'file');
    assert.equal(second.harness?.context.id, 'probe-context');
    const run = alternate.runtime.bind();
    let resource: { isClosed: () => boolean };
    let changed = false;
    const replacement = updateHarnessPlugins(alternate.ctx, [
      { id: 'probeContext', options: { disabled: true } },
      { id: 'probeContext', options: { disabled: false } },
    ]).then(() => { changed = true; });
    let admitted = false;
    const waiting = alternate.runtime.bindAsync().then(next => { admitted = true; return next; });
    try {
      await new Promise(done => setTimeout(done, 20));
      assert.equal(changed, false);
      assert.equal(admitted, false);
      // The independent root continues to admit work during this root's update.
      standard.runtime.bind().release();
      const context = await run.createFileContext(diff.files[0], diff);
      assert.equal(context.policy.id, 'probe-context');
      assert.equal(context.metadata?.probe, true);
      resource = context.metadata.resource as { isClosed: () => boolean };
      assert.equal(resource.isClosed(), false);
    } finally {
      run.release();
    }
    await replacement;
    const next = await waiting;
    try {
      assert.equal(resource!.isClosed(), true);
      assert.equal(admitted, true);
      const reloaded = await next.createFileContext(diff.files[0], diff);
      assert.notEqual(reloaded.metadata?.resource, resource!);
      assert.equal((reloaded.metadata?.resource as { isClosed: () => boolean }).isClosed(), false);
    } finally { next.release(); }
    const probeEntry = alternate.entries.find((entry) => entry.id === 'probeContext');
    assert(probeEntry);
    await assert.rejects(
      updateHarnessPlugins(alternate.ctx, [{ id: probeEntry.id, options: { disabled: true } }]),
      /context\/probe-context/,
    );
    assert.equal(alternate.registry.get('context', 'probe-context'), undefined);
    assert.throws(() => alternate.runtime.resolve(), /context\/probe-context/);
    assert.equal(standard.registry.list().length, 4);
    assert.throws(() => alternate.runtime.bind(), /context\/probe-context/);
    await updateHarnessPlugins(alternate.ctx, [{ id: probeEntry.id, options: { disabled: false } }]);
    assert.equal(alternate.registry.list().filter((item) => item.id === 'probe-context').length, 1);
    const restored = await standard.baseline.run(diff, 'single-model');
    assert(restored.success);
    assert.equal(first.harness?.identityHash, restored.harness?.identityHash);
    await updateHarnessPlugins(alternate.ctx, [{ id: 'methodMemory', options: { disabled: true } }]);
    assert.throws(() => requireMethodMemory(alternate.ctx), /methodMemory.*方法论/);
    assert(requireMethodMemory(standard.ctx));
    assert.equal(requests, 6);
    console.log(
      'HARNESS_SMOKE:' +
        JSON.stringify({
          success: true,
          requests,
          defaultStrategy: first.harness,
          alternateStrategy: second.harness,
          independentDisable: true,
          reload: true,
          isolatedContexts: true,
          uniqueServices: true,
          drainBeforeResourceDisposal: true,
          methodologyPreflight: true,
        })
    );
  } finally {
    try {
      for (const ctx of contexts.reverse()) {
        try {
          await stopOfficialLoader(ctx);
        } finally {
          await ctx.stop();
        }
      }
      assert(
        registries.every((registry) => registry.list().length === 0),
        'Registry leaked after stop'
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
    } finally {
      await new Promise<void>((done, reject) =>
        server.close((error) => (error ? reject(error) : done()))
      );
      rmSync(directory, { recursive: true, force: true });
    }
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
