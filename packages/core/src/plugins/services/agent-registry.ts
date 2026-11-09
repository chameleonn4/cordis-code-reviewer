import { Context, Service } from 'cordis';
import type { BaseAgent } from '../agents/base-agent.js';

declare module 'cordis' {
  interface Context {
    agentRegistry: AgentRegistry;
  }
}

/**
 * Agent 注册表
 *
 * 设计目标：
 * - 作为 Agent 注册的唯一事实来源，AgentManager 不再扫描 Context
 * - Agent 通过 `ctx.inject(['agentRegistry'])` 自行注册
 * - 注册 / 注销通过 `ctx.effect()` 与插件生命周期绑定，支持后加载与卸载
 */
export class AgentRegistry extends Service {
  private agents = new Map<string, BaseAgent>();

  constructor(ctx: Context) {
    super(ctx, 'agentRegistry', true);
  }

  register(agent: BaseAgent): void {
    // 同 id 重复注册时覆盖，避免 reload 时残留旧实例
    this.agents.set(agent.id, agent);
    this.ctx.emit('agent:registered', agent);
  }

  unregister(agentId: string): boolean {
    const agent = this.agents.get(agentId);
    if (!agent) return false;

    this.agents.delete(agentId);
    this.ctx.emit('agent:unregistered', agent);
    return true;
  }

  get(agentId: string): BaseAgent | undefined {
    return this.agents.get(agentId);
  }

  list(): BaseAgent[] {
    return Array.from(this.agents.values());
  }

  has(agentId: string): boolean {
    return this.agents.has(agentId);
  }

  get size(): number {
    return this.agents.size;
  }
}

export default AgentRegistry;
