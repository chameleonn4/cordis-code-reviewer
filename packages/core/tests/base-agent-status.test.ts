import { describe, it, expect, afterEach } from 'vitest';
import { Context, Service } from 'cordis';
import { BaseAgent } from '../src/plugins/agents/base-agent.js';
import { AgentRegistry } from '../src/plugins/services/agent-registry.js';
import { AgentStatus } from '../src/types/agent.js';
import type { AgentContext } from '../src/types/agent.js';
import type { ReviewFinding } from '../src/types/index.js';

/**
 * 第一个任务 15ms，后续任务 80ms。
 * 用于验证“一个任务完成时，另一个仍在运行”时状态不应回到 IDLE。
 */
class SlowAgent extends BaseAgent {
  static [Service.provide] = 'slowAgent';

  private call = 0;

  constructor(ctx: Context) {
    super(ctx, {
      id: 'slowAgent',
      name: '慢Agent',
      description: '并发状态测试专用',
    });
  }

  protected async analyze(_context: AgentContext): Promise<ReviewFinding[]> {
    const delay = this.call++ === 0 ? 15 : 80;
    await new Promise((resolve) => setTimeout(resolve, delay));
    return [];
  }
}

declare module 'cordis' {
  interface Context {
    slowAgent: SlowAgent;
  }
}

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

describe('BaseAgent 并发状态', () => {
  let ctx: Context | undefined;

  afterEach(async () => {
    await ctx?.stop();
    ctx = undefined;
  });

  it('部分任务完成时仍保持 RUNNING，全部完成后回到 IDLE', async () => {
    ctx = new Context();
    ctx.plugin(AgentRegistry);
    ctx.plugin(SlowAgent);
    await ctx.start();

    const agent = ctx.slowAgent;

    const first = agent.review(makeContext(1));
    const second = agent.review(makeContext(2));

    // 此时第一个任务（15ms）已完成，第二个（80ms）仍在运行
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(agent.status).toBe(AgentStatus.RUNNING);

    await Promise.all([first, second]);
    expect(agent.status).toBe(AgentStatus.IDLE);
  });
});
