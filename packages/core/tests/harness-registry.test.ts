import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { HarnessRegistryService } from '../src/plugins/harness/harness-registry.js';
import type { HarnessContextStrategy } from '../src/types/harness.js';

const provider = (id = 'sample'): HarnessContextStrategy => ({
  descriptor: { kind: 'context', id, version: '1.0.0', defaultConfig: {} },
  validateConfig: () => {},
  createFileContext: () => Promise.reject(new Error('not called by registry')),
});

describe('HarnessRegistryService', () => {
  const contexts: Context[] = [];
  async function setup() {
    const ctx = new Context();
    contexts.push(ctx);
    ctx.plugin(HarnessRegistryService);
    await ctx.start();
    return ctx;
  }
  afterEach(async () => {
    await Promise.all(contexts.splice(0).map((ctx) => ctx.stop()));
  });

  it('rejects duplicate IDs, unregisters immediately when idle and ignores stale disposal', async () => {
    const ctx = await setup();
    const first = provider();
    const dispose = ctx.harnessRegistry.register(first);
    expect(ctx.harnessRegistry.get('context', 'sample')).toBe(first);
    expect(() => ctx.harnessRegistry.register(provider())).toThrow('context/sample');
    await dispose();
    expect(ctx.harnessRegistry.list()).toEqual([]);
    const second = provider();
    const removeSecond = ctx.harnessRegistry.register(second);
    await dispose();
    expect(ctx.harnessRegistry.get('context', 'sample')).toBe(second);
    await removeSecond();
  });

  it('isolates independent Context roots including identical IDs', async () => {
    const [left, right] = await Promise.all([setup(), setup()]);
    const a = provider(),
      b = provider();
    const remove = left.harnessRegistry.register(a);
    right.harnessRegistry.register(b);
    expect(left.harnessRegistry.get('context', 'sample')).toBe(a);
    expect(right.harnessRegistry.get('context', 'sample')).toBe(b);
    await remove();
    expect(right.harnessRegistry.list()).toHaveLength(1);
  });

  it('binds registration to plugin effects and supports unload and reload', async () => {
    const ctx = await setup();
    const item = provider();
    const plugin = (scope: Context) => {
      scope.effect(() => scope.harnessRegistry.register(item));
    };
    const first = ctx.plugin(plugin);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ctx.harnessRegistry.list()).toHaveLength(1);
    await Promise.resolve(first.dispose());
    expect(ctx.harnessRegistry.list()).toEqual([]);
    const next = ctx.plugin(plugin);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ctx.harnessRegistry.list()).toHaveLength(1);
    await Promise.resolve(next.dispose());
    expect(ctx.harnessRegistry.list()).toEqual([]);
  });

  it('drains running tasks before final removal and refuses new tasks during unload', async () => {
    const ctx = await setup();
    const dispose = ctx.harnessRegistry.register(provider());
    const lease = ctx.harnessRegistry.acquire('context', 'sample');
    let finished = false;
    const pending = Promise.resolve(dispose()).then(() => {
      finished = true;
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    expect(ctx.harnessRegistry.get('context', 'sample')).toBeUndefined();
    expect(() => ctx.harnessRegistry.acquire('context', 'sample')).toThrow('context/sample');
    expect(() => ctx.harnessRegistry.register(provider())).toThrow('重复注册');
    lease.release();
    lease.release();
    await pending;
    expect(finished).toBe(true);
    ctx.harnessRegistry.register(provider());
    await dispose();
    expect(ctx.harnessRegistry.list()).toHaveLength(1);
  });

  it('clears remaining registrations on Context stop', async () => {
    const ctx = await setup();
    const registry = ctx.harnessRegistry;
    registry.register(provider());
    await ctx.stop();
    expect(registry.list()).toEqual([]);
    expect(() => registry.register(provider())).toThrow('已停止');
  });
});
