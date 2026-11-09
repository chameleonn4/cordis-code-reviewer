import { Context, Service } from 'cordis';
import type { ReviewFinding } from '../../types/index.js';
import { Semaphore } from '../../utils/semaphore.js';

export interface AacrReferenceFinding {
  path: string;
  category?: string;
  context?: string;
  fromLine?: number | null;
  toLine?: number | null;
  text: string;
}

export interface AacrCategoryScore {
  expectedFindings: number;
  generatedFindings: number;
  matches: number;
  precision: number;
  recall: number;
}

export interface AacrReferenceContextScore {
  expectedFindings: number;
  locationMatches: number;
  categoryLocationMatches: number;
  locationRecall: number;
  categoryAndLocationRecall: number;
}

export interface AacrFindingScore {
  expectedFindings: number;
  generatedFindings: number;
  locationMatches: number;
  categoryLocationMatches: number;
  locationPrecision: number;
  locationRecall: number;
  categoryAndLocationPrecision: number;
  categoryAndLocationRecall: number;
  byCategory: Record<string, AacrCategoryScore>;
  byReferenceContext: Record<string, AacrReferenceContextScore>;
  semanticScore: AacrSemanticScore | null;
  semanticScoreNote?: string;
  semanticJudgeErrors?: string[];
}

export interface AacrSemanticScore {
  mode: 'llm-as-judge';
  promptVersion: 'aacr-file-level-semantic.v1';
  model: string;
  expectedFindings: number;
  generatedFindings: number;
  matchedGeneratedFindings: number;
  coveredReferenceFindings: number;
  precision: number;
  recall: number;
  balancedScore: number;
  judgeCalls: number;
  durationMs: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  estimatedCostUsd?: number;
  usageUnavailableCalls: number;
  rateLimitRetries: number;
  rateLimitWaitMs: number;
  transientRetries: number;
  transientWaitMs: number;
  errors: string[];
}

export interface AacrEvaluationConfig {
  judgeConcurrency?: number;
}

declare module 'cordis' {
  interface Context {
    aacrEvaluation: AacrEvaluationService;
  }
}

/** File/path and category diagnostic metrics for AACR. Semantic scoring remains explicit. */
export class AacrEvaluationService extends Service<AacrEvaluationConfig> {
  static [Service.provide] = 'aacrEvaluation';
  static inject = { llm: { required: false } };

  constructor(ctx: Context, config: AacrEvaluationConfig = {}) {
    super(ctx, config);
    if (
      config.judgeConcurrency !== undefined &&
      (!Number.isInteger(config.judgeConcurrency) || config.judgeConcurrency < 1)
    ) {
      throw new Error('AACR 裁判并发数必须为正整数');
    }
  }

  async evaluate(
    findings: ReviewFinding[],
    references: AacrReferenceFinding[],
    repositoryPath: string,
    useSemanticJudge = false
  ): Promise<AacrFindingScore> {
    const eligible = references.filter((reference) => reference.path.trim());
    const unmatched = new Set(eligible.map((_, index) => index));
    let locationMatches = 0;
    let categoryLocationMatches = 0;

    for (const finding of findings) {
      const path = this.normalizePath(finding.file, repositoryPath);
      const candidates = [...unmatched].filter((index) => {
        const reference = eligible[index];
        return (
          this.normalizePath(reference.path) === path &&
          this.overlaps(
            reference.fromLine,
            reference.toLine,
            finding.startLine ?? finding.line,
            finding.endLine ?? finding.line
          )
        );
      });
      if (!candidates.length) continue;
      locationMatches++;
      const sameCategory = candidates.find(
        (index) => eligible[index].category === String(finding.category)
      );
      if (sameCategory !== undefined) categoryLocationMatches++;
      unmatched.delete(sameCategory ?? candidates[0]);
    }

    const categories = [
      ...new Set(
        eligible
          .map((reference) => reference.category)
          .filter((category): category is string => Boolean(category))
      ),
    ].sort();
    const referenceContexts = [
      ...new Set(eligible.map((reference) => this.normalizeReferenceContext(reference.context))),
    ].sort();
    const byReferenceContext = Object.fromEntries(
      referenceContexts.map((context) => {
        const contextReferences = eligible.filter(
          (reference) => this.normalizeReferenceContext(reference.context) === context
        );
        const matched = new Set<number>();
        let contextMatches = 0;
        let contextCategoryMatches = 0;
        for (const finding of findings) {
          const path = this.normalizePath(finding.file, repositoryPath);
          const candidates = contextReferences
            .map((reference, index) => ({ reference, index }))
            .filter(
              ({ reference, index }) =>
                !matched.has(index) &&
                this.normalizePath(reference.path) === path &&
                this.overlaps(
                  reference.fromLine,
                  reference.toLine,
                  finding.startLine ?? finding.line,
                  finding.endLine ?? finding.line
                )
            );
          if (!candidates.length) continue;
          contextMatches++;
          const sameCategory = candidates.find(
            ({ reference }) => reference.category === String(finding.category)
          );
          if (sameCategory) {
            contextCategoryMatches++;
            matched.add(sameCategory.index);
          } else {
            matched.add(candidates[0].index);
          }
        }
        return [
          context,
          {
            expectedFindings: contextReferences.length,
            locationMatches: contextMatches,
            categoryLocationMatches: contextCategoryMatches,
            locationRecall: contextReferences.length ? contextMatches / contextReferences.length : 0,
            categoryAndLocationRecall: contextReferences.length
              ? contextCategoryMatches / contextReferences.length
              : 0,
          },
        ];
      })
    );
    const byCategory = Object.fromEntries(
      categories.map((category) => {
        const categoryReferences = eligible.filter((reference) => reference.category === category);
        const categoryFindings = findings.filter(
          (finding) => String(finding.category) === category
        );
        const matched = new Set<number>();
        let matches = 0;
        for (const finding of categoryFindings) {
          const path = this.normalizePath(finding.file, repositoryPath);
          const index = categoryReferences.findIndex(
            (reference, refIndex) =>
              !matched.has(refIndex) &&
              this.normalizePath(reference.path) === path &&
              this.overlaps(
                reference.fromLine,
                reference.toLine,
                finding.startLine ?? finding.line,
                finding.endLine ?? finding.line
              )
          );
          if (index >= 0) {
            matches++;
            matched.add(index);
          }
        }
        return [
          category,
          {
            expectedFindings: categoryReferences.length,
            generatedFindings: categoryFindings.length,
            matches,
            precision: categoryFindings.length ? matches / categoryFindings.length : 0,
            recall: categoryReferences.length ? matches / categoryReferences.length : 0,
          },
        ];
      })
    );
    const expected = eligible.length;
    const generated = findings.length;
    const semanticScore = useSemanticJudge
      ? await this.evaluateSemantics(findings, eligible, repositoryPath)
      : null;
    return {
      expectedFindings: expected,
      generatedFindings: generated,
      locationMatches,
      categoryLocationMatches,
      locationPrecision: generated ? locationMatches / generated : 0,
      locationRecall: expected ? locationMatches / expected : 0,
      categoryAndLocationPrecision: generated ? categoryLocationMatches / generated : 0,
      categoryAndLocationRecall: expected ? categoryLocationMatches / expected : 0,
      byCategory,
      byReferenceContext,
      semanticScore: semanticScore?.errors.length ? null : semanticScore,
      semanticScoreNote: useSemanticJudge
        ? semanticScore?.errors.length
          ? '语义裁判部分调用失败，未生成可报告的语义分数。'
          : undefined
        : '未启用 AACR 文件级 LLM 语义裁判；位置/类别诊断不可替代语义指标。',
      semanticJudgeErrors: semanticScore?.errors,
    };
  }

  private async evaluateSemantics(
    findings: ReviewFinding[],
    references: AacrReferenceFinding[],
    repositoryPath: string
  ): Promise<AacrSemanticScore> {
    const llm = this.ctx.llm;
    if (!llm) throw new Error('启用语义评分时必须通过 Cordis Loader 加载 llm 服务');
    const refGroups = new Map<string, AacrReferenceFinding[]>();
    references.forEach((reference) => {
      if (!reference.text.trim()) return;
      const path = this.normalizePath(reference.path, repositoryPath);
      refGroups.set(path, [...(refGroups.get(path) ?? []), reference]);
    });
    const generated = findings.flatMap((finding) => {
      const path = this.normalizePath(finding.file, repositoryPath);
      const note = [finding.message, finding.description, finding.suggestion]
        .filter((part): part is string => Boolean(part?.trim()))
        .join('\n');
      return note ? [{ finding, path, note }] : [];
    });
    const semaphore = new Semaphore(this.config.judgeConcurrency ?? 3);
    const errors: string[] = [];
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;
    let usageUnavailableCalls = 0;
    let rateLimitRetries = 0;
    let rateLimitWaitMs = 0;
    let transientRetries = 0;
    let transientWaitMs = 0;
    let estimatedCostUsd = 0;
    let allUsageAvailable = true;
    let allCostAvailable = true;
    const models = new Set<string>();
    const startedAt = Date.now();
    const matchedByFinding = await Promise.all(
      generated.map(async ({ finding, path, note }) => {
        const candidates = refGroups.get(path) ?? [];
        if (!candidates.length) return [] as number[];
        const prompt = this.formatJudgePrompt(
          note,
          finding.startLine ?? finding.line,
          finding.endLine ?? finding.line,
          candidates,
          path
        );
        await semaphore.acquire();
        try {
          const response = await llm.chat({
            messages: [{ role: 'user', content: prompt }],
            temperature: 0,
            maxTokens: 3000,
          });
          models.add(response.model);
          rateLimitRetries += response.rateLimitRetries ?? 0;
          rateLimitWaitMs += response.rateLimitWaitMs ?? 0;
          transientRetries += response.transientRetries ?? 0;
          transientWaitMs += response.transientWaitMs ?? 0;
          promptTokens += response.usage?.promptTokens ?? 0;
          completionTokens += response.usage?.completionTokens ?? 0;
          totalTokens += response.usage?.totalTokens ?? 0;
          if (response.usage?.totalTokens === undefined) usageUnavailableCalls++;
          if (response.estimatedCostUsd === undefined) allCostAvailable = false;
          else estimatedCostUsd += response.estimatedCostUsd;
          if (response.usage?.totalTokens === undefined) allUsageAvailable = false;
          const indices = this.parseMatchedIndices(response.content, candidates.length);
          return indices.map((index) => references.indexOf(candidates[index]));
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
          return [];
        } finally {
          semaphore.release();
        }
      })
    );
    const covered = new Set(matchedByFinding.flat());
    const seen = new Set<number>();
    let matchedGeneratedFindings = 0;
    matchedByFinding.forEach((indices) => {
      const newMatches = indices.filter((index) => !seen.has(index));
      if (newMatches.length) matchedGeneratedFindings++;
      newMatches.forEach((index) => seen.add(index));
    });
    const judgeCalls = generated.filter(
      ({ path }) => (refGroups.get(path)?.length ?? 0) > 0
    ).length;
    const precision = generated.length ? matchedGeneratedFindings / generated.length : 0;
    const recall = references.length ? covered.size / references.length : 0;
    return {
      mode: 'llm-as-judge',
      promptVersion: 'aacr-file-level-semantic.v1',
      model: [...models].sort().join(', ') || 'llm-configured-model',
      expectedFindings: references.length,
      generatedFindings: generated.length,
      matchedGeneratedFindings,
      coveredReferenceFindings: covered.size,
      precision,
      recall,
      balancedScore: precision + recall ? (2 * precision * recall) / (precision + recall) : 0,
      judgeCalls,
      durationMs: Date.now() - startedAt,
      promptTokens: allUsageAvailable ? promptTokens : undefined,
      completionTokens: allUsageAvailable ? completionTokens : undefined,
      totalTokens: allUsageAvailable ? totalTokens : undefined,
      estimatedCostUsd: judgeCalls && allCostAvailable ? estimatedCostUsd : undefined,
      usageUnavailableCalls,
      rateLimitRetries,
      rateLimitWaitMs,
      transientRetries,
      transientWaitMs,
      errors,
    };
  }

  private formatJudgePrompt(
    generatedNote: string,
    fromLine: number | undefined,
    toLine: number | undefined,
    references: AacrReferenceFinding[],
    path: string
  ): string {
    const lineText = (start?: number | null, end?: number | null) =>
      start != null && end != null ? `${start}-${end}` : '?';
    const numberedReferences = references
      .map(
        (reference, index) =>
          `${index + 1}. [L${lineText(reference.fromLine, reference.toLine)}] ${reference.text}`
      )
      .join('\n');
    return `You are an expert code reviewer comparing review comments for semantic equivalence.\n\nGiven a Generated Comment and numbered Reference Comments from the same file (${path}), determine which reference comments express the same concern or suggestion. Ignore wording, tone, formatting, and exact line numbers.\n\nGenerated Comment:\n[L${lineText(fromLine, toLine)}] ${generatedNote}\n\nReference Comments:\n${numberedReferences}\n\nFor each reference, briefly state whether it matches and why. Return a JSON array of the matched 1-based reference numbers on the final line. Return [] if none match.`;
  }

  private parseMatchedIndices(response: string, referenceCount: number): number[] {
    const matches = response.match(/\[[\d,\s]*\]/g);
    if (!matches?.length) throw new Error('Judge response has no JSON array of match indices');
    const parsed: unknown = JSON.parse(matches[matches.length - 1]);
    if (!Array.isArray(parsed)) throw new Error('Judge match indices must be an array');
    return [
      ...new Set(
        parsed
          .filter(
            (value): value is number =>
              Number.isInteger(value) && value >= 1 && value <= referenceCount
          )
          .map((value) => value - 1)
      ),
    ];
  }

  private normalizePath(path: string, repositoryPath?: string): string {
    const normalized = path.replace(/\\/g, '/');
    if (!repositoryPath) return normalized.replace(/^\.\//, '');
    const root = repositoryPath.replace(/\\/g, '/').replace(/\/$/, '');
    return normalized.startsWith(`${root}/`)
      ? normalized.slice(root.length + 1)
      : normalized.replace(/^\.\//, '');
  }

  private normalizeReferenceContext(context?: string): string {
    const normalized = context?.trim().toLowerCase().replace(/[_-]+/g, ' ');
    if (normalized === 'diff' || normalized === 'diff level') return 'Diff Level';
    if (normalized === 'file' || normalized === 'file level') return 'File Level';
    if (
      normalized === 'repo' ||
      normalized === 'repo level' ||
      normalized === 'repository' ||
      normalized === 'repository level'
    ) return 'Repo Level';
    return 'Unknown';
  }

  private overlaps(
    leftStart: number | null | undefined,
    leftEnd: number | null | undefined,
    rightStart: number | null | undefined,
    rightEnd: number | null | undefined
  ): boolean {
    if (leftStart == null || leftEnd == null || rightStart == null || rightEnd == null)
      return false;
    return leftStart <= rightEnd + 1 && rightStart <= leftEnd + 1;
  }
}

export default AacrEvaluationService;
