/**
 * 代码审查结果的严重程度
 */
export enum Severity {
  INFO = 'info',
  WARNING = 'warning',
  ERROR = 'error',
  CRITICAL = 'critical',
}

/**
 * 审查发现的问题类型
 */
export enum IssueType {
  CODE_QUALITY = 'code_quality',
  BUG = 'bug',
  SECURITY = 'security',
  PERFORMANCE = 'performance',
  BEST_PRACTICE = 'best_practice',
}

/** AACR-Bench 使用的四类问题分类。 */
export enum FindingCategory {
  CODE_DEFECT = 'Code Defect',
  SECURITY_VULNERABILITY = 'Security Vulnerability',
  MAINTAINABILITY_READABILITY = 'Maintainability and Readability',
  PERFORMANCE = 'Performance',
}

/**
 * 单个审查发现
 */
export interface ReviewFinding {
  id: string;
  type: string; // 问题类型 (可以是IssueType枚举值或自定义字符串)
  severity: 'critical' | 'error' | 'warning' | 'info';
  message: string;
  description?: string;
  file: string;
  /** 统一的评测分类；旧 Agent 的结果可暂时省略，由聚合器补齐。 */
  category?: FindingCategory;
  line?: number;
  startLine?: number;
  endLine?: number;
  column?: number;
  code?: string;
  suggestion?: string;
  agentId: string;
  createdAt?: Date;
  /** 附加信息（置信度、推理过程、来源等） */
  metadata?: {
    confidence?: number;
    reasoning?: string;
    source?: string;
    [key: string]: unknown;
  };
}

/**
 * 审查结果
 */
export interface ReviewResult {
  id: string;
  target: string; // 文件路径或PR URL
  findings: ReviewFinding[];
  summary: {
    total: number;
    critical: number;
    error: number;
    warning: number;
    info: number;
  };
  startTime: Date;
  endTime: Date;
  duration: number; // 毫秒
}

/**
 * LLM请求配置
 */
export interface LLMRequest {
  model?: string;
  messages: Array<{
    role: 'system' | 'user' | 'assistant';
    content: string;
  }>;
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  reasoningEffort?: 'low' | 'medium' | 'high';
  responseFormat?: { type: 'json_object' };
}

/**
 * LLM响应
 */
export interface LLMResponse {
  content: string;
  finishReason?: string;
  reasoningContentLength?: number;
  refusalPresent?: boolean;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  model: string;
  estimatedCostUsd?: number;
  rateLimitRetries?: number;
  rateLimitWaitMs?: number;
  transientRetries?: number;
  transientWaitMs?: number;
  /** Exact [startMs, endMs] wall-clock intervals spent waiting on external 429 cooldown or transient network backoff. */
  externalWaitIntervals?: Array<[number, number]>;
}
