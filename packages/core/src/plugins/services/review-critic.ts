/**
 * V4 Stage-3 PR-Level Adversarial Skeptical Critic Service (Cordis Plugin).
 *
 * Collects all L1-verified candidates across the PR, enriches each with:
 *   1. Target-file local code window (±25 lines)
 *   2. Expanded 1-Hop deterministic cross-file evidence (same-PR siblings, base classes, callees, callers)
 *
 * Then executes AT MOST ONE batched Skeptical Falsification LLM call per PR (0 calls when L1 = 0)
 * to falsify false positives, suppress test-fixture nitpicks, merge PR-wide duplicates, and
 * output calibrated `criticConfidence` scores for Progressive 3-Tier Disclosure.
 */

import { Context, Service } from 'cordis';
import { extractLocalDiffHunk } from '../../context/ttt-task-builder.js';
import type { ReviewFinding } from '../../types/index.js';
import type { CriticDecision, CriticTier, CriticVerdict } from '../../types/dual-system.js';
import type { GitDiffInfo } from './git.js';
import type { SymbolEvidenceItem } from './repo-context-retriever.js';
import {
  assertCompleteReviewResponse,
  reviewRetryPrompt,
  reviewRetryTokens,
} from './review-response.js';
import type {} from './llm.js';
import type {} from './critic-llm.js';
import type {} from './repo-context-retriever.js';

const TEST_FILE_RE = /(?:_test\.|\.test\.|\.spec\.|(?:^|\/)tests?\/|(?:^|\/)specs?\/)/i;

export const SKEPTICAL_CRITIC_SYSTEM_PROMPT = `You are a skeptical principal staff engineer acting as the FINAL adversarial gatekeeper for Pull Request review findings.
Your default stance is GUILTY OF BEING A FALSE POSITIVE UNTIL PROVEN GUILTY: assume each candidate finding is wrong, speculative, or low-value unless concrete code evidence proves a real failure path.

For EACH numbered candidate [#0, #1, ...], attempt to FALSIFY it using the supplied local code window and 1-Hop cross-file evidence.

HARD VETO (REJECT) RULES — mark verdict="reject" (or "duplicate") immediately if ANY holds:
1. Upstream Guard Veto: The local code, caller, or callee already checks for null/nil/bounds/auth/permission, making the alleged crash unreachable.
2. Speculative Defensive Advice Veto: Suggests "consider adding try/catch / check for null / handle Unicode just in case" without concrete evidence in the diff or 1-Hop context that the failure input actually occurs.
3. Framework/Language Misreading Veto: Misunderstands standard framework/language semantics (e.g., Rails/Django/Spring/React/Go/TS invariants, scoping, or lifecycle guarantees).
4. Test Fixture Nitpick Veto: Finding is inside a [TEST FILE] and complains about style, naming, missing test coverage, loose assertions, hardcoded test data, or defensive hardening that neither causes a compile/syntax error nor creates a silent false-green test assertion.
5. Internal Compatibility Speculation Veto: Purely internal refactor with no external API/persistence boundary affected, yet complains about hypothetical backwards compatibility.
6. Same-Cause Duplicate Merge: Two or more candidates describe the exact same underlying bug from different angles (e.g., caller + callee, or two lines in the same flow). Keep the single clearest/best-evidenced one and mark the others verdict="duplicate" with "mergedIntoIndex": <kept_index>.
7. Design Trade-off & Extreme Edge-Case Veto: Finding complains about an explicit intentional design trade-off (e.g., bounded retry limits, fallback defaults on invalid config) or a contrived/extreme hypothetical input (e.g., rare locale-specific Unicode edge cases) without concrete evidence of real production impact.

CONFIRM REQUIREMENT:
Only mark verdict="confirm" if you can state a concrete, reproducible trigger path (specific input or execution sequence + inevitable failure mechanism) grounded in the supplied code.

CONFIDENCE CALIBRATION:
Assign calibrated confidence in [0.0, 1.0] strictly by severity & proof:
- 0.85–0.99: Undeniable runtime crash, data corruption/loss, security/auth bypass, or completely broken core feature with exact code proof.
- 0.66–0.84: Solid functional bug with clear failure path and no contradicting guard.
- 0.30–0.65: Minor UI/DOM nesting nits, minor formatting/truncation length offsets, missing test coverage, or gray-zone uncertainty (HARD CAP <= 0.65 for minor UI/truncation/test nits even if technically true).
- 0.00–0.29: False positive, already guarded, intentional design trade-off, speculative nitpick, or test-fixture noise.

Return STRICT JSON ONLY covering EVERY candidate index:
{
  "decisions": [
    {
      "index": 0,
      "verdict": "confirm|reject|duplicate",
      "confidence": 0.85,
      "reason": "Concise 1-sentence justification citing exact code evidence",
      "triggerPath": "Specific input/state -> failure (required when verdict=confirm, else empty string)",
      "mergedIntoIndex": null
    }
  ]
}`;

export const DEFAULT_MAX_CANDIDATES_PER_BATCH = 4;

export interface ReviewCriticOptions {
  prTitle: string;
  diff: GitDiffInfo;
  candidates: readonly ReviewFinding[];
  repoBarePath?: string;
  prHeadRef?: string;
  confirmThreshold?: number;
  warningThreshold?: number;
  watchlistThreshold?: number;
  maxCandidatesPerBatch?: number;
}

export interface ReviewCriticOutput {
  inlineFindings: ReviewFinding[];
  watchlistFindings: ReviewFinding[];
  rejectedFindings: ReviewFinding[];
  decisions: CriticDecision[];
  criticTokens: number;
  criticCalls: number;
  externalWaitIntervals: Array<[number, number]>;
  errors: string[];
}

interface RawCriticDecision {
  index?: number;
  verdict?: string;
  confidence?: number;
  reason?: string;
  triggerPath?: string;
  mergedIntoIndex?: number | null;
}

function parseCriticJson(content: string): RawCriticDecision[] {
  const cleaned = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error(`Critic LLM response missing JSON object (preview: ${cleaned.slice(0, 140)})`);
  }
  const parsed = JSON.parse(match[0]) as { decisions?: unknown };
  if (!Array.isArray(parsed.decisions)) {
    throw new Error('Critic LLM response "decisions" must be an array');
  }
  return parsed.decisions as RawCriticDecision[];
}

declare module 'cordis' {
  interface Context {
    reviewCritic?: ReviewCriticService;
  }
}

export class ReviewCriticService extends Service {
  static [Service.provide] = 'reviewCritic';
  static inject = {
    llm: { required: true },
    criticLlm: { required: false },
    repoContextRetriever: { required: false },
  };

  constructor(ctx: Context) {
    super(ctx, {});
  }

  async critiquePrCandidates(options: ReviewCriticOptions): Promise<ReviewCriticOutput> {
    const {
      prTitle,
      diff,
      candidates,
      repoBarePath,
      prHeadRef,
      confirmThreshold = 0.5,
      warningThreshold = confirmThreshold,
      watchlistThreshold = 0.3,
      maxCandidatesPerBatch = DEFAULT_MAX_CANDIDATES_PER_BATCH,
    } = options;

    if (candidates.length === 0) {
      return {
        inlineFindings: [],
        watchlistFindings: [],
        rejectedFindings: [],
        decisions: [],
        criticTokens: 0,
        criticCalls: 0,
        externalWaitIntervals: [],
        errors: [],
      };
    }

    if (maxCandidatesPerBatch > 0 && candidates.length > maxCandidatesPerBatch) {
      const merged: ReviewCriticOutput = {
        inlineFindings: [],
        watchlistFindings: [],
        rejectedFindings: [],
        decisions: [],
        criticTokens: 0,
        criticCalls: 0,
        externalWaitIntervals: [],
        errors: [],
      };
      for (let i = 0; i < candidates.length; i += maxCandidatesPerBatch) {
        const chunk = await this.critiquePrCandidates({
          ...options,
          candidates: candidates.slice(i, i + maxCandidatesPerBatch),
          maxCandidatesPerBatch,
        });
        merged.inlineFindings.push(...chunk.inlineFindings);
        merged.watchlistFindings.push(...chunk.watchlistFindings);
        merged.rejectedFindings.push(...chunk.rejectedFindings);
        merged.decisions.push(...chunk.decisions);
        merged.criticTokens += chunk.criticTokens;
        merged.criticCalls += chunk.criticCalls;
        merged.externalWaitIntervals.push(...chunk.externalWaitIntervals);
        merged.errors.push(...chunk.errors);
      }
      return merged;
    }

    const fileByPath = new Map(diff.files.map((f) => [f.path, f]));
    const evidenceBundle = await Promise.all(
      candidates.map(async (finding, idx) => {
        const line = finding.line ?? finding.startLine ?? 1;
        const isTestFile = TEST_FILE_RE.test(finding.file);
        let localWindow: string | undefined;
        let crossEvidence: SymbolEvidenceItem[] = [];

        if (this.ctx.repoContextRetriever) {
          if (repoBarePath && prHeadRef) {
            localWindow = await this.ctx.repoContextRetriever.readLocalCodeWindow(
              repoBarePath,
              prHeadRef,
              finding.file,
              line,
              25,
            );
          }
          crossEvidence = await this.ctx.repoContextRetriever.lookupSymbolEvidence({
            finding,
            diff,
            repoBarePath,
            prHeadRef,
            maxItems: 4,
            windowRadius: 18,
            maxExcerptChars: 1400,
          });
        }
        if (!localWindow) {
          localWindow = extractLocalDiffHunk(fileByPath.get(finding.file), line, 1200);
        }
        return { idx, finding, line, isTestFile, localWindow, crossEvidence };
      }),
    );

    const blocks = evidenceBundle.map(({ idx, finding, line, isTestFile, localWindow, crossEvidence }) => {
      const testTag = isTestFile ? ' [TEST FILE]' : '';
      const parts = [
        `[#${idx}] File: ${finding.file}${testTag} | Line: ${line} | Severity: ${finding.severity} | Category: ${finding.type}`,
        `Message: ${finding.message}`,
      ];
      if (finding.description) parts.push(`Description: ${finding.description.slice(0, 500)}`);
      if (finding.code) parts.push(`Cited Code: ${finding.code.slice(0, 260)}`);
      if (localWindow) parts.push(`Local Context (±25 lines):\n${localWindow.slice(0, 2200)}`);
      if (crossEvidence.length > 0) {
        const evText = crossEvidence
          .map(
            (e, eIdx) =>
              `  (${eIdx + 1}) [${e.kind}] ${e.filePath}:${e.startLine}-${e.endLine} (symbol \`${e.symbol}\`)\n${e.excerpt}`,
          )
          .join('\n');
        parts.push(`1-Hop Cross-File Evidence:\n${evText}`);
      }
      return parts.join('\n');
    });

    const userPrompt = [
      `Pull Request Title: ${prTitle}`,
      `Total L1 Candidates to Critique: ${candidates.length}`,
      'Evaluate EVERY candidate [#0 .. #' + (candidates.length - 1) + '] skeptically and return JSON only.',
      '',
      blocks.join('\n\n' + '-'.repeat(60) + '\n\n'),
    ].join('\n');

    let criticTokens = 0;
    let criticCalls = 0;
    const externalWaitIntervals: Array<[number, number]> = [];
    const errors: string[] = [];
    let rawDecisions: RawCriticDecision[] | undefined;
    let previousResponse: Awaited<ReturnType<typeof this.ctx.llm.askDetailed>> | undefined;
    let lastError: unknown;

    const llmClient = this.ctx.criticLlm?.client ?? this.ctx.llm;
    for (let attempt = 0; attempt < 2; attempt++) {
      const prompt = attempt === 0 ? userPrompt : reviewRetryPrompt(userPrompt, previousResponse);
      try {
        const response = await llmClient.askDetailed(
          prompt,
          SKEPTICAL_CRITIC_SYSTEM_PROMPT,
          {
            responseFormat: { type: 'json_object' },
            ...(attempt > 0 && reviewRetryTokens(previousResponse, llmClient.experimentSettings?.maxTokens)
              ? { maxTokens: reviewRetryTokens(previousResponse, llmClient.experimentSettings?.maxTokens) }
              : {}),
          },
        );
        criticCalls++;
        criticTokens += response.usage?.totalTokens ?? 0;
        if (response.externalWaitIntervals?.length) {
          externalWaitIntervals.push(...response.externalWaitIntervals);
        }
        previousResponse = response;
        assertCompleteReviewResponse(response);
        rawDecisions = parseCriticJson(response.content);
        break;
      } catch (err) {
        lastError = err;
      }
    }

    if (!rawDecisions) {
      errors.push(`critic(pr): ${lastError instanceof Error ? lastError.message : String(lastError)}`);
      const fallbackDecisions: CriticDecision[] = candidates.map((f) => ({
        findingId: f.id,
        filePath: f.file,
        line: f.line ?? f.startLine ?? 1,
        verdict: 'confirm',
        confidence: f.metadata?.confidence ?? 0.6,
        reason: 'Critic fallback passthrough after error',
        tier: 'inline',
        thresholdApplied: confirmThreshold,
      }));
      return {
        inlineFindings: [...candidates],
        watchlistFindings: [],
        rejectedFindings: [],
        decisions: fallbackDecisions,
        criticTokens,
        criticCalls,
        externalWaitIntervals,
        errors,
      };
    }

    const byIndex = new Map<number, RawCriticDecision>();
    for (const d of rawDecisions) {
      if (typeof d.index === 'number' && Number.isInteger(d.index) && !byIndex.has(d.index)) {
        byIndex.set(d.index, d);
      }
    }

    const inlineFindings: ReviewFinding[] = [];
    const watchlistFindings: ReviewFinding[] = [];
    const rejectedFindings: ReviewFinding[] = [];
    const decisions: CriticDecision[] = [];

    for (let i = 0; i < candidates.length; i++) {
      const f = candidates[i];
      const raw = byIndex.get(i);
      const rawVerdict = (raw?.verdict ?? 'reject').toLowerCase();
      const verdict: CriticVerdict =
        rawVerdict === 'confirm' || rawVerdict === 'duplicate' ? rawVerdict : 'reject';
      const confidence =
        typeof raw?.confidence === 'number' && Number.isFinite(raw.confidence)
          ? Math.min(1, Math.max(0, raw.confidence))
          : verdict === 'confirm'
            ? 0.65
            : 0.15;
      const isWarningLevel = f.severity === 'warning' || f.severity === 'info';
      const effectiveThreshold = isWarningLevel ? warningThreshold : confirmThreshold;
      const mergedIntoId =
        verdict === 'duplicate' &&
        typeof raw?.mergedIntoIndex === 'number' &&
        Number.isInteger(raw.mergedIntoIndex) &&
        raw.mergedIntoIndex >= 0 &&
        raw.mergedIntoIndex < candidates.length &&
        raw.mergedIntoIndex !== i
          ? candidates[raw.mergedIntoIndex].id
          : undefined;

      let tier: CriticTier;
      if (verdict === 'duplicate' || verdict === 'reject') {
        tier = 'rejected';
      } else if (TEST_FILE_RE.test(f.file) && f.severity !== 'critical') {
        // Demote non-critical test-file findings to watchlist so test nitpicks never pollute inline PR comments.
        tier = confidence >= watchlistThreshold ? 'watchlist' : 'rejected';
      } else if (confidence >= effectiveThreshold) {
        tier = 'inline';
      } else if (confidence >= watchlistThreshold) {
        tier = 'watchlist';
      } else {
        tier = 'rejected';
      }

      const reason = typeof raw?.reason === 'string' && raw.reason.trim() ? raw.reason.trim() : 'No reason provided';
      const triggerPath = typeof raw?.triggerPath === 'string' && raw.triggerPath.trim() ? raw.triggerPath.trim() : undefined;

      const enriched: ReviewFinding = {
        ...f,
        metadata: {
          ...f.metadata,
          confidence,
          criticConfidence: confidence,
          criticVerdict: verdict,
          criticReason: reason,
          ...(triggerPath ? { criticTriggerPath: triggerPath } : {}),
          ...(mergedIntoId ? { criticMergedIntoId: mergedIntoId } : {}),
          criticTier: tier,
        },
      };

      decisions.push({
        findingId: f.id,
        filePath: f.file,
        line: f.line ?? f.startLine ?? 1,
        verdict,
        confidence,
        reason,
        ...(triggerPath ? { triggerPath } : {}),
        ...(mergedIntoId ? { mergedIntoId } : {}),
        tier,
        thresholdApplied: effectiveThreshold,
      });

      if (tier === 'inline') inlineFindings.push(enriched);
      else if (tier === 'watchlist') watchlistFindings.push(enriched);
      else rejectedFindings.push(enriched);
    }

    return {
      inlineFindings,
      watchlistFindings,
      rejectedFindings,
      decisions,
      criticTokens,
      criticCalls,
      externalWaitIntervals,
      errors,
    };
  }
}

export default ReviewCriticService;
