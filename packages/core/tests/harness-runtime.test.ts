import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { GitService } from '../src/plugins/services/git.js';
import { HarnessRegistryService } from '../src/plugins/harness/harness-registry.js';
import { HarnessLifecycleService } from '../src/plugins/harness/harness-lifecycle.js';
import { HarnessRuntimeService } from '../src/plugins/harness/harness-runtime.js';
import * as ContextPolicies from '../src/plugins/harness/context-policies.js';
import { assertResumeIdentity } from '../src/plugins/services/benchmark-checkpoint.js';
import type { HarnessContextStrategy, HarnessSpec } from '../src/types/harness.js';

const spec = (config: Record<string, unknown> = {}): HarnessSpec => ({
  schemaVersion: 1,
  id: 'test',
  context: { id: 'file', version: '1.0.0', config },
});

describe('HarnessRuntimeService', () => {
  const contexts: Context[] = [];
  async function setup(config: HarnessSpec = spec()) {
    const ctx = new Context();
    contexts.push(ctx);
    ctx.plugin(GitService);
    ctx.plugin(HarnessRegistryService);
    ctx.plugin(HarnessLifecycleService);
    ctx.plugin(ContextPolicies);
    ctx.plugin(HarnessRuntimeService, { spec: config });
    await ctx.start();
    return ctx;
  }
  afterEach(async () => {
    await Promise.all(contexts.splice(0).map((ctx) => ctx.stop()));
  });

  it('hashes effective defaults and sorted keys, excluding display spec IDs', async () => {
    const a = await setup();
    const explicit = spec({ previousVersion: false });
    explicit.id = 'another-display-name';
    const b = await setup(explicit);
    expect(a.harnessRuntime.resolve().identityHash).toBe(b.harnessRuntime.resolve().identityHash);
    expect(a.harnessRuntime.resolve().context.config).toEqual({
      previousVersion: false,
    });
    const c = await setup(spec({ previousVersion: true }));
    expect(a.harnessRuntime.resolve().identityHash).not.toBe(
      c.harnessRuntime.resolve().identityHash
    );
    expect(() =>
      assertResumeIdentity(
        { code: 'strict', harness: a.harnessRuntime.resolve() },
        { code: 'strict', harness: c.harnessRuntime.resolve() }
      )
    ).toThrow('不一致');
  });

  it('copies and deeply freezes configuration for each task', async () => {
    const configuration = spec();
    const ctx = await setup(configuration);
    const nested = { settings: { tags: ['original'] } };
    const custom: HarnessContextStrategy = {
      descriptor: { kind: 'context', id: 'nested', version: '1', defaultConfig: nested },
      validateConfig: () => {},
      createFileContext: () => Promise.reject(new Error('not called')),
    };
    ctx.harnessRegistry.register(custom);
    configuration.context = { id: 'nested', version: '1', config: {} };
    const snapshot = ctx.harnessRuntime.resolve();
    nested.settings.tags.push('changed');
    expect(snapshot.context.config.settings).toEqual({ tags: ['original'] });
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.context.config.settings)).toBe(true);
    expect(ctx.harnessRuntime.resolve().identityHash).not.toBe(snapshot.identityHash);
  });

  it('reports missing capability, version, dependencies, invalid configuration and schema before work', async () => {
    const configuration = spec();
    const ctx = await setup(configuration);
    configuration.context.config = { unknown: true };
    expect(() => ctx.harnessRuntime.bind()).toThrow(/context\/file.*unknown/);
    configuration.context.config = { previousVersion: 'false' };
    expect(() => ctx.harnessRuntime.bind()).toThrow('previousVersion');
    configuration.context.config = { unknown: true };
    expect(() => ctx.harnessRuntime.bind()).toThrow('unknown');
    configuration.context.config = {};
    configuration.context.version = '2';
    expect(() => ctx.harnessRuntime.bind()).toThrow('版本不符');
    configuration.context.id = 'missing';
    expect(() => ctx.harnessRuntime.bind()).toThrow('context/missing');
    ctx.harnessRegistry.register({
      descriptor: {
        kind: 'context',
        id: 'dependency',
        version: '1',
        defaultConfig: {},
        requiredServices: ['absentService'],
      },
      validateConfig: () => {},
      createFileContext: () => Promise.reject(new Error('not called')),
    });
    configuration.context = { id: 'dependency', version: '1', config: {} };
    expect(() => ctx.harnessRuntime.bind()).toThrow('absentService');
    configuration.schemaVersion = 2 as 1;
    expect(() => ctx.harnessRuntime.bind()).toThrow('schemaVersion');
  });
});
