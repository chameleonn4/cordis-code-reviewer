import { Context, Service } from 'cordis';
import {
  AgentConfig,
  AgentContext,
  AgentResult,
  AgentStatus,
  AgentMetadata,
  AgentAnalysisOutput,
  LLMCallMetrics,
} from '../../types/agent.js';
import { ReviewFinding } from '../../types/index.js';
// 仅引入类型增强，让 this.ctx.agentRegistry 可见
import type {} from '../services/agent-registry.js';

// 对外统一从这里取类型，避免调用方直接依赖 types/agent.js
export type { AgentConfig, AgentContext, AgentResult, AgentMetadata, AgentStatus, AgentAnalysisOutput, LLMCallMetrics } from '../../types/agent.js';

// 扩展Cordis事件系统，添加Agent相关事件
declare module 'cordis' {
  interface Events {
    'agent:registered'(agent: BaseAgent): void;
    'agent:unregistered'(agent: BaseAgent): void;
  }
}

/**
 * Agent抽象基类
 *
 * 所有具体的审查Agent都应继承此类并实现analyze方法
 *
 * 作为Cordis Service，所有Agent都是插件，通过ctx.plugin()加载
 */
export abstract class BaseAgent<C extends AgentConfig = AgentConfig> extends Service<C> {
  /** 当前并发中的任务数 */
  protected activeTasks = 0;
  /** 统计信息 */
  protected stats: {
    processedFiles: number;
    foundIssues: number;
    totalDuration: number;
  };

  constructor(ctx: Context, config: C) {
    const mergedConfig = {
      enabled: true,
      priority: 0,
      ...config,
    } as C;

    // 现代 Service 写法：config 由框架写入 this.config
    // 服务名来自子类的 static [Service.provide]
    super(ctx, mergedConfig);

    if (!this.name) {
      throw new Error(`${this.constructor.name} 必须定义 static [Service.provide]`);
    }
    if (this.name !== this.config.id) {
      throw new Error(
        `${this.constructor.name} 的 Service.provide "${this.name}" 与 config.id "${this.config.id}" 不一致`
      );
    }

    this.stats = {
      processedFiles: 0,
      foundIssues: 0,
      totalDuration: 0,
    };

    // 注册到 AgentRegistry：
    // - registry 尚未加载时，inject 会等待依赖
    // - 注销时通过 effect 自动从 registry 移除
    this.ctx.inject(['agentRegistry'], (ctx) => {
      ctx.effect(() => {
        ctx.agentRegistry.register(this);
        return () => ctx.agentRegistry.unregister(this.id);
      });
    });

    this.ctx.logger(`agent:${config.id}`).info(`Agent插件已加载: ${config.name}`);
  }

  /**
   * 当前状态由并发任务数派生，避免并发时状态互相覆盖
   */
  get status(): AgentStatus {
    return this.activeTasks > 0 ? AgentStatus.RUNNING : AgentStatus.IDLE;
  }

  /**
   * Cordis生命周期: 插件启动
   */
  start() {
    this.ctx.logger(`agent:${this.config.id}`).info(`Agent已启动: ${this.config.name}`);
  }

  /**
   * Cordis生命周期: 插件停止
   */
  stop() {
    try {
      this.ctx.logger?.(`agent:${this.config.id}`)?.info?.(`Agent已停止: ${this.config.name}`);
    } catch {
      // Context 正在 dispose，logger 不可用
    }
  }

  /**
   * 获取Agent ID
   */
  get id(): string {
    return this.config.id;
  }

  /**
   * 展示名称
   *
   * 注意：Service.name 是服务名（如 qualityAgent），这里才是配置里的中文名
   */
  get displayName(): string {
    return this.config.name;
  }

  /**
   * 检查Agent是否启用
   */
  isEnabled(): boolean {
    return this.config.enabled ?? true;
  }

  /**
   * 获取Agent元信息
   */
  getMetadata(): AgentMetadata {
    return {
      id: this.config.id,
      name: this.config.name,
      description: this.config.description,
      status: this.status,
      processedFiles: this.stats.processedFiles,
      foundIssues: this.stats.foundIssues,
      totalDuration: this.stats.totalDuration,
    };
  }

  /**
   * 执行审查
   */
  async review(context: AgentContext): Promise<AgentResult> {
    if (!this.isEnabled()) {
      return {
        agentId: this.id,
        findings: [],
        duration: 0,
        success: true,
      };
    }

    const logger = this.ctx.logger(`agent:${this.id}`);
    const startTime = Date.now();

    this.activeTasks++;
    try {
      logger.debug(`开始审查: ${context.relativePath}`);

      // 调用子类实现的具体分析逻辑
      const analysis = await this.analyzeWithMetrics(context);
      const findings = analysis.findings;

      const duration = Date.now() - startTime;

      // 更新统计
      this.stats.processedFiles++;
      this.stats.foundIssues += findings.length;
      this.stats.totalDuration += duration;

      logger.debug(
        `审查完成: ${context.relativePath}, 发现${findings.length}个问题, 耗时${duration}ms`
      );

      return {
        agentId: this.id,
        findings,
        candidates: analysis.candidates,
        duration,
        success: true,
        llmMetrics: analysis.llmMetrics,
      };
    } catch (error) {
      const duration = Date.now() - startTime;

      const errorMessage =
        error instanceof Error ? error.message : String(error);
      logger.error(`审查失败: ${context.relativePath}`, { error: errorMessage });

      return {
        agentId: this.id,
        findings: [],
        duration,
        success: false,
        error: errorMessage,
        llmMetrics: error instanceof AgentAnalysisError ? error.llmMetrics : undefined,
      };
    } finally {
      // 并发任务全部结束后，status getter 会自动回到 IDLE
      this.activeTasks--;
    }
  }

  /**
   * 具体的分析逻辑 - 由子类实现
   *
   * @param context 审查上下文
   * @returns 发现的问题列表
   */
  protected abstract analyze(context: AgentContext): Promise<ReviewFinding[]>;

  protected async analyzeWithMetrics(context: AgentContext): Promise<AgentAnalysisOutput> {
    return { findings: await this.analyze(context) };
  }

  /**
   * 重置统计信息
   */
  reset(): void {
    // 不重置 activeTasks：进行中的任务仍应反映在 status 中
    this.stats = {
      processedFiles: 0,
      foundIssues: 0,
      totalDuration: 0,
    };
  }
}

export class AgentAnalysisError extends Error {
  constructor(
    message: string,
    readonly llmMetrics?: LLMCallMetrics[]
  ) {
    super(message);
    this.name = 'AgentAnalysisError';
  }
}
