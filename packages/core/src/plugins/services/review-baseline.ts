import { renderContext, traceContext } from '../../context/document.js';
import { Context, Service } from 'cordis';
import { assertCompleteReviewResponse, reviewRetryPrompt, reviewRetryTokens } from './review-response.js';
import type { LLMResponse } from '../../types/index.js';
import { FindingCategory, type ReviewFinding } from '../../types/index.js';
import type { AgentContext, LLMCallMetrics } from '../../types/agent.js';
import type { GitDiffInfo } from './git.js';
import type { ResolvedHarness } from '../../types/harness.js';
import type { ReviewMethod } from '../../method-memory/catalog.v1.js';
import type { WorkflowResult } from '../../types/workflow.js';
import { reviewWithProgress, type FileReviewOptions } from './review-progress.js';
import type {} from './context-provider.js';
import type {} from './review-aggregator.js';
import type {} from './review-workflow.js';
import type {} from './method-memory.js';
import type {} from './llm.js';

export type ReviewBaselineVariant =
  | 'single-model'
  | 'four-generic-calls';

export interface BaselineRunResult {
  variant: ReviewBaselineVariant;
  repositoryPath: string;
  baseCommit: string;
  headCommit?: string;
  contextPolicy: string;
  harness?: ResolvedHarness;
  promptVersion: string;
  methodCatalogVersion: string;
  findings: ReviewFinding[];
  workflow?: Array<{ path: string; result: WorkflowResult }>;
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


function parseModelFindings(response: string): ModelFinding[] {
  const match = response.match(/\{[\s\S]*\}/);
  if (!match) {
    const preview = response.trim().replace(/\s+/g, ' ').slice(0, 160);
    throw new Error(preview
      ? `Model response is missing a JSON object (preview: ${preview})`
      : 'Model response content is empty');
  }
  const parsed = JSON.parse(match[0]) as { findings?: ModelFinding[] };
  if (!Array.isArray(parsed.findings)) throw new Error('Model response findings must be an array');
  return parsed.findings;
}

function validConfidence(value: number | undefined): boolean {
  return Number.isFinite(value) && (value ?? -1) >= 0 && (value ?? 2) <= 1;
}

function validModelFinding(
  finding: ModelFinding,
  methods: Map<string, ReviewMethod>,
  requiredCategory?: FindingCategory,
): boolean {
  if (!finding || typeof finding.message !== 'string' || !Number.isInteger(finding.line) || finding.line < 1) return false;
  if (!['critical', 'error', 'warning', 'info'].includes(finding.severity)) return false;
  if (!Object.values(FindingCategory).includes(finding.category)) return false;
  if (requiredCategory && finding.category !== requiredCategory) return false;
  const method = finding.methodId ? methods.get(finding.methodId) : undefined;
  if (methods.size && (!method || method.category !== finding.category)) return false;
  if (!validConfidence(finding.confidence)) return false;
  return true;
}

const PROMPT_VERSIONS: Record<ReviewBaselineVariant, string> = {
  'single-model': 'single-model-all-categories.v4',
  'four-generic-calls': 'four-generic-category-calls.v4',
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
    reviewWorkflow: { required: true },
    methodMemory: { required: true },
  };

  constructor(ctx: Context, config: Record<string, never> = {}) {
    super(ctx, config);
  }

  async run(diff: GitDiffInfo, variant: ReviewBaselineVariant, options: FileReviewOptions = {}): Promise<BaselineRunResult> {
    const startedAt = Date.now();
    const findings: ReviewFinding[] = [];
    const workflow: Array<{ path: string; result: WorkflowResult }> = [];
    const calls: LLMCallMetrics[] = [];
    const errors: BaselineRunResult['errors'] = [];
    const run = await this.ctx.contextProvider.bindReview();
    const harness = run.snapshot;
    try {

    await reviewWithProgress(diff.files, (change) => change.path, async (change) => {
      const fileErrors: BaselineRunResult['errors'] = [];
      try {
        const context = await this.ctx.contextProvider.createFileContext(change, diff, run);
        const candidates: ReviewFinding[] = [];
        const categories = variant.startsWith('single-model') ? [undefined] : Object.values(FindingCategory);
        for (const category of categories) {
          const result = await this.reviewContext(context, variant, category);
          calls.push(...result.calls);
          candidates.push(...result.findings);
          fileErrors.push(...result.errors);
        }
        const result = this.ctx.reviewWorkflow.run(context, candidates);
        workflow.push({ path: change.path, result });
        findings.push(...result.findings);
      } catch (error) {
        fileErrors.push({ path: change.path, error: this.errorText(error) });
      }
      errors.push(...fileErrors);
      return fileErrors.length > 0;
    }, (failed) => failed, options);

    const aggregated = this.ctx.reviewAggregator.aggregate(findings);
    const allCostsAvailable = calls.length > 0 && calls.every((call) => call.estimatedCostUsd !== undefined);
    const allUsageAvailable = calls.length > 0 && calls.every((call) => call.totalTokens !== undefined);
    return {
      variant,
      repositoryPath: diff.repositoryPath,
      baseCommit: diff.baseCommit,
      headCommit: diff.headCommit,
      contextPolicy: harness.context.id,
      harness,
      promptVersion: PROMPT_VERSIONS[variant],
      methodCatalogVersion: this.ctx.methodMemory.version,
      findings: aggregated,
      workflow: workflow.sort((left, right) => left.path.localeCompare(right.path)),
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
    } finally { run.release(); }
  }

  private async reviewContext(
    context: AgentContext,
    variant: ReviewBaselineVariant,
    category?: FindingCategory,
  ): Promise<{ findings: ReviewFinding[]; calls: LLMCallMetrics[]; errors: BaselineRunResult['errors'] }> {
    const calls: LLMCallMetrics[] = [];
    let lastError: unknown;
    const methodMemory = this.ctx.methodMemory;
    const memory = category
      ? methodMemory.findApplicable(context, category)
      : methodMemory.findAllApplicable(context);
    const methods = memory.methods;
    const methodCatalogVersion = memory.catalogVersion;
    const methodsAvailable = methods.length > 0;
    const methodGuidance = methodsAvailable
      ? 'Use the supplied review methods as procedures, not conclusions. Every finding must cite one supplied methodId.'
      : 'Use general code review reasoning without a method library. Do not cite or invent method IDs.';
    const isSingleModel = variant.startsWith('single-model');
    const system = isSingleModel
      ? `Review the code change across four categories: Code Defect, Security Vulnerability, Maintainability and Readability, and Performance. ${methodGuidance} Return only actionable findings supported by code evidence. Do not force findings.`
      : `Review only the ${category} category. ${methodGuidance} Apply general code review reasoning without an additional specialist persona. Return only actionable findings supported by code evidence. Do not force findings.`;
    const contextInput = renderContext(context);
    const methodSection = methodsAvailable
      ? `Method catalog version: ${methodCatalogVersion}\nApplicable methods:\n${methods.map((method) => this.formatMethod(method)).join('\n\n')}\n\n`
      : '';
    const methodIdRule = methodsAvailable ? 'Every finding must cite a supplied methodId. ' : '';
    const prompt = `${methodSection}Return JSON only with shape {"findings":[{"methodId":"optional; cite a supplied ID only when the method library is provided","category":"Code Defect|Security Vulnerability|Maintainability and Readability|Performance","type":"subtype","severity":"critical|error|warning|info","message":"...","description":"...","line":1,"endLine":1,"evidence":"verbatim code","suggestion":"...","confidence":0.0}]}. ${methodIdRule}Evidence must occur in supplied changed code, and line must point to a changed line in the original source ranges of the review target. For deleted files use base-side lines. Omit displayed line-number prefixes from evidence. Return {"findings":[]} when there are no findings.\n\n${category ? `Required category: ${category}\n\n` : ''}${contextInput}`;

    const contextTrace = traceContext(context);
    let previousResponse: LLMResponse | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const callStartedAt = Date.now();
      const requestPrompt = attempt === 0
        ? prompt
        : reviewRetryPrompt(prompt, previousResponse);
      let response;
      try {
        response = await this.ctx.llm.askDetailed(requestPrompt, system, {
          responseFormat: { type: 'json_object' },
          ...(attempt > 0 && reviewRetryTokens(previousResponse, this.ctx.llm.experimentSettings?.maxTokens)
            ? { maxTokens: reviewRetryTokens(previousResponse, this.ctx.llm.experimentSettings?.maxTokens) } : {}),
        });
      } catch (error) {
        calls.push({
          context: contextTrace,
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
        context: contextTrace,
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
        previousResponse = response;
        assertCompleteReviewResponse(response);
        return {
          findings: this.parseFindings(response.content, context, methods, category, methodCatalogVersion),
          calls,
          errors: [],
        };
      } catch (error) {
        lastError = error;
        this.ctx.logger('review-response').warn('审查响应无效', { file: context.relativePath, variant, category, attempt: attempt + 1, finishReason: response.finishReason, contentLength: response.content.length, reasoningLength: response.reasoningContentLength, error: this.errorText(error) });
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
    const methodById = new Map(methods.map((method) => [method.id, method]));
    return parseModelFindings(response).flatMap((finding) => {
      if (!validModelFinding(finding, methodById, requiredCategory)) return [];
      const method = finding.methodId ? methodById.get(finding.methodId) : undefined;
      const evidence = typeof finding.evidence === 'string' ? finding.evidence : '';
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

  private formatMethod(method: ReviewMethod): string {
    return `ID: ${method.id} (v${method.version})\nCategory: ${method.category}\nLanguages: ${method.languages.join(', ')}\nSteps:\n${method.steps.map((step) => `- ${step}`).join('\n')}\nRequired evidence:\n${method.requiredEvidence.map((item) => `- ${item}`).join('\n')}\nFalse positives:\n${method.falsePositives.map((item) => `- ${item}`).join('\n')}\nSource: ${method.source.title} (${method.source.url})`;
  }

  private errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}

export default ReviewBaselineService;
