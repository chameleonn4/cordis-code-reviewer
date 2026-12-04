import { describe, it, expect, afterEach } from 'vitest';
import { Context } from 'cordis';
import { AgentRegistry } from '../src/plugins/services/agent-registry.js';
import { AgentManager } from '../src/plugins/services/agent-manager.js';
import { FixtureAgent } from './helpers/fixture-agent.js';
import { GitService } from '../src/plugins/services/git.js';
import { installHarness } from './helpers/harness.js';
import { ReviewAggregator } from '../src/plugins/services/review-aggregator.js';
import { installWorkflow } from './helpers/workflow.js';

function installReviewServices(ctx: Context): void {
  ctx.plugin(GitService, { repoPath: process.cwd() });
  installHarness(ctx);
  ctx.plugin(ReviewAggregator);
  installWorkflow(ctx);
}

/** 等待 inject / 事件回调执行完 */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe('Cordis 插件生命周期 - Agent 注册 / 注销 / 后加载', () => {
  let ctx: Context | undefined;

  afterEach(async () => {
    await ctx?.stop();
    ctx = undefined;
  });

  it('后加载 AgentManager 时，应发现已经启动的 Agent', async () => {
    ctx = new Context();
    ctx.plugin(AgentRegistry);
    installReviewServices(ctx);
    ctx.plugin(FixtureAgent);
    await ctx.start();

    expect(ctx.agentRegistry.size).toBe(1);

    // 关键回归场景：Manager 在 ready 之后才加载
    ctx.plugin(AgentManager, {
      defaultConcurrency: 3,
      agentConcurrency: { fixtureAgent: 2 },
    });
    await flush();

    expect(ctx.agentManager.getAllAgents()).toHaveLength(1);
    expect(ctx.agentManager.getAgent('fixtureAgent')).toBeDefined();
    // 并发数只来自 AgentManager 配置
    expect(ctx.agentManager.getStatus().pools).toMatchObject({
      fixtureAgent: { concurrency: { max: 2 } },
    });
  });

  it('后加载 Agent 时，已启动的 AgentManager 应能发现', async () => {
    ctx = new Context();
    ctx.plugin(AgentRegistry);
    installReviewServices(ctx);
    ctx.plugin(AgentManager, { defaultConcurrency: 3 });
    await ctx.start();

    expect(ctx.agentManager.getAllAgents()).toHaveLength(0);

    ctx.plugin(FixtureAgent);
    await flush();

    expect(ctx.agentManager.getAllAgents()).toHaveLength(1);
    expect(ctx.agentManager.getStatus().summary.totalAgents).toBe(1);
    expect(ctx.agentManager.getStatus().pools.fixtureAgent).toBeDefined();
  });

  it('卸载 Agent 后，Registry 与 Manager 都应移除', async () => {
    ctx = new Context();
    ctx.plugin(AgentRegistry);
    installReviewServices(ctx);
    const agentScope = ctx.plugin(FixtureAgent);
    ctx.plugin(AgentManager, { defaultConcurrency: 3 });
    await ctx.start();

    expect(ctx.agentRegistry.has('fixtureAgent')).toBe(true);
    expect(ctx.agentManager.getStatus().pools.fixtureAgent).toBeDefined();

    agentScope.dispose();
    await flush();

    expect(ctx.agentRegistry.has('fixtureAgent')).toBe(false);
    expect(ctx.agentManager.getAgent('fixtureAgent')).toBeUndefined();
    expect(ctx.agentManager.getStatus().pools.fixtureAgent).toBeUndefined();
  });

  it('重新加载 Agent 后，只保留一个注册项', async () => {
    ctx = new Context();
    ctx.plugin(AgentRegistry);
    installReviewServices(ctx);
    ctx.plugin(AgentManager, { defaultConcurrency: 3 });
    const first = ctx.plugin(FixtureAgent);
    await ctx.start();

    expect(ctx.agentRegistry.size).toBe(1);

    first.dispose();
    await flush();
    expect(ctx.agentRegistry.size).toBe(0);

    const second = ctx.plugin(FixtureAgent);
    await flush();
    expect(ctx.agentRegistry.size).toBe(1);
    expect(ctx.agentManager.getAllAgents()).toHaveLength(1);

    second.dispose();
    await flush();
    expect(ctx.agentRegistry.size).toBe(0);
  });
});
