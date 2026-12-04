import { createSourceDocument } from '../src/context/document.js';
import { afterEach, describe, expect, it } from 'vitest';
import { Context, Service } from 'cordis';
import { GitService, type GitDiffInfo } from '../src/plugins/services/git.js';
import { AgentManager } from '../src/plugins/services/agent-manager.js';
import { AgentRegistry } from '../src/plugins/services/agent-registry.js';
import { ReviewBaselineService } from '../src/plugins/services/review-baseline.js';
import { ReviewAggregator } from '../src/plugins/services/review-aggregator.js';
import { installWorkflow } from './helpers/workflow.js';
import { MethodMemoryService } from '../src/plugins/services/method-memory.js';
import { installHarness } from './helpers/harness.js';
import { FixtureAgent } from './helpers/fixture-agent.js';
import type { AgentContext } from '../src/types/agent.js';
import type { HarnessContextStrategy } from '../src/types/harness.js';

const diff: GitDiffInfo = {
  repositoryPath: '/test',
  baseCommit: 'base',
  headCommit: 'head',
  totalAdditions: 2,
  totalDeletions: 0,
  files: ['a.ts', 'b.ts'].map((path) => ({
    path,
    type: 'added',
    additions: 1,
    deletions: 0,
    newContent: 'const value = 1;',
    diff: '+const value = 1;',
    changedLines: [1],
  })),
};

class MockLLM extends Service {
  prompts: string[] = [];
  constructor(ctx: Context) {
    super(ctx, 'llm', true);
  }
  askDetailed(prompt: string) {
    this.prompts.push(prompt);
    return Promise.resolve({ content: '{"findings":[]}', model: 'mock' });
  }
}

describe('Task-bound Harness review integration', () => {
  let ctx: Context;
  afterEach(async () => {
    await ctx?.stop();
  });
  async function setup() {
    ctx = new Context();
    ctx.plugin(GitService);
    installHarness(ctx);
    ctx.plugin(AgentRegistry);
    ctx.plugin(FixtureAgent);
    ctx.plugin(ReviewAggregator);
    installWorkflow(ctx);
    ctx.plugin(MethodMemoryService);
    ctx.plugin(MockLLM);
    ctx.plugin(AgentManager, { defaultConcurrency: 2 });
    ctx.plugin(ReviewBaselineService);
    await ctx.start();
  }

  it('uses the same selected strategy in both entry points, then switches back', async () => {
    await setup();
    const seen: unknown[] = [];
    ctx.harnessRegistry.register({
      descriptor: {
        kind: 'context',
        id: 'alternate',
        version: '1',
        defaultConfig: { marker: 'alternate' },
      },
      validateConfig: () => {},
      createFileContext: (change, _diff, config) => {
        seen.push(config);
        return Promise.resolve({
          ...createSourceDocument(change.path, String(config.marker)),
        });
      },
    });
    ctx.harnessRuntime.config.spec.context = { id: 'alternate', version: '1', config: {} };
    const managed = await ctx.agentManager.reviewPullRequest(diff);
    const baseline = await ctx.reviewBaseline.run(diff, 'single-model', {
      concurrency: 2,
    });
    expect(managed.success).toBe(true);
    expect(baseline.success).toBe(true);
    expect(managed.harness?.context.id).toBe('alternate');
    expect(managed.harness).toEqual(baseline.harness);
    expect(seen).toHaveLength(4);
    expect(seen[0]).toBe(seen[1]);
    expect(seen[2]).toBe(seen[3]);
    expect(
      (ctx.get('llm') as unknown as MockLLM).prompts.every((prompt) => prompt.includes('alternate'))
    ).toBe(true);
    ctx.harnessRuntime.config.spec.context = { id: 'file', version: '1.0.0', config: {} };
    const restored = await ctx.reviewBaseline.run(diff, 'single-model');
    expect(restored.harness?.context.id).toBe('file');
    expect(restored.harness?.identityHash).not.toBe(managed.harness?.identityHash);
    expect(seen).toHaveLength(4);
  });

  it('keeps a fixed snapshot while configuration changes and unload waits for the whole PR', async () => {
    await setup();
    let unblock!: () => void, started!: () => void;
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const seen: string[] = [];
    const provider: HarnessContextStrategy = {
      descriptor: {
        kind: 'context',
        id: 'slow',
        version: '1',
        defaultConfig: { marker: 'before' },
      },
      validateConfig: () => {},
      createFileContext: async (change, _diff, config): Promise<AgentContext> => {
        seen.push(String(config.marker));
        started();
        await gate;
        return {
          ...createSourceDocument(change.path, String(config.marker)),
        };
      },
    };
    const remove = ctx.harnessRegistry.register(provider);
    ctx.harnessRuntime.config.spec.context = { id: 'slow', version: '1', config: {} };
    const pending = ctx.agentManager.reviewPullRequest(diff, { concurrency: 1 });
    await entered;
    ctx.harnessRuntime.config.spec.context.config = { marker: 'after' };
    let removed = false;
    const disposal = Promise.resolve(remove()).then(() => {
      removed = true;
    });
    expect(removed).toBe(false);
    unblock();
    const result = await pending;
    await disposal;
    expect(result.success).toBe(true);
    expect(seen).toEqual(['before', 'before']);
    expect(result.harness?.context.config.marker).toBe('before');
    expect(removed).toBe(true);
    expect(ctx.harnessRegistry.get('context', 'slow')).toBeUndefined();
  });

  it('propagates strategy failures with plugin identity and releases the task on every exit', async () => {
    await setup();
    const remove = ctx.harnessRegistry.register({
      descriptor: { kind: 'context', id: 'broken', version: '1', defaultConfig: {} },
      validateConfig: () => {},
      createFileContext: () => Promise.reject(new Error('strategy failure')),
    });
    ctx.harnessRuntime.config.spec.context = { id: 'broken', version: '1', config: {} };
    const managed = await ctx.agentManager.reviewPullRequest(diff);
    const baseline = await ctx.reviewBaseline.run(diff, 'single-model');
    expect(managed.success).toBe(false);
    expect(baseline.success).toBe(false);
    expect(
      managed.errors.every(
        (error) =>
          error.error.includes('context/broken@1') && error.error.includes('strategy failure')
      )
    ).toBe(true);
    expect(baseline.errors).toHaveLength(2);
    await expect(ctx.agentManager.reviewPullRequest(diff, { concurrency: 0 })).rejects.toThrow(
      'concurrency'
    );
    await remove();
    expect(ctx.harnessRegistry.list()).toHaveLength(4);
    ctx.harnessRuntime.config.spec.context.id = 'missing';
    await expect(ctx.agentManager.reviewPullRequest(diff)).rejects.toThrow('context/missing');
    await expect(ctx.reviewBaseline.run(diff, 'single-model')).rejects.toThrow(
      'context/missing'
    );
  });
});
