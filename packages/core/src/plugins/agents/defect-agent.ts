import { Context, Service } from 'cordis';
import type { AgentConfig } from '../../types/agent.js';
import { FindingCategory } from '../../types/index.js';
import { LLMCategoryAgent } from './llm-category-agent.js';

declare module 'cordis' { interface Context { defectAgent?: DefectAgent; } }

/** 负责变更引入的逻辑错误、异常处理和明显行为回归。 */
export class DefectAgent extends LLMCategoryAgent {
  static [Service.provide] = 'defectAgent';
  protected readonly category = FindingCategory.CODE_DEFECT;
  protected readonly focus = 'Find behavioral bugs, incorrect logic, boundary-condition failures, invalid state transitions, data corruption, and missing or incorrect error handling.';

  constructor(ctx: Context, config?: Partial<AgentConfig>) {
    super(ctx, {
      id: 'defectAgent',
      name: '代码缺陷Agent',
      description: '检查逻辑错误、边界条件和异常处理缺陷',
      priority: 30,
      ...config,
    });
  }

}

export default DefectAgent;
