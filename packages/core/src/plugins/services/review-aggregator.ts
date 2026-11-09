import { Context, Service } from 'cordis';
import { createHash } from 'node:crypto';
import { FindingCategory, type ReviewFinding } from '../../types/index.js';

export interface ReviewAggregatorConfig {
  /** 相同位置和分类的近似重复 finding 是否合并。 */
  deduplicate?: boolean;
  /** 统一过滤低置信度 finding，保证系统组与基线使用相同阈值。 */
  minConfidence?: number;
  minConfidenceEnv?: string;
}

declare module 'cordis' {
  interface Context { reviewAggregator: ReviewAggregator; }
}

const severityRank: Record<ReviewFinding['severity'], number> = {
  critical: 0,
  error: 1,
  warning: 2,
  info: 3,
};

/** 把历史 Agent 的 type/agentId 映射到 AACR-Bench 四类。 */
export function normalizeFindingCategory(finding: ReviewFinding): FindingCategory {
  if (finding.category) return finding.category;
  if (finding.type === 'security' || finding.agentId.toLowerCase().includes('security')) {
    return FindingCategory.SECURITY_VULNERABILITY;
  }
  if (finding.type === 'performance' || finding.agentId.toLowerCase().includes('performance')) {
    return FindingCategory.PERFORMANCE;
  }
  if (finding.type === 'bug' || finding.agentId.toLowerCase().includes('defect')) {
    return FindingCategory.CODE_DEFECT;
  }
  return FindingCategory.MAINTAINABILITY_READABILITY;
}

function normalizedText(value: string | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * 确定性聚合：标准化分类、行区间、排序并去除跨 Agent 的重复结论。
 * 结果 ID 由 finding 内容计算，不依赖随机 UUID 或执行顺序。
 */
export class ReviewAggregator extends Service<ReviewAggregatorConfig> {
  static [Service.provide] = 'reviewAggregator';

  constructor(ctx: Context, config: ReviewAggregatorConfig = {}) {
    const rawThreshold = config.minConfidenceEnv
      ? process.env[config.minConfidenceEnv]
      : undefined;
    const minConfidence = rawThreshold !== undefined
      ? Number(rawThreshold)
      : (config.minConfidence ?? 0.5);
    super(ctx, { deduplicate: true, ...config, minConfidence });
    if (
      !Number.isFinite(minConfidence) ||
      minConfidence < 0 ||
      minConfidence > 1
    ) {
      throw new Error('Finding 置信度阈值必须在 0 到 1 之间');
    }
  }

  aggregate(findings: ReviewFinding[]): ReviewFinding[] {
    const minConfidence = this.config.minConfidence ?? 0.5;
    const normalized = findings
      .filter((finding) => {
        const confidence = finding.metadata?.confidence;
        return typeof confidence !== 'number' ||
          (Number.isFinite(confidence) && confidence >= minConfidence);
      })
      .map((finding) => this.normalize(finding));
    const ordered = normalized.sort((left, right) =>
      left.file.localeCompare(right.file) ||
      (left.startLine ?? Number.MAX_SAFE_INTEGER) - (right.startLine ?? Number.MAX_SAFE_INTEGER) ||
      normalizeFindingCategory(left).localeCompare(normalizeFindingCategory(right)) ||
      severityRank[left.severity] - severityRank[right.severity] ||
      left.message.localeCompare(right.message) ||
      (left.agentId ?? '').localeCompare(right.agentId) ||
      normalizedText(left.code).localeCompare(normalizedText(right.code)),
    );
    if (this.config.deduplicate === false) return ordered;

    const selected = new Map<string, ReviewFinding>();
    for (const finding of ordered) {
      const key = this.dedupeKey(finding);
      if (!selected.has(key)) selected.set(key, finding);
    }
    return [...selected.values()];
  }

  private normalize(finding: ReviewFinding): ReviewFinding {
    const category = normalizeFindingCategory(finding);
    const startLine = finding.startLine ?? finding.line;
    const endLine = finding.endLine ?? finding.line ?? startLine;
    const stablePayload = [
      category,
      finding.file,
      startLine ?? '',
      endLine ?? '',
      finding.severity,
      normalizedText(finding.message),
      normalizedText(finding.code),
    ].join('|');
    return {
      ...finding,
      id: `finding-${createHash('sha256').update(stablePayload).digest('hex').slice(0, 16)}`,
      category,
      line: finding.line ?? startLine,
      startLine,
      endLine,
    };
  }

  private dedupeKey(finding: ReviewFinding): string {
    return [
      normalizeFindingCategory(finding),
      finding.file,
      finding.startLine ?? '',
      finding.endLine ?? '',
      normalizedText(finding.message),
    ].join('|');
  }

}

export default ReviewAggregator;
