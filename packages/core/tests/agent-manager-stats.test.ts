import { describe, it, expect, afterEach } from 'vitest';
import { Context } from 'cordis';
import { AgentRegistry } from '../src/plugins/services/agent-registry.js';
import { AgentManager } from '../src/plugins/services/agent-manager.js';
import { GitService } from '../src/plugins/services/git.js';
import { ContextProvider } from '../src/plugins/services/context-provider.js';
import { ReviewAggregator } from '../src/plugins/services/review-aggregator.js';
import { FixtureAgent } from './helpers/fixture-agent.js';
import type { AgentContext } from '../src/types/agent.js';

function makeContext(index: number): AgentContext {
  return {
    filePath: `file-${index}.js`,
    relativePath: `file-${index}.js`,
    content: 'const x = 1;\n',
    extension: '.js',
    lines: 1,
    size: 12,
  };
}

describe('AgentManager 任务统计口径', () => {
  let ctx: Context | undefined;

  afterEach(async () => {
    await ctx?.stop();
    ctx = undefined;
  });

  it('完成后 activeTasks 归零，completedTasks 为累计值', async () => {
    ctx = new Context();
    ctx.plugin(AgentRegistry);
    ctx.plugin(GitService, { repoPath: process.cwd() });
    ctx.plugin(ContextProvider);
    ctx.plugin(ReviewAggregator);
    ctx.plugin(FixtureAgent);
    ctx.plugin(AgentManager, { defaultConcurrency: 1 });
    await ctx.start();

    await ctx.agentManager.reviewFile(makeContext(1));
    await ctx.agentManager.reviewFile(makeContext(2));

    const { summary, runningTasks } = ctx.agentManager.getStatus();

    // 两个任务都已经完成，不应再计入活跃任务
    expect(summary.activeTasks).toBe(0);
    expect(summary.completedTasks).toBe(2);
    expect(summary.failedTasks).toBe(0);

    // 完成后 5 秒内仍保留任务详情
    expect(runningTasks).toHaveLength(2);
  });
});
