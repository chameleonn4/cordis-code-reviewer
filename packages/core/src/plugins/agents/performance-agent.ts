import { Context, Service } from 'cordis';
import type { AgentConfig } from '../../types/agent.js';
import { FindingCategory } from '../../types/index.js';
import { LLMCategoryAgent } from './llm-category-agent.js';

declare module 'cordis' { interface Context { performanceAgent?: PerformanceAgent; } }

/** 负责明显的重复计算、低效集合操作和资源使用问题。 */
export class PerformanceAgent extends LLMCategoryAgent {
  static [Service.provide] = 'performanceAgent';
  protected readonly category = FindingCategory.PERFORMANCE;
  protected readonly focus = 'Find concrete runtime performance problems such as avoidable repeated work, poor algorithmic complexity, unnecessary allocations, blocking I/O, resource leaks, or harmful concurrency. Explain the workload and impact; do not report speculative micro-optimizations.';

  constructor(ctx: Context, config?: Partial<AgentConfig>) {
    super(ctx, {
      id: 'performanceAgent',
      name: '性能Agent',
      description: '检查重复计算、低效循环和资源使用问题',
      priority: 15,
      ...config,
    });
  }

}

export default PerformanceAgent;
