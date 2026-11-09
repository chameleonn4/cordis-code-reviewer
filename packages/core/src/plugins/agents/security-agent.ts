import { Context, Service } from 'cordis';
import type { AgentConfig } from '../../types/agent.js';
import { FindingCategory } from '../../types/index.js';
import { LLMCategoryAgent } from './llm-category-agent.js';

declare module 'cordis' {
  interface Context { securityAgent?: SecurityAgent; }
}

/** 专门发现本次变更引入的安全漏洞。 */
export class SecurityAgent extends LLMCategoryAgent {
  static [Service.provide] = 'securityAgent';
  protected readonly category = FindingCategory.SECURITY_VULNERABILITY;
  protected readonly focus = 'Find exploitable security vulnerabilities: injection, authentication or authorization bypass, insecure data exposure, path traversal, SSRF, XSS, unsafe deserialization, cryptographic misuse, secret leakage, and input-validation failures. Distinguish reachable vulnerabilities from merely suspicious APIs.';

  constructor(ctx: Context, config?: Partial<AgentConfig>) {
    super(ctx, {
      id: 'securityAgent',
      name: '安全漏洞Agent',
      description: '专门检查变更引入的安全漏洞',
      priority: 30,
      ...config,
    });
  }
}

export default SecurityAgent;
