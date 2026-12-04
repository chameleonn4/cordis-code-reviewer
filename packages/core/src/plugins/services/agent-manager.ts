import { traceContext } from '../../context/document.js';
import { Context, Service } from 'cordis';
import type { BaseAgent } from '../agents/base-agent.js';
import type {
  AgentContext,
  AgentResult,
  AgentMetadata,
  PullRequestFileReview,
  PullRequestReviewResult,
} from '../../types/agent.js';
import type { GitDiffInfo } from './git.js';
import { AgentPool } from './agent-pool.js';
import { reviewWithProgress, type FileReviewOptions } from './review-progress.js';
import type {} from './agent-registry.js';
import type {} from './context-provider.js';
import type {} from './review-aggregator.js';
import type {} from './review-workflow.js';
import type {} from './method-memory.js';
import type {} from './memory-learning.js';
import type { ReviewEpisode, Playbook } from '../../memory/types.js';

declare module 'cordis' {
  interface Context {
    agentManager: AgentManager;
  }
}

/**
 * Agent管理器配置
 */
export interface AgentManagerConfig {
  /**
   * 默认并发数（必填）
   *
   * 这是并发策略的唯一来源：Agent 不再持有 maxConcurrency，
   * AgentPool 也不再提供隐式默认值。
   */
  defaultConcurrency: number;
  /** 按 Agent ID 覆盖默认并发数 */
  agentConcurrency?: Record<string, number>;
}

/**
 * 任务追踪信息
 */
interface TaskInfo {
  id: string;
  file: string;
  startTime: number;
  agents: Record<string, 'pending' | 'running' | 'completed' | 'error'>;
  status?: 'completed' | 'failed';
}

/**
 * Agent管理器服务
 *
 * 负责:
 * - 从 AgentRegistry 消费 Agent，不再自行扫描 Context
 * - 使用Agent池控制并发
 * - 调度Agent执行审查任务
 * - 追踪任务状态
 * - 聚合Agent结果
 */
export class AgentManager extends Service<AgentManagerConfig> {
  static [Service.provide] = 'agentManager';
  static inject = {
    agentRegistry: { required: true },
    contextProvider: { required: true },
    reviewAggregator: { required: true },
    reviewWorkflow: { required: true },
    methodMemory: { required: false },
    memoryLearning: { required: false },
  };

  /** Agent池列表，key 为 agent.id */
  private agentPools: Map<string, AgentPool> = new Map();

  /** 最近任务的追踪信息（完成后保留 5 秒，用于状态查询） */
  private runningTasks: Map<string, TaskInfo> = new Map();

  /** 累计完成 / 失败任务数（runningTasks 会被清理，不能用于累计） */
  private completedTaskCount = 0;
  private failedTaskCount = 0;

  constructor(ctx: Context, config: AgentManagerConfig) {
    // 并发策略只有这一处来源：缺少或非法时直接失败，不做隐式兜底
    if (!config || !Number.isInteger(config.defaultConcurrency) || config.defaultConcurrency <= 0) {
      throw new Error('AgentManager 配置错误：defaultConcurrency 必须是正整数');
    }

    for (const [agentId, value] of Object.entries(config.agentConcurrency ?? {})) {
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error(
          `AgentManager 配置错误：agentConcurrency.${agentId} 必须是正整数`
        );
      }
    }

    super(ctx, config);

    const logger = ctx.logger('agent-manager');
    logger.info('Agent管理器已初始化', {
      defaultConcurrency: this.config.defaultConcurrency,
    });

    // 注册 / 注销都来自 AgentRegistry 的唯一事件源
    ctx.on('agent:registered', (agent: BaseAgent) => {
      this.setupAgentPool(agent);
    });

    ctx.on('agent:unregistered', (agent: BaseAgent) => {
      this.removeAgentPool(agent.id);
    });
  }

  /**
   * Cordis生命周期: 插件启动时同步已有 Agent
   *
   * 覆盖“Manager 晚于 Agent 加载”的场景：
   * 此时 agent:registered 事件已经发过，Manager 收不到，需要从 registry 补拉一次。
   */
  start() {
    for (const agent of this.ctx.agentRegistry.list()) {
      this.setupAgentPool(agent);
    }
  }

  /**
   * 为 Agent 创建并发池（幂等）
   */
  private setupAgentPool(agent: BaseAgent): void {
    const logger = this.ctx.logger('agent-manager');

    if (!agent.isEnabled()) {
      logger.info(`⏸️ Agent已禁用，跳过注册: ${agent.displayName}`);
      return;
    }

    // 事件路径与 start() 补拉路径可能重复到达，同一实例则跳过；
    // 不同实例（reload 未先触发 unregister）则替换旧池
    const existing = this.agentPools.get(agent.id);
    if (existing?.agentInstance === agent) {
      return;
    }

    // 唯一来源：AgentManager 配置；per-agent 覆盖优先，否则用 default
    const concurrency =
      this.config.agentConcurrency?.[agent.id] ?? this.config.defaultConcurrency;

    this.agentPools.set(agent.id, new AgentPool(agent, concurrency));
    logger.info(
      `✅ 注册Agent: ${agent.displayName} (${agent.id}), 并发数: ${concurrency}`
    );
  }

  /**
   * Agent 注销时移除对应池
   */
  private removeAgentPool(agentId: string): void {
    const removed = this.agentPools.delete(agentId);
    if (!removed) return;

    try {
      this.ctx.logger('agent-manager').info(`❌ Agent已注销: ${agentId}`);
    } catch {
      // Context 正在 dispose，logger 不可用
    }
  }

  /**
   * 获取Agent
   */
  getAgent(agentId: string): BaseAgent | undefined {
    return this.ctx.agentRegistry.get(agentId);
  }

  /**
   * 获取所有Agent
   */
  getAllAgents(): BaseAgent[] {
    return this.ctx.agentRegistry.list();
  }

  /**
   * 获取启用的Agent
   */
  getEnabledAgents(): BaseAgent[] {
    return this.getAllAgents().filter((agent) => agent.isEnabled());
  }

  /**
   * 获取Agent元信息
   */
  getAgentMetadata(): AgentMetadata[] {
    return this.getAllAgents().map((agent) => agent.getMetadata());
  }

  /**
   * 对单个文件运行所有启用的Agent（带任务追踪）
   */
  async reviewFile(context: AgentContext): Promise<AgentResult[]> {
    const logger = this.ctx.logger('agent-manager');
    const pools = this.getEnabledPools();
    const taskId = this.generateTaskId();

    logger.debug(`开始审查文件: ${context.relativePath}, 使用${pools.length}个Agent`);

    // 创建任务追踪
    const taskInfo: TaskInfo = {
      id: taskId,
      file: context.relativePath,
      startTime: Date.now(),
      agents: {},
    };

    pools.forEach((pool) => {
      taskInfo.agents[pool.agentId] = 'pending';
    });

    this.runningTasks.set(taskId, taskInfo);

    try {
      // 并行执行所有Agent（池会自动限流）
      const results = await Promise.all(
        pools.map((pool) => this.runWithTracking(taskId, pool, context))
      );

      const totalFindings = results.reduce(
        (sum, result) => sum + result.findings.length,
        0
      );

      logger.debug(
        `文件审查完成: ${context.relativePath}, 共发现${totalFindings}个问题`
      );

      taskInfo.status = 'completed';
      this.completedTaskCount++;

      return results;
    } catch (error) {
      taskInfo.status = 'failed';
      this.failedTaskCount++;
      throw error;
    } finally {
      // 5秒后清理任务记录；定时器挂在插件 scope 上，ctx.stop() 时自动清理
      this.ctx.setTimeout(() => this.runningTasks.delete(taskId), 5000);
    }
  }

  /**
   * 执行Agent并追踪状态
   */
  private async runWithTracking(
    taskId: string,
    pool: AgentPool,
    context: AgentContext
  ): Promise<AgentResult> {
    const task = this.runningTasks.get(taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    const agentId = pool.agentId;

    try {
      task.agents[agentId] = 'running';
      const result = await pool.review(context);

      if (result.success) {
        task.agents[agentId] = 'completed';
      } else {
        task.agents[agentId] = 'error';
      }

      return result;
    } catch (error) {
      task.agents[agentId] = 'error';
      throw error;
    }
  }

  /**
   * 获取启用的Agent池
   */
  private getEnabledPools(): AgentPool[] {
    return this.getAllAgents()
      .filter((agent) => agent.isEnabled())
      .map((agent) => this.agentPools.get(agent.id))
      .filter((pool): pool is AgentPool => Boolean(pool));
  }

  /**
   * 生成任务ID
   */
  private generateTaskId(): string {
    return `task-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  }

  /**
   * 批量审查多个文件（并行处理，池自动限流）
   */
  async reviewFiles(contexts: AgentContext[]): Promise<AgentResult[]> {
    const logger = this.ctx.logger('agent-manager');
    logger.info(`开始批量审查: ${contexts.length}个文件`);

    const startTime = Date.now();

    // 并行处理所有文件（Agent池会自动控制并发）
    const results = await Promise.all(
      contexts.map((context) => this.reviewFile(context))
    );

    const allResults = results.flat();
    const duration = Date.now() - startTime;
    const totalFindings = allResults.reduce(
      (sum, result) => sum + result.findings.length,
      0
    );

    logger.info(
      `批量审查完成: ${contexts.length}个文件, 发现${totalFindings}个问题, 耗时${duration}ms`
    );

    return allResults;
  }

  /**
   * 审查一次本地 base/head diff。
   * GitService 负责读取仓库，Manager 只负责把文件变更转换成 AgentContext、调度并聚合结果。
   */
  async reviewPullRequest(diff: GitDiffInfo, options: FileReviewOptions = {}): Promise<PullRequestReviewResult> {
    const startedAt = new Date();
    const errors: Array<{ path: string; error: string }> = [];
    const run = await this.ctx.contextProvider.bindReview();
    const harness = run.snapshot;
    const methodMemory = this.ctx.methodMemory;
    const memorySnapshot: Playbook | undefined = methodMemory?.snapshot();
    const episodeContexts = new Map<string, AgentContext>();
    try {

    const files = await reviewWithProgress(
      diff.files, (change) => change.path, async (change): Promise<PullRequestFileReview> => {
      try {
        const sourceContext = await this.ctx.contextProvider.createFileContext(change, diff, run);
        const context = memorySnapshot ? { ...sourceContext, memorySnapshot } : sourceContext;
        episodeContexts.set(change.path, context);
        const results = await this.reviewFile(context);
        const workflow = this.ctx.reviewWorkflow.run(context, results.flatMap((result) => result.candidates ?? result.findings));
        for (const result of results) {
          result.candidates = result.candidates ?? result.findings;
          result.findings = workflow.findings.filter((finding) => finding.agentId === result.agentId);
        }
        return {
          path: change.path,
          workflow,
          context: traceContext(context),
          changeType: change.type,
          additions: change.additions,
          deletions: change.deletions,
          results,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push({ path: change.path, error: message });
        return {
          path: change.path,
          changeType: change.type,
          additions: change.additions,
          deletions: change.deletions,
          results: [],
          error: message,
        };
      }
    }, (file) => Boolean(file.error) || file.results.some((result) => !result.success),
    { ...options, concurrency: options.concurrency ?? this.config.defaultConcurrency });

    const rawFindings = files.flatMap((file) => file.results.flatMap((result) => result.findings));
    const findings = this.ctx.reviewAggregator.aggregate(rawFindings);
    const endedAt = new Date();
    const failedAgents = files.flatMap((file) =>
      file.results
        .filter((result) => !result.success)
        .map((result) => ({
          path: file.path,
          error: `${result.agentId}: ${result.error ?? '审查失败，未提供错误详情'}`,
        }))
    );
    errors.push(...failedAgents);
    const llmMetrics = files.flatMap((file) =>
      file.results.flatMap((result) => result.llmMetrics ?? [])
    );
    const allCostsAvailable = llmMetrics.length > 0 && llmMetrics.every((metric) => metric.estimatedCostUsd !== undefined);
    const allUsageAvailable = llmMetrics.length > 0 && llmMetrics.every((metric) => metric.totalTokens !== undefined);
    if (memorySnapshot && this.ctx.memoryLearning) {
      const episode: ReviewEpisode = {
        id: 'episode:' + diff.repositoryPath + ':' + diff.baseCommit + ':' + (diff.headCommit ?? 'worktree'),
        repository: diff.repositoryPath,
        baseCommit: diff.baseCommit,
        headCommit: diff.headCommit,
        playbookVersion: memorySnapshot.version,
        createdAt: startedAt.toISOString(),
        success: errors.length === 0,
        files: files.filter((file) => Boolean(file.context)).map((file) => {
          const context = episodeContexts.get(file.path);
          if (!context) throw new Error('Review context missing for ' + file.path);
          const injected = methodMemory.findAllApplicable(context, memorySnapshot).methods.map(({ id, revision }) => ({ id, revision }));
          const candidates = file.results.flatMap((result) => result.candidates ?? result.findings);
          return {
            path: file.path, documentHash: file.context?.documentHash, injected, candidates,
            retained: file.workflow?.findings.map((finding) => finding.id) ?? [],
            errors: file.results.filter((result) => !result.success).map((result) => result.error ?? 'agent failed'),
          };
        }),
        feedback: [],
      };
      try { await this.ctx.memoryLearning.learn(episode); }
      catch (error) { this.ctx.logger('memory-learning').warn('记忆学习失败，审查结果不受影响', { episodeId: episode.id, error: error instanceof Error ? error.message : String(error) }); }
    }
    return {
      id: this.generateTaskId().replace('task-', 'pr-'),
      repositoryPath: diff.repositoryPath,
      baseCommit: diff.baseCommit,
      headCommit: diff.headCommit,
      files,
      findings,
      startedAt,
      endedAt,
      duration: endedAt.getTime() - startedAt.getTime(),
      success: errors.length === 0,
      errors,
      harness,
      experiment: {
        models: [...new Set(llmMetrics.map((metric) => metric.model))].sort(),
        promptVersions: [...new Set(llmMetrics.flatMap((metric) => metric.promptVersion ? [metric.promptVersion] : []))].sort(),
        methodCatalogVersions: [...new Set(llmMetrics.flatMap((metric) => metric.methodCatalogVersion ? [metric.methodCatalogVersion] : []))].sort(),
        promptTokens: allUsageAvailable ? llmMetrics.reduce((sum, metric) => sum + (metric.promptTokens ?? 0), 0) : undefined,
        completionTokens: allUsageAvailable ? llmMetrics.reduce((sum, metric) => sum + (metric.completionTokens ?? 0), 0) : undefined,
        totalTokens: allUsageAvailable ? llmMetrics.reduce((sum, metric) => sum + (metric.totalTokens ?? 0), 0) : undefined,
        usageUnavailableCalls: llmMetrics.filter((metric) => metric.totalTokens === undefined).length,
        estimatedCostUsd: allCostsAvailable ? llmMetrics.reduce((sum, metric) => sum + (metric.estimatedCostUsd ?? 0), 0) : undefined,
        costUnavailableCalls: llmMetrics.filter((metric) => metric.estimatedCostUsd === undefined).length,
        rateLimitRetries: llmMetrics.reduce((sum, metric) => sum + (metric.rateLimitRetries ?? 0), 0),
        rateLimitWaitMs: llmMetrics.reduce((sum, metric) => sum + (metric.rateLimitWaitMs ?? 0), 0),
        transientRetries: llmMetrics.reduce((sum, metric) => sum + (metric.transientRetries ?? 0), 0),
        transientWaitMs: llmMetrics.reduce((sum, metric) => sum + (metric.transientWaitMs ?? 0), 0),
        llmDurationMs: llmMetrics.reduce((sum, metric) => sum + metric.durationMs, 0),
      },
    };
    } finally { run.release(); }
  }

  /**
   * 重置所有Agent的统计信息
   */
  resetAll(): void {
    this.getAllAgents().forEach((agent) => agent.reset());
    this.agentPools.forEach((pool) => pool.resetStats());
    this.ctx.logger('agent-manager').info('所有Agent统计已重置');
  }

  /**
   * 获取管理器状态（包括池状态和任务追踪）
   */
  getStatus() {
    const poolsStatus: Record<string, any> = {};

    this.agentPools.forEach((pool, agentId) => {
      poolsStatus[agentId] = {
        name: pool.agentName,
        concurrency: pool.getConcurrency(),
        stats: pool.getStats(),
      };
    });

    const tasks = Array.from(this.runningTasks.values());

    return {
      pools: poolsStatus,
      // 最近任务：包含正在运行的任务，以及完成后保留 5 秒的任务
      runningTasks: tasks,
      summary: {
        totalAgents: this.ctx.agentRegistry.size,
        enabledAgents: this.getEnabledAgents().length,
        // 活跃 = 尚未标记 completed / failed 的任务
        activeTasks: tasks.filter((task) => !task.status).length,
        // 累计值：不受 5 秒清理影响
        completedTasks: this.completedTaskCount,
        failedTasks: this.failedTaskCount,
      },
    };
  }
}

export default AgentManager;
