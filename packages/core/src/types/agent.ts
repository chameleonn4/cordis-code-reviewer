import type { ReviewFinding } from './index.js';
import type { ResolvedHarness } from './harness.js';
import type { WorkflowResult } from './workflow.js';
import type { ContextPolicyRef, ContextSnippet, ContextTrace, ReviewRepository } from './context.js';
import type { Playbook } from '../memory/types.js';

/**
 * Agent配置
 */
export interface AgentConfig {
  /** Agent唯一标识 */
  id: string;
  /** Agent名称 */
  name: string;
  /** Agent描述 */
  description: string;
  /** 是否启用 */
  enabled?: boolean;
  /** 优先级 (数字越大优先级越高) */
  priority?: number;
  /** 自定义配置 */
  options?: Record<string, any>;
}

/**
 * Agent审查上下文
 */
export interface AgentContext {
  /** 文件路径 */
  filePath: string;
  /** 文件扩展名 */
  extension: string;
  /** 相对路径 */
  relativePath: string;
  policy: ContextPolicyRef;
  /** The sole ordered source-code input to every consumer. */
  snippets: ContextSnippet[];
  diagnostics: string[];
  /** 变更类型（来自 Git diff） */
  changeType?: 'added' | 'modified' | 'deleted';
  /** 新增/修改行号（以新文件行号计） */
  changedLines?: number[];
  /** 新增行数 */
  additions?: number;
  /** 删除行数 */
  deletions?: number;
  repository?: ReviewRepository;
  /** 由调用方、Loader 或扩展插件提供的附加上下文。 */
  metadata?: AgentContextMetadata;
  /** Immutable memory snapshot bound once for a PR review. */
  memorySnapshot?: Playbook;
}

/** Extensible metadata attached by callers and plugins. */
export type AgentContextMetadata = Record<string, unknown>;

/**
 * Agent审查结果
 */
export interface AgentResult {
  /** Agent ID */
  agentId: string;
  /** 发现的问题列表 */
  findings: ReviewFinding[];
  /** Parsed candidates before evidence gates; retained for workflow diagnostics. */
  candidates?: ReviewFinding[];
  /** 处理耗时(ms) */
  duration: number;
  /** 是否成功 */
  success: boolean;
  /** 错误信息 */
  error?: string;
  /** 模型调用的实际用量；规则 Agent 和缺少供应商 usage 的响应可不提供。 */
  llmMetrics?: LLMCallMetrics[];
}

export interface LLMCallMetrics {
  model: string;
  context?: ContextTrace;
  finishReason?: string;
  contentLength?: number;
  reasoningContentLength?: number;
  refusalPresent?: boolean;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  durationMs: number;
  estimatedCostUsd?: number;
  rateLimitRetries?: number;
  rateLimitWaitMs?: number;
  transientRetries?: number;
  transientWaitMs?: number;
  externalWaitIntervals?: Array<[number, number]>;
  promptVersion?: string;
  methodCatalogVersion?: string;
}

export interface AgentAnalysisOutput {
  findings: ReviewFinding[];
  candidates?: ReviewFinding[];
  llmMetrics?: LLMCallMetrics[];
}

/**
 * Agent状态
 */
export enum AgentStatus {
  /** 空闲 */
  IDLE = 'idle',
  /** 运行中 */
  RUNNING = 'running',
  /** 已完成 */
  COMPLETED = 'completed',
  /** 出错 */
  ERROR = 'error',
}

/**
 * Agent元信息
 */
export interface AgentMetadata {
  id: string;
  name: string;
  description: string;
  status: AgentStatus;
  /** 已处理文件数 */
  processedFiles: number;
  /** 发现问题数 */
  foundIssues: number;
  /** 总耗时(ms) */
  totalDuration: number;
}

/** 一次本地 base/head 对比产生的 PR 文件审查结果 */
export interface PullRequestReviewResult {
  id: string;
  repositoryPath: string;
  baseCommit: string;
  headCommit?: string;
  files: PullRequestFileReview[];
  findings: ReviewFinding[];
  startedAt: Date;
  endedAt: Date;
  duration: number;
  success: boolean;
  errors: Array<{ path: string; error: string }>;
  experiment: PullRequestExperimentMetrics;
  harness?: ResolvedHarness;
}

export interface PullRequestExperimentMetrics {
  models: string[];
  promptVersions: string[];
  methodCatalogVersions: string[];
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  usageUnavailableCalls: number;
  estimatedCostUsd?: number;
  costUnavailableCalls: number;
  rateLimitRetries: number;
  rateLimitWaitMs: number;
  transientRetries: number;
  transientWaitMs: number;
  llmDurationMs: number;
}

export interface PullRequestFileReview {
  path: string;
  context?: ContextTrace;
  changeType: 'added' | 'modified' | 'deleted';
  additions: number;
  deletions: number;
  results: AgentResult[];
  workflow?: WorkflowResult;
  error?: string;
}
