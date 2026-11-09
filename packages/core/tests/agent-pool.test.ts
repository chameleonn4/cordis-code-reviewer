import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { AgentPool } from '../src/plugins/services/agent-pool.js';
import { AgentRegistry } from '../src/plugins/services/agent-registry.js';
import { FixtureAgent } from './helpers/fixture-agent.js';
import type { AgentContext } from '../src/types/agent.js';

function makeContext(index: number): AgentContext {
  return {
    filePath: `file-${index}.ts`,
    relativePath: `file-${index}.ts`,
    content: 'export const value = 1;',
    extension: '.ts',
    lines: 1,
    size: 23,
    metadata: { delayMs: 15 },
  };
}

describe('AgentPool 并发控制', () => {
  let ctx: Context | undefined;

  afterEach(async () => {
    await ctx?.stop();
    ctx = undefined;
  });

  it('限制 Agent 的并发执行并正确累计统计', async () => {
    ctx = new Context();
    ctx.plugin(AgentRegistry);
    ctx.plugin(FixtureAgent);
    await ctx.start();

    const agent = ctx.fixtureAgent!;
    const pool = new AgentPool(agent, 2);
    const results = await Promise.all(Array.from({ length: 5 }, (_, index) => pool.review(makeContext(index))));

    expect(results.every((result) => result.success)).toBe(true);
    expect(agent.peakConcurrency).toBeLessThanOrEqual(2);
    expect(agent.peakConcurrency).toBeGreaterThan(1);
    expect(pool.getStats()).toMatchObject({
      totalRequests: 5,
      activeRequests: 0,
      completedRequests: 5,
      failedRequests: 0,
      concurrency: { max: 2, active: 0, available: 2, waiting: 0 },
    });

    pool.resetStats();
    expect(pool.getStats()).toMatchObject({ totalRequests: 0, completedRequests: 0, failedRequests: 0 });
  });

  it('Agent 失败时仍释放并发许可', async () => {
    ctx = new Context();
    ctx.plugin(AgentRegistry);
    ctx.plugin(FixtureAgent);
    await ctx.start();

    const pool = new AgentPool(ctx.fixtureAgent!, 1);
    const result = await pool.review({ ...makeContext(1), metadata: { fail: true } });

    expect(result.success).toBe(false);
    expect(pool.getStats()).toMatchObject({
      totalRequests: 1,
      activeRequests: 0,
      completedRequests: 0,
      failedRequests: 1,
      concurrency: { active: 0, available: 1, waiting: 0 },
    });
  });
});
