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
import {
  DEFAULT_BRAIN_SYSTEM_PROMPT,
  HIGH_RECALL_BRAIN_SYSTEM_PROMPT,
} from '../agents/review-brain-agent.js';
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

export const DEFAULT_V3_HIGH_RECALL_SPEC: DualSystemSpec = {
  version: 'spec-v3-high-recall-base',
  iteration: 0,
  rationale: 'V3 high-recall decoupled generator + PR cross-file change map + activated full-repo routing (zero prompt caps).',
  brainSystemPrompt: HIGH_RECALL_BRAIN_SYSTEM_PROMPT,
  hunterMode: 'high-recall',
  negativeConstraints: [
    'Do not report pure style, formatting, naming preferences, or missing docstrings.',
    'Do not flag test-only mocks or fixture helpers as production security vulnerabilities.',
    'Do not emit vague speculative claims without a concrete failure mechanism visible in the diff or cross-file context.',
  ],
  defectFocusHints: [
    'Check for null/None/nil/undefined dereferences, optional destructuring, and deleted validation guards leaving unsafe paths.',
    'Check changed signatures, parameter arity, field/dictionary keys, and return wrappers against sibling PR files and callers/callees.',
    'Check boolean polarity, branch asymmetry, off-by-one/index bounds, and falsy-zero / empty-string bugs.',
    'Check error/async paths for swallowed errors, missing error propagation, missing cleanup/rollback, and partial state commits.',
    'Check concurrency, shared mutable state, resource leaks, and auth/permission or fallback sentinel bypasses.',
  ],
  triageSkipThreshold: 0.78,
  gateBugThreshold: 0.42,
  gateLowThreshold: 0.32,
  gateHighThreshold: 0.56,
  fullRepoTopRatio: 0.50,
  fullRepoMinProb: 0.30,
  maxFindingsPerPr: 15,
  maxFindingsPerFile: 50,
  enableFindRelevant: true,
};

export const V4_HIGH_RECALL_BRAIN_SYSTEM_PROMPT = HIGH_RECALL_BRAIN_SYSTEM_PROMPT.replace(
  '4. Do NOT report pure style/formatting/naming nits or vague guesses without a concrete code mechanism. Only return {"findings":[]} after checking every changed hunk and confirming no concrete defect exists.',
  '4. Do NOT report pure formatting/naming/whitespace nits or vague guesses without a concrete code mechanism. However, DO report real CSS/SCSS layout conflicts, invalid vendor prefixes, broken selector/attribute bounds, and UI rendering bugs. Only return {"findings":[]} after checking every changed hunk and confirming no concrete defect exists.',
);

export const DEFAULT_V4_HIGH_RECALL_SPEC: DualSystemSpec = {
  ...DEFAULT_V3_HIGH_RECALL_SPEC,
  version: 'spec-v4-high-recall-base',
  rationale: 'V4 high-recall hunter with tightened context ordering, CSS/SCSS layout checks, duplicate-definition checks, and base-contract hints.',
  brainSystemPrompt: V4_HIGH_RECALL_BRAIN_SYSTEM_PROMPT,
  defectFocusHints: [
    ...DEFAULT_V3_HIGH_RECALL_SPEC.defectFocusHints,
    'Check for duplicate method/function/key definitions within the same class, module, or object that silently shadow or overwrite an earlier signature.',
    'Check CSS/SCSS and frontend UI changes for layout conflicts (e.g., mixing float with flexbox), invalid/non-existent browser vendor prefixes, 0-based vs 1-based property bounds, and missing required framework list keys (e.g., React key prop).',
    'Check inherited base classes/interfaces and framework contracts for return-type mismatches, wrong serializer/validator field keys, and stale file handles/cached sizes after external CLI modifications.',
    'Check write/create vs lookup/delete/cleanup contract symmetry: ensure resource names, owners, types, and feature-flag guards match across creation, query, and cleanup paths.',
    'Check side-effect ordering and rollback: verify caches, analytics/metrics, or state mutations do not run before validation, feature-flag checks, or persistence succeeds.',
    'Check caller/callee argument or prop completeness after refactoring so omitted fields are not still required by downstream components or helpers.',
    'Check non-interactive auth/token paths (API keys, service tokens where user/member may be null) for missing null guards, and check async-to-sync or soft-fail-to-hard-fail changes for availability regressions.',
  ],
};

export interface RsiDiagnosisSummary {
  corePrecision: number;
  coreRecall: number;
  coreF1: number;
  strictF1: number;
  cleanSpecificity: number;
  cleanFpCount: number;
  triageSkipRate: number;
  totalFalsePositives: number;
  totalMissedGoldens: number;
  fpByRepo: Record<string, number>;
  fnByRepo: Record<string, number>;
  fnByCategory: Record<string, number>;
  missedAttribution: { triageSkipped: number; brainMissed: number; unknown: number };
  topFalsePositives: Array<{ prId: string; repo: string; file: string; severity: string; message: string; sys1Prob?: number }>;
  topCleanFalsePositives: Array<{ prId: string; repo: string; file: string; severity: string; message: string; sys1Prob?: number }>;
  topMissedGoldens: Array<{
    prId: string;
    repo: string;
    severity: string;
    category: string;
    cause: 'triage_skipped' | 'brain_missed' | 'unknown';
    file?: string;
    comment: string;
  }>;
}

const RSI_CORE_CATEGORIES = new Set([
  'bug', 'security', 'performance', 'logic', 'error_handling',
  'concurrency', 'data_integrity', 'api_contract', 'edge_case',
]);

function roundRobinByRepo<T>(buckets: Map<string, T[]>, limit: number): T[] {
  const result: T[] = [];
  const repos = [...buckets.keys()].sort();
  let round = 0;
  while (result.length < limit) {
    let added = false;
    for (const repo of repos) {
      const list = buckets.get(repo)!;
      if (round < list.length) {
        result.push(list[round]);
        added = true;
        if (result.length >= limit) break;
      }
    }
    if (!added) break;
    round++;
  }
  return result;
}

function severityScore(sev: string | undefined): number {
  switch ((sev ?? '').toLowerCase()) {
    case 'critical': return 4;
    case 'high':
    case 'error': return 3;
    case 'medium':
    case 'warning': return 2;
    case 'low':
    case 'info': return 1;
    default: return 0;
  }
}

export function diagnoseDevReport(report: AggregateMartianReport): RsiDiagnosisSummary {
  const fpBuckets = new Map<string, RsiDiagnosisSummary['topFalsePositives']>();
  const cleanFpBuckets = new Map<string, RsiDiagnosisSummary['topCleanFalsePositives']>();
  const fnBuckets = new Map<string, RsiDiagnosisSummary['topMissedGoldens']>();
  const fpByRepo: Record<string, number> = {};
  const fnByRepo: Record<string, number> = {};
  const fnByCategory: Record<string, number> = {};
  const missedAttribution = { triageSkipped: 0, brainMissed: 0, unknown: 0 };
  let totalFalsePositives = 0;
  let totalMissedGoldens = 0;

  for (const pr of report.prResults) {
    const repo = pr.repo || 'unknown';
    if (pr.isClean) {
      for (const c of pr.candidates) {
        if (c.isGroupRepresentative) {
          const list = cleanFpBuckets.get(repo) ?? [];
          list.push({
            prId: pr.prId,
            repo,
            file: c.finding.file,
            severity: c.finding.severity,
            message: c.finding.message,
            sys1Prob: c.sys1Probability ?? (c.finding.metadata?.criticConfidence as number | undefined),
          });
          cleanFpBuckets.set(repo, list);
        }
      }
    } else {
      for (const c of pr.candidates) {
        if (c.isGroupRepresentative && !c.isTruePositive && !c.isMatchedExcluded) {
          totalFalsePositives++;
          fpByRepo[repo] = (fpByRepo[repo] ?? 0) + 1;
          const list = fpBuckets.get(repo) ?? [];
          list.push({
            prId: pr.prId,
            repo,
            file: c.finding.file,
            severity: c.finding.severity,
            message: c.finding.message,
            sys1Prob: c.sys1Probability ?? (c.finding.metadata?.criticConfidence as number | undefined),
          });
          fpBuckets.set(repo, list);
        }
      }

      const skippedFiles = (pr.triageDecisions ?? [])
        .filter((d) => d.riskTier === 'skip')
        .map((d) => d.filePath);

      for (const missed of pr.missedGoldenComments) {
        totalMissedGoldens++;
        fnByRepo[repo] = (fnByRepo[repo] ?? 0) + 1;
        const cat = (missed.category || 'unknown').toLowerCase();
        fnByCategory[cat] = (fnByCategory[cat] ?? 0) + 1;

        const commentLower = (missed.comment ?? '').toLowerCase();
        const matchedSkippedFile = skippedFiles.find((fp) => {
          const base = fp.split('/').pop()?.toLowerCase() ?? '';
          return commentLower.includes(fp.toLowerCase()) || (base.length >= 6 && commentLower.includes(base));
        });
        let cause: 'triage_skipped' | 'brain_missed' | 'unknown' = 'unknown';
        if (matchedSkippedFile) {
          cause = 'triage_skipped';
          missedAttribution.triageSkipped++;
        } else if ((pr.triageDecisions?.length ?? 0) > 0 || pr.totalFiles > 0) {
          cause = 'brain_missed';
          missedAttribution.brainMissed++;
        } else {
          missedAttribution.unknown++;
        }

        const list = fnBuckets.get(repo) ?? [];
        list.push({
          prId: pr.prId,
          repo,
          severity: missed.severity,
          category: missed.category,
          cause,
          ...(matchedSkippedFile ? { file: matchedSkippedFile } : {}),
          comment: missed.comment,
        });
        fnBuckets.set(repo, list);
      }
    }
  }

  for (const list of fpBuckets.values()) {
    list.sort((a, b) => (b.sys1Prob ?? 0) - (a.sys1Prob ?? 0) || severityScore(b.severity) - severityScore(a.severity));
  }
  for (const list of cleanFpBuckets.values()) {
    list.sort((a, b) => (b.sys1Prob ?? 0) - (a.sys1Prob ?? 0) || severityScore(b.severity) - severityScore(a.severity));
  }
  for (const list of fnBuckets.values()) {
    list.sort((a, b) => {
      const coreDiff = Number(RSI_CORE_CATEGORIES.has(b.category.toLowerCase())) - Number(RSI_CORE_CATEGORIES.has(a.category.toLowerCase()));
      if (coreDiff !== 0) return coreDiff;
      const causeRank = (c: string) => (c === 'brain_missed' ? 2 : c === 'unknown' ? 1 : 0);
      const causeDiff = causeRank(b.cause) - causeRank(a.cause);
      if (causeDiff !== 0) return causeDiff;
      return severityScore(b.severity) - severityScore(a.severity);
    });
  }

  return {
    corePrecision: report.profiles.core.precision,
    coreRecall: report.profiles.core.recall,
    coreF1: report.profiles.core.f1,
    strictF1: report.profiles.strict.f1,
    cleanSpecificity: report.cleanMetrics.specificity,
    cleanFpCount: report.cleanMetrics.totalCleanFp,
    triageSkipRate: report.efficiency.triageSkipRate,
    totalFalsePositives,
    totalMissedGoldens,
    fpByRepo,
    fnByRepo,
    fnByCategory,
    missedAttribution,
    topFalsePositives: roundRobinByRepo(fpBuckets, 20),
    topCleanFalsePositives: roundRobinByRepo(cleanFpBuckets, 12),
    topMissedGoldens: roundRobinByRepo(fnBuckets, 20),
  };
}

export function shouldPromoteCandidate(
  baseline: AggregateMartianReport,
  candidate: AggregateMartianReport,
): { promoted: boolean; reason: string } {
  const f1Delta = candidate.profiles.core.f1 - baseline.profiles.core.f1;
  const strictDelta = candidate.profiles.strict.f1 - baseline.profiles.strict.f1;
  const recallDelta = candidate.profiles.core.recall - baseline.profiles.core.recall;
  const specDelta = candidate.cleanMetrics.specificity - baseline.cleanMetrics.specificity;

  if (specDelta < -0.1) {
    return {
      promoted: false,
      reason: `Rejected: Clean-PR specificity regressed by ${(specDelta * 100).toFixed(1)}pp`,
    };
  }
  if (recallDelta < -0.015) {
    return {
      promoted: false,
      reason: `Rejected: Core Recall regressed by ${(recallDelta * 100).toFixed(2)}pp (violates V3 ΔRecall >= -1.5pp guardrail)`,
    };
  }
  if (f1Delta > 0.005 || (f1Delta >= 0 && strictDelta > 0.005)) {
    return {
      promoted: true,
      reason: `Promoted: Core F1 ${(f1Delta * 100 >= 0 ? '+' : '')}${(f1Delta * 100).toFixed(2)}pp, Core R ${(recallDelta * 100 >= 0 ? '+' : '')}${(recallDelta * 100).toFixed(2)}pp, Strict F1 ${(strictDelta * 100 >= 0 ? '+' : '')}${(strictDelta * 100).toFixed(2)}pp, Clean Spec ${(specDelta * 100 >= 0 ? '+' : '')}${(specDelta * 100).toFixed(1)}pp`,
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

    const isHighRecall = current.hunterMode === 'high-recall';
    const prompt = `You are a Principal AI Systems Engineer optimizing a Dual-System Code Review Harness via Recursive Self-Improvement (RSI).
Analyze the Dev-split evaluation trace below and propose ONE targeted, generalizable upgrade to the Harness Spec.

CRITICAL ANTI-OVERFITTING & RECALL-PRESERVATION RULES:
- NEVER mention specific repository names, PR numbers, file paths, or function names from the Dev examples.
- Extract ONLY generalizable engineering patterns (e.g., general bug classes to check in defectFocusHints, or narrow, concrete false-positive patterns in negativeConstraints).
- Respect missedAttribution in the diagnosis: only target "brain_missed" patterns in defectFocusHints; do not blame Brain prompts for "triage_skipped" files.
${
  isHighRecall
    ? `- HIGH-RECALL MODE ACTIVE: NEVER add broad self-censoring rules (e.g. "when in doubt return empty" or "avoid reporting unless 100% certain") that suppress genuine Recall! Promotion strictly enforces ΔRecall >= -1.5pp.
- Keep negativeConstraints <= 5 ultra-narrow, surgical FP rules and defectFocusHints <= 8 concrete bug-hunting patterns.
- Do NOT reduce maxFindingsPerFile or cap brain output; leave gating thresholds conservative because 5-Fold CV calibrates all numeric thresholds downstream.`
    : `- Keep negativeConstraints <= 8 concise bullets and defectFocusHints <= 8 concise bullets.
- Keep triageSkipThreshold in [0.55, 0.90], gateBugThreshold in [0.35, 0.75], maxFindingsPerPr in [4, 12], maxFindingsPerFile in [2, 6].`
}

CURRENT SPEC (${current.version}):
${JSON.stringify({
  hunterMode: current.hunterMode ?? 'precision',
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
  "rationale": "concise diagnosis of main bottleneck and why these changes improve Precision/Recall/Clean-Specificity without hurting Recall",
  "negativeConstraints": ["..."],
  "defectFocusHints": ["..."],
  "triageSkipThreshold": ${current.triageSkipThreshold},
  "gateBugThreshold": ${current.gateBugThreshold},
  "maxFindingsPerPr": ${current.maxFindingsPerPr},
  "maxFindingsPerFile": ${current.maxFindingsPerFile}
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
      ...current,
      version: isHighRecall ? `spec-v3-r${nextIter}-rsi` : `spec-v${nextIter}-rsi`,
      iteration: nextIter,
      parentVersion: current.version,
      rationale: typeof parsed.rationale === 'string' && parsed.rationale.trim()
        ? parsed.rationale.trim()
        : `RSI iteration ${nextIter}`,
      brainSystemPrompt: current.brainSystemPrompt,
      negativeConstraints: Array.isArray(parsed.negativeConstraints)
        ? parsed.negativeConstraints
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .slice(0, isHighRecall ? 5 : 8)
        : current.negativeConstraints,
      defectFocusHints: Array.isArray(parsed.defectFocusHints)
        ? parsed.defectFocusHints
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .slice(0, 8)
        : current.defectFocusHints,
      triageSkipThreshold: isHighRecall
        ? current.triageSkipThreshold
        : clamp(parsed.triageSkipThreshold, 0.55, 0.90, current.triageSkipThreshold),
      gateBugThreshold: isHighRecall
        ? current.gateBugThreshold
        : clamp(parsed.gateBugThreshold, 0.35, 0.75, current.gateBugThreshold),
      maxFindingsPerPr: isHighRecall
        ? current.maxFindingsPerPr
        : Math.round(clamp(parsed.maxFindingsPerPr, 4, 12, current.maxFindingsPerPr)),
      maxFindingsPerFile: isHighRecall
        ? 50
        : Math.round(clamp(parsed.maxFindingsPerFile, 2, 6, current.maxFindingsPerFile)),
    };
  }
}

export default RsiEvolverService;
