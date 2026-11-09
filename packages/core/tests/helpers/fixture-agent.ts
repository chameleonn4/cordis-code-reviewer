import { Context, Service } from 'cordis';
import { BaseAgent } from '../../src/plugins/agents/base-agent.js';
import type { AgentContext } from '../../src/types/agent.js';
import type { ReviewFinding } from '../../src/types/index.js';

/** Small deterministic Agent used by lifecycle and scheduling tests. */
export class FixtureAgent extends BaseAgent {
  static [Service.provide] = 'fixtureAgent';

  private activeAnalyses = 0;
  private peakAnalyses = 0;

  constructor(ctx: Context) {
    super(ctx, {
      id: 'fixtureAgent',
      name: '测试 Agent',
      description: '仅供生命周期与并发测试使用',
    });
  }

  get peakConcurrency(): number {
    return this.peakAnalyses;
  }

  protected async analyze(context: AgentContext): Promise<ReviewFinding[]> {
    this.activeAnalyses++;
    this.peakAnalyses = Math.max(this.peakAnalyses, this.activeAnalyses);
    try {
      const delayMs = typeof context.metadata?.delayMs === 'number' ? context.metadata.delayMs : 0;
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (context.metadata?.fail === true) throw new Error('fixture failure');
      return [];
    } finally {
      this.activeAnalyses--;
    }
  }
}

declare module 'cordis' {
  interface Context {
    fixtureAgent?: FixtureAgent;
  }
}
