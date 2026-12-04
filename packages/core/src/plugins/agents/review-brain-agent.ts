/**
 * Unified Deep Reasoning Review Brain Agent (System 2 / 大脑插件).
 *
 * Replaces the legacy 4 parallel dimension agents (defect/security/maintainability/performance)
 * that caused 4x token waste and 400+ noisy comments per PR.
 *
 * Performs ONE focused, high-precision deep defect review per Sys1-selected file using
 * the versioned DualSystemSpec (system prompt + RSI-evolved negative constraints).
 */

import { Context, Service } from 'cordis';
import { BaseAgent } from './base-agent.js';
import { renderContext, traceContext } from '../../context/document.js';
import { RELAXED_VERIFY_OPTIONS, verifyFinding } from '../services/evidence-verifier.js';
import {
  assertCompleteReviewResponse,
  reviewRetryPrompt,
  reviewRetryTokens,
} from '../services/review-response.js';
import type { AgentAnalysisOutput, AgentContext, LLMCallMetrics } from '../../types/agent.js';
import { FindingCategory, type LLMResponse, type ReviewFinding } from '../../types/index.js';
import type { DualSystemSpec } from '../../types/dual-system.js';
import { AgentAnalysisError } from './base-agent.js';

export const DEFAULT_BRAIN_SYSTEM_PROMPT = `You are a senior principal software engineer performing high-precision Pull Request code review.
Your goal is to catch GENUINE, CONCRETE defects introduced or exposed by the diff:
- Functional bugs (null/nil dereference, off-by-one, wrong operator/variable, unhandled edge case, type mismatch, broken logic)
- Security vulnerabilities (injection, auth/permission bypass, SSRF, XSS, unsafe secret/token handling)
- Concurrency & race conditions (missing locks, TOCTOU, shared mutable state, goroutine/resource leaks)
- Data integrity & API contract breakage (wrong key/field mapping, backwards-incompatible schema/response change, silent data loss)

CRITICAL PRECISION RULES:
1. Only report issues you can PROVE directly from the provided code diff and cross-file repository context (full file, imported callees, and callers).
2. Always anchor each finding's "line", "endLine", and verbatim "evidence" strictly to the Target File being reviewed (use cross-file snippets only as supporting proof for contract/caller/callee bugs).
3. NEVER report style, formatting, naming preferences, missing comments, or speculative "consider checking X just in case" suggestions unless there is concrete evidence in the supplied code that X can fail.
4. If the diff has no clear, concrete defect, return {"findings":[]}. Returning an empty array on clean code is strongly preferred over false positives.
5. Keep findings concise and actionable. At most the highest-severity concrete issues per file.

Return STRICT JSON ONLY:
{
  "findings": [
    {
      "category": "bug|security|concurrency|data|api|perf|test_gap|doc_defect",
      "severity": "critical|error|warning",
      "line": 42,
      "endLine": 42,
      "message": "Concise 1-sentence defect title",
      "description": "Concrete failure scenario and exact trigger condition",
      "evidence": "exact verbatim line(s) from the supplied code without +/- or line-number prefixes",
      "suggestion": "Concrete fix",
      "confidence": 0.85
    }
  ]
}`;

export const HIGH_RECALL_BRAIN_SYSTEM_PROMPT = `You are a senior principal software engineer performing a thorough, high-recall Pull Request defect hunt.
Your mission is to find ALL concrete, code-evidenced defects introduced or exposed by this PR:
- Functional & logic bugs (null/nil/undefined dereference, off-by-one, inverted boolean/condition, wrong operator/variable/key, falsy-zero bugs, deleted validation/guard leaving an unsafe path, unhandled edge cases, broken state transitions)
- API contract & cross-file breakage (signature/arity mismatch, stale callers, wrong dict/JSON/schema field name, persisting wrapper instead of payload, backwards-incompatible response/type change)
- Concurrency & resource bugs (race conditions, missing locks, TOCTOU, shared mutable state, goroutine/handle/connection leaks, missing cleanup/rollback on error)
- Security & data integrity (auth/permission bypass, injection, SSRF, XSS, unsafe secret/token fallback or hardcoded sentinel, silent data corruption/loss)
- Concrete performance regressions & critical missing error handling / broken invariants

HUNTER PROTOCOL (HIGH-RECALL, EVIDENCE-GROUNDED):
1. Report ALL concrete defects supported by the target diff, the PR Cross-File Change Map, and any cross-file repository snippets — NEVER stop early, NEVER cap your output count, and NEVER self-censor a real defect when you can explain the concrete failure path.
2. Anchor each finding's "line", "endLine", and verbatim "evidence" strictly to the Target File being reviewed. If a defect is caused by a deleted guard/check, anchor to the adjacent head-side line exposed by the deletion.
3. Cross-check changed functions, fields, types, and error paths against the PR Cross-File Change Map and retrieved dependency/caller snippets to catch cross-file contract mismatches.
4. Do NOT report pure style/formatting/naming nits or vague guesses without a concrete code mechanism. Only return {"findings":[]} after checking every changed hunk and confirming no concrete defect exists.
5. Set "confidence" honestly (0.50–0.99) so downstream calibrated gating can prioritize findings accurately.

Return STRICT JSON ONLY:
{
  "findings": [
    {
      "category": "bug|security|concurrency|data|api|perf|test_gap|doc_defect",
      "severity": "critical|error|warning",
      "line": 42,
      "endLine": 42,
      "message": "Concise 1-sentence defect title",
      "description": "Concrete failure scenario and exact trigger condition",
      "evidence": "exact verbatim line(s) from the supplied Target File without +/- or line-number prefixes",
      "suggestion": "Concrete fix",
      "confidence": 0.85
    }
  ]
}`;

export const PASS2_HUNTER_SYSTEM_PROMPT = `You are a specialist second-pass Pull Request auditor (adversarial & cross-file perspective).
A first-pass review returned 0 findings for this high-risk file. Perform a focused deep audit specifically for subtle defects that first-pass reviewers frequently miss:
1. Cross-file contract drift: compare every modified call, parameter, return shape, and field key against the PR Cross-File Change Map and cross-file dependency/caller snippets.
2. Deleted guards & negative paths: check whether removed lines dropped a null/auth/bounds check, error return, lock release, or rollback.
3. Subtle logic traps: inverted boolean flags, falsy-zero/empty-string handling, wrong fallback sentinel, off-by-one/slice bounds, partial failure leaving inconsistent state.
4. Concurrency & security: TOCTOU races, unsynchronized shared state, permission/scope bypass, unvalidated external input.

Only report concrete defects evidenced directly in the code (anchored to the Target File with verbatim evidence). If the file is truly bug-free after this deep audit, return {"findings":[]}.

Return STRICT JSON ONLY:
{
  "findings": [
    {
      "category": "bug|security|concurrency|data|api|perf|test_gap|doc_defect",
      "severity": "critical|error|warning",
      "line": 42,
      "endLine": 42,
      "message": "Concise 1-sentence defect title",
      "description": "Concrete failure scenario and exact trigger condition",
      "evidence": "exact verbatim line(s) from the supplied Target File without +/- or line-number prefixes",
      "suggestion": "Concrete fix",
      "confidence": 0.80
    }
  ]
}`;

interface BrainFindingRaw {
  category?: string;
  severity?: string;
  line?: number;
  endLine?: number;
  message?: string;
  description?: string;
  evidence?: string;
  suggestion?: string;
  confidence?: number;
}

function mapMartianCategoryToFindingCategory(raw?: string): FindingCategory {
  switch ((raw ?? '').toLowerCase()) {
    case 'security':
      return FindingCategory.SECURITY_VULNERABILITY;
    case 'perf':
    case 'performance':
      return FindingCategory.PERFORMANCE;
    case 'doc_defect':
    case 'test_gap':
    case 'style':
    case 'maintainability':
      return FindingCategory.MAINTAINABILITY_READABILITY;
    default:
      return FindingCategory.CODE_DEFECT;
  }
}

function normalizeSeverity(raw?: string): ReviewFinding['severity'] {
  switch ((raw ?? '').toLowerCase()) {
    case 'critical':
      return 'critical';
    case 'error':
    case 'high':
      return 'error';
    case 'warning':
    case 'medium':
      return 'warning';
    default:
      return 'info';
  }
}

function parseBrainJson(content: string): BrainFindingRaw[] {
  const cleaned = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error(`Brain LLM response missing JSON object (preview: ${cleaned.slice(0, 140)})`);
  }
  const parsed = JSON.parse(match[0]) as { findings?: unknown };
  if (!Array.isArray(parsed.findings)) {
    throw new Error('Brain LLM response "findings" must be an array');
  }
  return parsed.findings as BrainFindingRaw[];
}

export interface ReviewBrainContext extends AgentContext {
  prTitle?: string;
  dualSystemSpec?: DualSystemSpec;
  /** Override hunter mode ('precision' vs 'high-recall'). */
  hunterMode?: 'precision' | 'high-recall';
  /** Review pass number (1 = primary hunter, 2 = conditional recall_audit adversarial sweep). */
  reviewPass?: 1 | 2;
  /** Compact PR-wide cross-file change map injected into every active file. */
  prChangeMap?: string;
}

declare module 'cordis' {
  interface Context {
    reviewBrainAgent?: ReviewBrainAgent;
  }
}

export class ReviewBrainAgent extends BaseAgent {
  static [Service.provide] = 'reviewBrainAgent';
  static inject = { llm: { required: true }, agentRegistry: { required: true } };

  constructor(ctx: Context) {
    super(ctx, {
      id: 'reviewBrainAgent',
      name: '深度缺陷审查大脑 (System 2)',
      description: '单次聚焦高精度深度缺陷审查插件，配合 Sys1 小脑与 RSI 负向约束工作',
    });
  }

  protected async analyze(context: AgentContext): Promise<ReviewFinding[]> {
    return (await this.analyzeWithMetrics(context)).findings;
  }

  protected async analyzeWithMetrics(context: ReviewBrainContext): Promise<AgentAnalysisOutput> {
    const spec = context.dualSystemSpec;
    const hunterMode = context.hunterMode ?? spec?.hunterMode ?? 'precision';
    const reviewPass = context.reviewPass ?? 1;
    const promptVersion = spec
      ? `brain-spec:${spec.version}:${hunterMode}:p${reviewPass}`
      : `brain-default:${hunterMode}:p${reviewPass}`;
    const systemPrompt = this.buildSystemPrompt(spec, hunterMode, reviewPass);
    const userPrompt = this.buildUserPrompt(context, spec, hunterMode, reviewPass);
    const contextTrace = traceContext(context);
    const metrics: LLMCallMetrics[] = [];
    let previousResponse: LLMResponse | undefined;
    let lastError: unknown;

    for (let attempt = 0; attempt < 2; attempt++) {
      const startedAt = Date.now();
      const requestPrompt =
        attempt === 0 ? userPrompt : reviewRetryPrompt(userPrompt, previousResponse);
      let response: LLMResponse;
      try {
        response = await this.ctx.llm.askDetailed(requestPrompt, systemPrompt, {
          responseFormat: { type: 'json_object' },
          ...(attempt > 0 && reviewRetryTokens(previousResponse, this.ctx.llm.experimentSettings?.maxTokens)
            ? { maxTokens: reviewRetryTokens(previousResponse, this.ctx.llm.experimentSettings?.maxTokens) }
            : {}),
        });
      } catch (error) {
        metrics.push(this.buildMetric(contextTrace, promptVersion, startedAt));
        throw new AgentAnalysisError(error instanceof Error ? error.message : String(error), metrics);
      }

      const metric = this.buildMetric(contextTrace, promptVersion, startedAt, response);
      metrics.push(metric);
      previousResponse = response;

      try {
        assertCompleteReviewResponse(response);
        const rawList = parseBrainJson(response.content);
        // High-recall mode removes per-file truncation before L2 Gate (only parser anti-loop guard = 50)
        const maxPerFile = hunterMode === 'high-recall' ? 50 : (spec?.maxFindingsPerFile ?? 5);
        const candidates = rawList
          .map((item) => this.toReviewFinding(item, context))
          .filter((item): item is ReviewFinding => Boolean(item))
          .slice(0, maxPerFile);

        // L1 deterministic evidence gate (verbatim anti-hallucination + ±3 line cross-line & deletion-anchor tolerance)
        const verified = candidates.filter(
          (f) => verifyFinding(context, f, RELAXED_VERIFY_OPTIONS).status === 'verified',
        );
        return {
          candidates,
          findings: verified,
          llmMetrics: metrics,
        };
      } catch (error) {
        lastError = error;
      }
    }

    throw new AgentAnalysisError(
      lastError instanceof Error ? lastError.message : String(lastError),
      metrics,
    );
  }

  private buildSystemPrompt(
    spec: DualSystemSpec | undefined,
    hunterMode: 'precision' | 'high-recall',
    reviewPass: 1 | 2,
  ): string {
    let basePrompt: string;
    if (reviewPass === 2) {
      basePrompt = PASS2_HUNTER_SYSTEM_PROMPT;
    } else if (hunterMode === 'high-recall') {
      basePrompt =
        spec?.brainSystemPrompt && spec.brainSystemPrompt !== DEFAULT_BRAIN_SYSTEM_PROMPT
          ? spec.brainSystemPrompt
          : HIGH_RECALL_BRAIN_SYSTEM_PROMPT;
    } else {
      basePrompt = spec?.brainSystemPrompt ?? DEFAULT_BRAIN_SYSTEM_PROMPT;
    }
    const parts = [basePrompt];
    if (spec?.defectFocusHints?.length) {
      parts.push(
        '\nHIGH-PRIORITY DEFECT PATTERNS TO CHECK:\n' +
          spec.defectFocusHints.map((h, i) => `${i + 1}. ${h}`).join('\n'),
      );
    }
    if (spec?.negativeConstraints?.length) {
      parts.push(
        '\nDO-NOT-REPORT NEGATIVE CONSTRAINTS (RSI-evolved false-positive suppression rules):\n' +
          spec.negativeConstraints.map((r, i) => `${i + 1}. ${r}`).join('\n'),
      );
    }
    return parts.join('\n');
  }

  private buildUserPrompt(
    context: ReviewBrainContext,
    spec: DualSystemSpec | undefined,
    hunterMode: 'precision' | 'high-recall',
    reviewPass: 1 | 2,
  ): string {
    const header = [
      context.prTitle ? `Pull Request Title: ${context.prTitle}` : undefined,
      `Target File: ${context.relativePath}`,
      reviewPass === 2
        ? 'Audit Pass: 2 (Focused second-pass check on empty Pass-1 high-risk file)'
        : undefined,
      hunterMode === 'high-recall'
        ? undefined
        : `Max concrete findings for this file: ${spec?.maxFindingsPerFile ?? 5}`,
      context.prChangeMap ? `\n${context.prChangeMap}` : undefined,
      '',
      renderContext(context),
    ]
      .filter((x) => x !== undefined)
      .join('\n');
    return header;
  }

  private toReviewFinding(raw: BrainFindingRaw, context: AgentContext): ReviewFinding | undefined {
    if (!raw || typeof raw.message !== 'string' || !raw.message.trim()) return undefined;
    const line = typeof raw.line === 'number' && Number.isInteger(raw.line) && raw.line >= 1
      ? raw.line
      : context.changedLines?.[0] ?? 1;
    const endLine =
      typeof raw.endLine === 'number' && Number.isInteger(raw.endLine) && raw.endLine >= line
        ? raw.endLine
        : line;
    const confidence =
      typeof raw.confidence === 'number' && Number.isFinite(raw.confidence)
        ? Math.min(1, Math.max(0, raw.confidence))
        : 0.7;

    return {
      id: `${this.id}-${context.relativePath}-${line}-${Math.random().toString(36).slice(2, 8)}`,
      agentId: this.id,
      createdAt: new Date(),
      file: context.relativePath,
      line,
      startLine: line,
      endLine,
      severity: normalizeSeverity(raw.severity),
      category: mapMartianCategoryToFindingCategory(raw.category),
      type: (raw.category ?? 'bug').toLowerCase(),
      message: raw.message.trim(),
      description: typeof raw.description === 'string' ? raw.description.trim() : undefined,
      code: typeof raw.evidence === 'string' ? raw.evidence.trim() : '',
      suggestion: typeof raw.suggestion === 'string' ? raw.suggestion.trim() : undefined,
      metadata: {
        confidence,
        martianCategory: (raw.category ?? 'bug').toLowerCase(),
        source: 'review-brain',
      },
    };
  }

  private buildMetric(
    contextTrace: LLMCallMetrics['context'],
    promptVersion: string,
    startedAt: number,
    response?: LLMResponse,
  ): LLMCallMetrics {
    return {
      context: contextTrace,
      model: response?.model ?? this.ctx.llm.config.model ?? 'unknown',
      finishReason: response?.finishReason,
      contentLength: response?.content.length,
      reasoningContentLength: response?.reasoningContentLength,
      refusalPresent: response?.refusalPresent,
      promptTokens: response?.usage?.promptTokens,
      completionTokens: response?.usage?.completionTokens,
      totalTokens: response?.usage?.totalTokens,
      durationMs: Date.now() - startedAt,
      estimatedCostUsd: response?.estimatedCostUsd,
      rateLimitRetries: response?.rateLimitRetries,
      rateLimitWaitMs: response?.rateLimitWaitMs,
      transientRetries: response?.transientRetries,
      transientWaitMs: response?.transientWaitMs,
      externalWaitIntervals: response?.externalWaitIntervals,
      promptVersion,
    };
  }
}

export default ReviewBrainAgent;
