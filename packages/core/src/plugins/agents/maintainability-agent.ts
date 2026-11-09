import { Context, Service } from 'cordis';
import type { AgentConfig } from '../../types/agent.js';
import { FindingCategory } from '../../types/index.js';
import { LLMCategoryAgent } from './llm-category-agent.js';

declare module 'cordis' { interface Context { maintainabilityAgent?: MaintainabilityAgent; } }

/** 负责可读性、复杂度、重复标记和长期维护成本。 */
export class MaintainabilityAgent extends LLMCategoryAgent {
  static [Service.provide] = 'maintainabilityAgent';
  protected readonly category = FindingCategory.MAINTAINABILITY_READABILITY;
  protected readonly focus = 'Find maintainability and readability problems such as confusing control flow, unnecessary complexity, harmful duplication, brittle APIs, unclear abstractions, or changes that make future modification error-prone. Do not report subjective style preferences.';

  constructor(ctx: Context, config?: Partial<AgentConfig>) {
    super(ctx, {
      id: 'maintainabilityAgent',
      name: '可维护性Agent',
      description: '检查可读性、复杂度、命名和维护成本问题',
      priority: 10,
      ...config,
    });
  }

}

export default MaintainabilityAgent;
