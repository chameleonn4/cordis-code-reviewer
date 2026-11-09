import type { BaseAgent } from '../agents/base-agent.js';
import type { AgentContext, AgentResult } from '../../types/agent.js';
import { Semaphore } from '../../utils/semaphore.js';

/**
 * Agent池 - 用信号量控制单个Agent的并发数
 *
 * 设计思想：
 * - 单个Agent实例（轻量级，因为Agent主要做I/O操作）
 * - 用信号量控制并发数（避免触发API限流）
 * - 自动排队等待（超过并发限制的请求会等待）
 */
export class AgentPool {
  /** Agent实例（单例） */
  private agent: BaseAgent;

  /** 信号量：控制并发数 */
  private semaphore: Semaphore;

  /** 最大并发数 */
  private maxConcurrency: number;

  /** 统计信息 */
  private stats = {
    totalRequests: 0,
    activeRequests: 0,
    completedRequests: 0,
    failedRequests: 0,
  };

  constructor(agent: BaseAgent, maxConcurrency: number) {
    if (!Number.isInteger(maxConcurrency) || maxConcurrency <= 0) {
      throw new Error('AgentPool 的 maxConcurrency 必须是正整数');
    }

    this.agent = agent;
    this.maxConcurrency = maxConcurrency;
    this.semaphore = new Semaphore(maxConcurrency);
  }

  /**
   * 执行审查（带并发控制）
   */
  async review(context: AgentContext): Promise<AgentResult> {
    this.stats.totalRequests++;

    // 获取令牌（如果达到并发上限，会在这里等待）
    await this.semaphore.acquire();

    this.stats.activeRequests++;

    try {
      // 执行真正的审查（单个Agent实例可以处理并发请求）
      const result = await this.agent.review(context);

      if (result.success) {
        this.stats.completedRequests++;
      } else {
        this.stats.failedRequests++;
      }

      return result;
    } finally {
      // 无论成功失败，都释放令牌
      this.stats.activeRequests--;
      this.semaphore.release();
    }
  }

  /**
   * 获取并发状态
   */
  getConcurrency() {
    return {
      max: this.maxConcurrency,
      active: this.stats.activeRequests,
      available: this.semaphore.available,
      waiting: this.semaphore.waitingCount,
    };
  }

  /**
   * 获取统计信息
   */
  getStats() {
    return {
      ...this.stats,
      concurrency: this.getConcurrency(),
    };
  }

  /**
   * 重置统计信息
   */
  resetStats(): void {
    this.stats = {
      totalRequests: 0,
      activeRequests: 0,
      completedRequests: 0,
      failedRequests: 0,
    };
  }

  /**
   * 获取Agent实例（用于 Manager 判断是否需要替换池）
   */
  get agentInstance(): BaseAgent {
    return this.agent;
  }

  /**
   * 获取Agent ID
   */
  get agentId(): string {
    return this.agent.id;
  }

  /**
   * 获取Agent展示名称
   */
  get agentName(): string {
    return this.agent.displayName;
  }
}
