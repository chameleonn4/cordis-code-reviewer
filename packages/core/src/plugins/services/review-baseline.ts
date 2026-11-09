import { Context, Service } from 'cordis';
import { FindingCategory, type ReviewFinding } from '../../types/index.js';
import type { AgentContext, LLMCallMetrics } from '../../types/agent.js';
import type { GitDiffInfo } from './git.js';
import type { ReviewMethod } from '../../method-memory/catalog.v1.js';
import type {} from './context-provider.js';
import type {} from './review-aggregator.js';
import type {} from './method-memory.js';
import type {} from './llm.js';

export type ReviewBaselineVariant =
  | 'single-model'
  | 'single-model-no-method'
  | 'four-generic-calls'
  | 'four-generic-calls-no-method';

export interface BaselineRunResult {
  variant: ReviewBaselineVariant;
  repositoryPath: string;
  baseCommit: string;
  headCommit?: string;
  contextLevel: string;
  promptVersion: string;
  methodCatalogVersion: string | null;
  findings: ReviewFinding[];
  calls: LLMCallMetrics[];
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  usageUnavailableCalls: number;
  estimatedCostUsd?: number;
  costUnavailableCalls: number;
  durationMs: number;
  success: boolean;
  errors: Array<{ path: string; category?: FindingCategory; error: string }>;
}

interface ModelFinding {
  methodId?: string;
  category: FindingCategory;
  type?: string;
  severity: ReviewFinding['severity'];
  message: string;
  description?: string;
  line: number;
  endLine?: number;
  evidence: string;
  suggestion?: string;
  confidence?: number;
}

const PROMPT_VERSIONS: Record<ReviewBaselineVariant, string> = {
  'single-model': 'single-model-all-categories.v3',
  'single-model-no-method': 'single-model-all-categories-no-method.v1',
  'four-generic-calls': 'four-generic-category-calls.v3',
  'four-generic-calls-no-method': 'four-generic-category-calls-no-method.v1',
};

declare module 'cordis' {
  interface Context { reviewBaseline: ReviewBaselineService; }
}

/** Reproducible single-model baselines using the same contexts and finding contract. */
export class ReviewBaselineService extends Service<Record<string, never>> {
  static [Service.provide] = 'reviewBaseline';
  static inject = {
    llm: { required: true },
    contextProvider: { required: true },
    reviewAggregator: { required: true },
    methodMemory: { required: false },
  };

  constructor(ctx: Context, config: Record<string, never> = {}) {
    super(ctx, config);
  }

  async run(diff: GitDiffInfo, variant: ReviewBaselineVariant): Promise<BaselineRunResult> {
    const startedAt = Date.now();
    const findings: ReviewFinding[] = [];
    const calls: LLMCallMetrics[] = [];
    const errors: BaselineRunResult['errors'] = [];
    const contexts: AgentContext[] = [];

    for (const change of diff.files) {
      try {
        contexts.push(await this.ctx.contextProvider.createFileContext(change, diff));
      } catch (error) {
        errors.push({ path: change.path, error: this.errorText(error) });
      }
    }

    for (const context of contexts) {
      if (variant === 'single-model' || variant === 'single-model-no-method') {
        const result = await this.reviewContext(context, variant);
        calls.push(...result.calls);
        findings.push(...result.findings);
        errors.push(...result.errors);
        continue;
      }

      for (const category of Object.values(FindingCategory)) {
        const result = await this.reviewContext(context, variant, category);
        calls.push(...result.calls);
        findings.push(...result.findings);
        errors.push(...result.errors);
      }
    }

    const aggregated = this.ctx.reviewAggregator.aggregate(findings);
    const allCostsAvailable = calls.length > 0 && calls.every((call) => call.estimatedCostUsd !== undefined);
    const allUsageAvailable = calls.length > 0 && calls.every((call) => call.totalTokens !== undefined);
    return {
      variant,
      repositoryPath: diff.repositoryPath,
      baseCommit: diff.baseCommit,
      headCommit: diff.headCommit,
      contextLevel: contexts[0]?.contextLevel ?? 'file',
      promptVersion: PROMPT_VERSIONS[variant],
      methodCatalogVersion: variant.endsWith('-no-method')
        ? null
        : (this.ctx.get('methodMemory') as typeof this.ctx.methodMemory | undefined)?.version ?? null,
      findings: aggregated,
      calls,
      promptTokens: allUsageAvailable ? calls.reduce((sum, call) => sum + (call.promptTokens ?? 0), 0) : undefined,
      completionTokens: allUsageAvailable ? calls.reduce((sum, call) => sum + (call.completionTokens ?? 0), 0) : undefined,
      totalTokens: allUsageAvailable ? calls.reduce((sum, call) => sum + (call.totalTokens ?? 0), 0) : undefined,
      usageUnavailableCalls: calls.filter((call) => call.totalTokens === undefined).length,
      estimatedCostUsd: allCostsAvailable ? calls.reduce((sum, call) => sum + (call.estimatedCostUsd ?? 0), 0) : undefined,
      costUnavailableCalls: calls.filter((call) => call.estimatedCostUsd === undefined).length,
      durationMs: Date.now() - startedAt,
      success: errors.length === 0,
      errors,
    };
  }

  private async reviewContext(
    context: AgentContext,
    variant: ReviewBaselineVariant,
    category?: FindingCategory,
  ): Promise<{ findings: ReviewFinding[]; calls: LLMCallMetrics[]; errors: BaselineRunResult['errors'] }> {
    const calls: LLMCallMetrics[] = [];
    let lastError: unknown;
    const useMethods = !variant.endsWith('-no-method');
    const methodMemory = useMethods
      ? this.ctx.get('methodMemory') as typeof this.ctx.methodMemory | undefined
      : undefined;
    if (useMethods && !methodMemory) {
      return {
        findings: [], calls,
        errors: [{ path: context.relativePath, category, error: '方法论实验臂未装载 methodMemory 插件' }],
      };
    }
    const memory = category
      ? methodMemory?.findApplicable(context, category)
      : methodMemory?.findAllApplicable(context);
    const methods = memory?.methods ?? [];
    const methodCatalogVersion = memory?.catalogVersion ?? null;
    const methodsAvailable = methods.length > 0;
    const methodGuidance = methodsAvailable
      ? 'Use the supplied review methods as procedures, not conclusions. Every finding must cite one supplied methodId.'
      : 'Use general code review reasoning without a method library. Do not cite or invent method IDs.';
    const isSingleModel = variant.startsWith('single-model');
    const system = isSingleModel
      ? `Review the code change across four categories: Code Defect, Security Vulnerability, Maintainability and Readability, and Performance. ${methodGuidance} Return only actionable findings supported by code evidence. Do not force findings.`
      : `Review only the ${category} category. ${methodGuidance} Apply general code review reasoning without an additional specialist persona. Return only actionable findings supported by code evidence. Do not force findings.`;
    const contextInput = this.formatContext(context);
    const methodSection = methodsAvailable
      ? `Method catalog version: ${methodCatalogVersion}\nApplicable methods:\n${methods.map((method) => this.formatMethod(method)).join('\n\n')}\n\n`
      : '';
    const methodIdRule = methodsAvailable ? 'Every finding must cite a supplied methodId. ' : '';
    const prompt = `${methodSection}Return JSON only with shape {"findings":[{"methodId":"optional; cite a supplied ID only when the method library is provided","category":"Code Defect|Security Vulnerability|Maintainability and Readability|Performance","type":"subtype","severity":"critical|error|warning|info","message":"...","description":"...","line":1,"endLine":1,"evidence":"verbatim code","suggestion":"...","confidence":0.0}]}. ${methodIdRule}Evidence must occur in supplied changed code, and line must point to a changed line in the new file. Return {"findings":[]} when there are no findings.\n\n${category ? `Required category: ${category}\n\n` : ''}${contextInput}`;

    for (let attempt = 0; attempt < 2; attempt++) {
      const callStartedAt = Date.now();
      const requestPrompt = attempt === 0
        ? prompt
        : `${prompt}\n\nYour previous response did not match the required JSON object. Return only one valid JSON object with the exact requested schema.`;
      let response;
      try {
        response = await this.ctx.llm.askDetailed(requestPrompt, system, {
          responseFormat: { type: 'json_object' },
        });
      } catch (error) {
        calls.push({
          model: this.ctx.llm.config.model ?? 'unknown',
          durationMs: Date.now() - callStartedAt,
          promptVersion: PROMPT_VERSIONS[variant],
          methodCatalogVersion: methodCatalogVersion ?? undefined,
        });
        return {
          findings: [],
          calls,
          errors: [{ path: context.relativePath, category, error: this.errorText(error) }],
        };
      }
      calls.push({
        model: response.model,
        finishReason: response.finishReason,
        contentLength: response.content.length,
        reasoningContentLength: response.reasoningContentLength,
        refusalPresent: response.refusalPresent,
        promptTokens: response.usage?.promptTokens,
        completionTokens: response.usage?.completionTokens,
        totalTokens: response.usage?.totalTokens,
        durationMs: Date.now() - callStartedAt,
        estimatedCostUsd: response.estimatedCostUsd,
        rateLimitRetries: response.rateLimitRetries,
        rateLimitWaitMs: response.rateLimitWaitMs,
        transientRetries: response.transientRetries,
        transientWaitMs: response.transientWaitMs,
        promptVersion: PROMPT_VERSIONS[variant],
        methodCatalogVersion: methodCatalogVersion ?? undefined,
      });
      try {
        return {
          findings: this.parseFindings(response.content, context, methods, category, methodCatalogVersion),
          calls,
          errors: [],
        };
      } catch (error) {
        lastError = error;
      }
    }
    return {
      findings: [],
      calls,
      errors: [{ path: context.relativePath, category, error: this.errorText(lastError) }],
    };
  }

  private parseFindings(
    response: string,
    context: AgentContext,
    methods: ReviewMethod[],
    requiredCategory?: FindingCategory,
    methodCatalogVersion?: string | null,
  ): ReviewFinding[] {
    const match = response.match(/\{[\s\S]*\}/);
    if (!match) {
      const preview = response.trim().replace(/\s+/g, ' ').slice(0, 160);
      throw new Error(
        preview
          ? `Model response is missing a JSON object (preview: ${preview})`
          : 'Model response content is empty',
      );
    }
    const parsed = JSON.parse(match[0]) as { findings?: ModelFinding[] };
    if (!Array.isArray(parsed.findings)) throw new Error('Model response findings must be an array');
    const methodById = new Map(methods.map((method) => [method.id, method]));
    const validSeverities = new Set<ReviewFinding['severity']>(['critical', 'error', 'warning', 'info']);
    const normalizedContent = context.content.replace(/\s+/g, ' ').trim();

    return parsed.findings.flatMap((finding) => {
      if (!finding || typeof finding.message !== 'string' || !Number.isInteger(finding.line) || finding.line < 1) return [];
      if (!validSeverities.has(finding.severity) || !Object.values(FindingCategory).includes(finding.category)) return [];
      if (requiredCategory && finding.category !== requiredCategory) return [];
      const method = finding.methodId ? methodById.get(finding.methodId) : undefined;
      const methodsEnabled = methods.length > 0;
      if (methodsEnabled && (!method || method.category !== finding.category)) return [];
      if (
        !Number.isFinite(finding.confidence) ||
        (finding.confidence ?? -1) < 0 ||
        (finding.confidence ?? 2) > 1
      ) return [];
      const evidence = typeof finding.evidence === 'string' ? finding.evidence : '';
      if (evidence.length < 5 || !normalizedContent.includes(evidence.replace(/\s+/g, ' ').trim())) return [];
      if (context.changedLines?.length && !context.changedLines.includes(finding.line)) return [];
      return [{
        id: `${finding.category}:${context.relativePath}:${finding.line}:${finding.message}`,
        type: finding.type ?? finding.category,
        category: finding.category,
        severity: finding.severity,
        message: finding.message,
        description: finding.description,
        file: context.filePath,
        line: finding.line,
        startLine: finding.line,
        endLine: finding.endLine ?? finding.line,
        code: evidence,
        suggestion: finding.suggestion,
        agentId: `baseline:${requiredCategory ?? 'all'}`,
        metadata: {
          confidence: finding.confidence,
          ...(method ? { methodId: method.id } : {}),
          ...(methodCatalogVersion ? { methodCatalogVersion } : {}),
        },
      }];
    });
  }

  private formatContext(context: AgentContext): string {
    const related = context.repositoryContext?.relatedFiles?.map((file) =>
      `\nFile: ${file.path}\n\`\`\`\n${file.content}\n\`\`\``,
    ).join('\n') ?? '';
    if (context.contextLevel === 'diff') return `File: ${context.relativePath}\nContext level: diff\n\`\`\`diff\n${context.diff ?? context.content}\n\`\`\``;
    return `File: ${context.relativePath}\nContext level: ${context.contextLevel ?? 'file'}\nNew file content:\n\`\`\`\n${context.content}\n\`\`\`\nOld file content:\n\`\`\`\n${context.oldContent ?? ''}\n\`\`\`\nDiff:\n\`\`\`diff\n${context.diff ?? ''}\n\`\`\`${related}`;
  }

  private formatMethod(method: ReviewMethod): string {
    return `ID: ${method.id} (v${method.version})\nCategory: ${method.category}\nLanguages: ${method.languages.join(', ')}\nSteps:\n${method.steps.map((step) => `- ${step}`).join('\n')}\nRequired evidence:\n${method.requiredEvidence.map((item) => `- ${item}`).join('\n')}\nFalse positives:\n${method.falsePositives.map((item) => `- ${item}`).join('\n')}\nSource: ${method.source.title} (${method.source.url})`;
  }

  private errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}

export default ReviewBaselineService;
