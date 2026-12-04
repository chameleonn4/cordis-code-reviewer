/**
 * System-Level Recursive Self-Improvement (RSI) Evolver (Cordis Plugin).
 *
 * Operates strictly on the Dev split (NEVER touches Test split):
 *   1. Diagnoses failure trajectories from AggregateMartianReport
 *      (False Positives, Clean-PR False Positives, Missed Golden Comments, Triage-Skipped FNs)
 *   2. Prompts a Meta-Proposer LLM (`bcilabpro` or `bcilite`) to propose a minimal,
 *      interpretable delta to DualSystemSpec (brain prompt, negative constraints, defect focus,
 *      and Sys1 triage/gate thresholds)
 *   3. Enforces Ledger-Authoritative promotion gating: only promotes Spec v_{t+1} when
 *      Dev Core F1 improves without regressing Clean-PR Specificity
 */

import { Context, Service } from 'cordis';
import type {
  AggregateMartianReport,
  DualSystemSpec,
} from '../../types/dual-system.js';
import { DEFAULT_BRAIN_SYSTEM_PROMPT } from '../agents/review-brain-agent.js';
import type {} from './judge-llm.js';
import type {} from './llm.js';

export const DEFAULT_DUAL_SYSTEM_SPEC: DualSystemSpec = {
  version: 'spec-v0-baseline',
  iteration: 0,
  rationale: 'Initial clean high-precision dual-system baseline before RSI evolution.',
  brainSystemPrompt: DEFAULT_BRAIN_SYSTEM_PROMPT,
  negativeConstraints: [
    'Do not report missing docstrings, formatting, naming preferences, or minor refactoring suggestions.',
    'Do not speculate about null/nil inputs when the surrounding diff does not demonstrate a reachable null path.',
    'Do not flag test-only helper code or mock fixtures for production security hardening.',
  ],
  defectFocusHints: [
    'Check for null/None/nil dereference when authentication/context/optional fields can be absent.',
    'Check for type mismatches, negative slice/index bounds, off-by-one errors, and falsy-zero bugs (e.g., `if val:` skipping 0 or 0.0).',
    'Check for broken API contracts, wrong dictionary/field keys, missing error propagation, and race conditions.',
  ],
  triageSkipThreshold: 0.72,
  gateBugThreshold: 0.48,
  maxFindingsPerPr: 8,
  maxFindingsPerFile: 4,
};

export interface RsiDiagnosisSummary {
  corePrecision: number;
  coreRecall: number;
  coreF1: number;
  strictF1: number;
  cleanSpecificity: number;
  cleanFpCount: number;
  triageSkipRate: number;
  topFalsePositives: Array<{ prId: string; file: string; message: string; sys1Prob?: number }>;
  topCleanFalsePositives: Array<{ prId: string; file: string; message: string; sys1Prob?: number }>;
  topMissedGoldens: Array<{ prId: string; repo: string; severity: string; category: string; comment: string }>;
}

export function diagnoseDevReport(report: AggregateMartianReport): RsiDiagnosisSummary {
  const topFalsePositives: RsiDiagnosisSummary['topFalsePositives'] = [];
  const topCleanFalsePositives: RsiDiagnosisSummary['topCleanFalsePositives'] = [];
  const topMissedGoldens: RsiDiagnosisSummary['topMissedGoldens'] = [];

  for (const pr of report.prResults) {
    if (pr.isClean) {
      for (const c of pr.candidates) {
        if (c.isGroupRepresentative) {
          topCleanFalsePositives.push({
            prId: pr.prId,
            file: c.finding.file,
            message: c.finding.message,
            sys1Prob: c.sys1Probability,
          });
        }
      }
    } else {
      for (const c of pr.candidates) {
        if (c.isGroupRepresentative && !c.isTruePositive && !c.isMatchedExcluded) {
          topFalsePositives.push({
            prId: pr.prId,
            file: c.finding.file,
            message: c.finding.message,
            sys1Prob: c.sys1Probability,
          });
        }
      }
      for (const missed of pr.missedGoldenComments) {
        topMissedGoldens.push({
          prId: pr.prId,
          repo: pr.repo,
          severity: missed.severity,
          category: missed.category,
          comment: missed.comment,
        });
      }
    }
  }

  return {
    corePrecision: report.profiles.core.precision,
    coreRecall: report.profiles.core.recall,
    coreF1: report.profiles.core.f1,
    strictF1: report.profiles.strict.f1,
    cleanSpecificity: report.cleanMetrics.specificity,
    cleanFpCount: report.cleanMetrics.totalCleanFp,
    triageSkipRate: report.efficiency.triageSkipRate,
    topFalsePositives: topFalsePositives.slice(0, 12),
    topCleanFalsePositives: topCleanFalsePositives.slice(0, 8),
    topMissedGoldens: topMissedGoldens.slice(0, 12),
  };
}

export function shouldPromoteCandidate(
  baseline: AggregateMartianReport,
  candidate: AggregateMartianReport,
): { promoted: boolean; reason: string } {
  const f1Delta = candidate.profiles.core.f1 - baseline.profiles.core.f1;
  const strictDelta = candidate.profiles.strict.f1 - baseline.profiles.strict.f1;
  const specDelta = candidate.cleanMetrics.specificity - baseline.cleanMetrics.specificity;

  if (specDelta < -0.1) {
    return {
      promoted: false,
      reason: `Rejected: Clean-PR specificity regressed by ${(specDelta * 100).toFixed(1)}pp`,
    };
  }
  if (f1Delta > 0.005 || (f1Delta >= 0 && strictDelta > 0.005)) {
    return {
      promoted: true,
      reason: `Promoted: Core F1 ${(f1Delta * 100 >= 0 ? '+' : '')}${(f1Delta * 100).toFixed(2)}pp, Strict F1 ${(strictDelta * 100 >= 0 ? '+' : '')}${(strictDelta * 100).toFixed(2)}pp, Clean Spec ${(specDelta * 100 >= 0 ? '+' : '')}${(specDelta * 100).toFixed(1)}pp`,
    };
  }
  return {
    promoted: false,
    reason: `Rejected: insufficient Core F1 gain (${(f1Delta * 100).toFixed(2)}pp)`,
  };
}

declare module 'cordis' {
  interface Context {
    rsiEvolver?: RsiEvolverService;
  }
}

export class RsiEvolverService extends Service {
  static [Service.provide] = 'rsiEvolver';
  static inject = { judgeLlm: { required: false }, llm: { required: false } };

  constructor(ctx: Context) {
    super(ctx, {});
  }

  async proposeNextSpec(
    current: DualSystemSpec,
    devReport: AggregateMartianReport,
  ): Promise<DualSystemSpec> {
    const proposer = this.ctx.judgeLlm?.client ?? this.ctx.llm;
    if (!proposer) throw new Error('RsiEvolverService requires judgeLlm or llm');

    const diag = diagnoseDevReport(devReport);
    const nextIter = current.iteration + 1;

    const prompt = `You are a Principal AI Systems Engineer optimizing a Dual-System Code Review Harness via Recursive Self-Improvement (RSI).
Analyze the Dev-split evaluation trace below and propose ONE targeted, generalizable upgrade to the Harness Spec.

CRITICAL ANTI-OVERFITTING RULES:
- NEVER mention specific repository names, PR numbers, file paths, or function names from the Dev examples.
- Extract ONLY generalizable engineering patterns (e.g., general bug classes to check, general false-positive categories to suppress, or threshold calibration adjustments).
- Keep negativeConstraints <= 8 concise bullets and defectFocusHints <= 8 concise bullets.
- Keep triageSkipThreshold in [0.55, 0.90], gateBugThreshold in [0.35, 0.75], maxFindingsPerPr in [4, 12], maxFindingsPerFile in [2, 6].

CURRENT SPEC (${current.version}):
${JSON.stringify({
  negativeConstraints: current.negativeConstraints,
  defectFocusHints: current.defectFocusHints,
  triageSkipThreshold: current.triageSkipThreshold,
  gateBugThreshold: current.gateBugThreshold,
  maxFindingsPerPr: current.maxFindingsPerPr,
  maxFindingsPerFile: current.maxFindingsPerFile,
}, null, 2)}

DEV SPLIT METRICS & FAILURE DIAGNOSIS:
${JSON.stringify(diag, null, 2)}

Respond with STRICT JSON ONLY:
{
  "rationale": "concise diagnosis of main bottleneck and why these changes improve Precision/Recall/Clean-Specificity",
  "negativeConstraints": ["..."],
  "defectFocusHints": ["..."],
  "triageSkipThreshold": 0.72,
  "gateBugThreshold": 0.50,
  "maxFindingsPerPr": 8,
  "maxFindingsPerFile": 4
}`;

    const res = await proposer.askDetailed(
      prompt,
      'You are an automated RSI harness optimizer. Output valid JSON only.',
      { temperature: 0.2, responseFormat: { type: 'json_object' } },
    );

    const cleaned = res.content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (!m) throw new Error(`RSI proposer response missing JSON: ${cleaned.slice(0, 160)}`);
    const parsed = JSON.parse(m[0]) as Partial<DualSystemSpec>;

    const clamp = (v: unknown, lo: number, hi: number, fallback: number) =>
      typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;

    return {
      version: `spec-v${nextIter}-rsi`,
      iteration: nextIter,
      parentVersion: current.version,
      rationale: typeof parsed.rationale === 'string' && parsed.rationale.trim()
        ? parsed.rationale.trim()
        : `RSI iteration ${nextIter}`,
      brainSystemPrompt: current.brainSystemPrompt,
      negativeConstraints: Array.isArray(parsed.negativeConstraints)
        ? parsed.negativeConstraints.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 8)
        : current.negativeConstraints,
      defectFocusHints: Array.isArray(parsed.defectFocusHints)
        ? parsed.defectFocusHints.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 8)
        : current.defectFocusHints,
      triageSkipThreshold: clamp(parsed.triageSkipThreshold, 0.55, 0.90, current.triageSkipThreshold),
      gateBugThreshold: clamp(parsed.gateBugThreshold, 0.35, 0.75, current.gateBugThreshold),
      maxFindingsPerPr: Math.round(clamp(parsed.maxFindingsPerPr, 4, 12, current.maxFindingsPerPr)),
      maxFindingsPerFile: Math.round(clamp(parsed.maxFindingsPerFile, 2, 6, current.maxFindingsPerFile)),
    };
  }
}

export default RsiEvolverService;
