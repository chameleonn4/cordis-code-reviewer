import { describe, it, expect, afterEach } from 'vitest';
import { Context } from 'cordis';
import { AgentRegistry } from '../src/plugins/services/agent-registry.js';
import { FixtureAgent } from './helpers/fixture-agent.js';

/** 等待 inject / 事件回调执行完 */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe('Cordis 插件生命周期 - AgentRegistry 注册 / 注销 / 重加载', () => {
  let ctx: Context | undefined;

  afterEach(async () => {
    await ctx?.stop();
    ctx = undefined;
  });

  it('后加载 Agent 时，AgentRegistry 应自动接收注册并派发事件', async () => {
    ctx = new Context();
    const registered: string[] = [];
    ctx.on('agent:registered', (agent) => registered.push(agent.id));
    ctx.plugin(AgentRegistry);
    await ctx.start();

    expect(ctx.agentRegistry.size).toBe(0);

    ctx.plugin(FixtureAgent);
    await flush();

    expect(ctx.agentRegistry.size).toBe(1);
    expect(ctx.agentRegistry.get('fixtureAgent')).toBeDefined();
    expect(registered).toEqual(['fixtureAgent']);
  });

  it('卸载 Agent 后，AgentRegistry 应自动移除并派发注销事件', async () => {
    ctx = new Context();
    const unregistered: string[] = [];
    ctx.on('agent:unregistered', (agent) => unregistered.push(agent.id));
    ctx.plugin(AgentRegistry);
    const agentScope = ctx.plugin(FixtureAgent);
    await ctx.start();

    expect(ctx.agentRegistry.has('fixtureAgent')).toBe(true);

    agentScope.dispose();
    await flush();

    expect(ctx.agentRegistry.has('fixtureAgent')).toBe(false);
    expect(ctx.agentRegistry.size).toBe(0);
    expect(unregistered).toEqual(['fixtureAgent']);
  });

  it('重新加载 Agent 后，只保留一个注册项', async () => {
    ctx = new Context();
    ctx.plugin(AgentRegistry);
    const first = ctx.plugin(FixtureAgent);
    await ctx.start();

    expect(ctx.agentRegistry.size).toBe(1);

    first.dispose();
    await flush();
    expect(ctx.agentRegistry.size).toBe(0);

    const second = ctx.plugin(FixtureAgent);
    await flush();
    expect(ctx.agentRegistry.size).toBe(1);
    expect(ctx.agentRegistry.list()).toHaveLength(1);

    second.dispose();
    await flush();
    expect(ctx.agentRegistry.size).toBe(0);
  });
});
