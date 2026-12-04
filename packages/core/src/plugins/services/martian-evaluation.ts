/**
 * Martian Offline Code Review Benchmark + Clean PR + Sys1 Calibration Evaluator.
 *
 * Faithfully implements Martian's official evaluation methodology:
 *   1. Candidate Semantic Deduplication (STRICT_PROMPT) using heterogeneous Judge LLM (`bcilabpro`)
 *   2. Candidate vs. Golden Comment Semantic Matching (JUDGE_PROMPT) with sibling match propagation
 *   3. Category Profile Scoring (`strict`, `core`, `all`) with `matched-excluded` handling & F1/F0.5
 *   4. Objective Clean-PR Specificity (Zero False Positive Rate, zero LLM-judge ambiguity)
 *   5. Sys1 Probability Calibration Metrics: ECE (10-bin), Brier Score, AUROC
 */

import crypto from 'node:crypto';
import { Context, Service } from 'cordis';
import type { ReviewFinding } from '../../types/index.js';
import type {
  AggregateMartianReport,
  CalibrationMetrics,
  CalibrationSampleRecord,
  CandidateEvaluationRecord,
  MartianGoldenComment,
  MartianPrEntry,
  MartianProfile,
  PrMartianEvaluation,
  Sys1GateDecision,
  Sys1TTTMetrics,
  Sys1TriageDecision,
} from '../../types/dual-system.js';
import type { LLMService } from './llm.js';
import type {} from './judge-llm.js';

export const MARTIAN_PROFILE_CATEGORIES: Record<MartianProfile, ReadonlySet<string>> = {
  strict: new Set(['bug', 'security', 'concurrency', 'data', 'api']),
  core: new Set(['bug', 'security', 'concurrency', 'data', 'api', 'perf', 'test_gap', 'doc_defect']),
  all: new Set([
    'bug', 'security', 'concurrency', 'data', 'api',
    'perf', 'test_gap', 'doc_defect', 'style', 'speculative',
  ]),
};

const DEDUP_PROMPT_TEMPLATE = `You are identifying duplicate code review comments.

Below is a numbered list of issues extracted from an AI tool's code review.
Some tools post the same issue in both a summary comment and an inline comment, creating near-identical duplicates. Your job is to find those duplicates.

Two candidates are duplicates ONLY IF:
- They describe the same problem AND
- A single code change would fix both (i.e., they would be one bug report)

Two candidates are NOT duplicates if:
- They describe the same TYPE of bug but in different files, functions, or classes
- They describe related but distinct problems

When in doubt, keep candidates separate.

Candidates:
{candidates}

Return ONLY a JSON object where each group is a list of 0-based indices.
Singletons must appear as single-element groups.
Example for 4 candidates where 0 and 2 are duplicates:
{"groups": [[0, 2], [1], [3]]}`;

const JUDGE_PROMPT_TEMPLATE = `You are evaluating AI code review tools.
Determine if the candidate issue matches the golden (expected) comment.

Golden Comment (the issue we're looking for):
{golden_comment}

Candidate Issue (from the tool's review):
{candidate}

Instructions:
- Determine if the candidate identifies the SAME underlying issue as the golden comment
- Accept semantic matches - different wording is fine if it's the same problem
- Focus on whether they point to the same bug, concern, or code issue

Respond with ONLY a JSON object:
{"reasoning": "brief explanation", "match": true/false, "confidence": 0.0-1.0}`;

function stripCodeFences(raw: string): string {
  return raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
}

export function parseDedupGroups(content: string, n: number): number[][] | null {
  try {
    const cleaned = stripCodeFences(content);
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) return null;
    const parsed = JSON.parse(match[0]) as { groups?: unknown };
    if (!Array.isArray(parsed.groups)) return null;
    const seen = new Set<number>();
    const groups: number[][] = [];
    for (const g of parsed.groups) {
      if (!Array.isArray(g) || g.length === 0) return null;
      const typed: number[] = [];
      for (const idx of g) {
        if (!Number.isInteger(idx) || idx < 0 || idx >= n || seen.has(idx)) return null;
        seen.add(idx);
        typed.push(idx);
      }
      groups.push(typed);
    }
    if (seen.size !== n) return null;
    return groups;
  } catch {
    return null;
  }
}

export function parseJudgeMatch(content: string): { match: boolean; confidence: number; reasoning: string } {
  const cleaned = stripCodeFences(content);
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (!m) throw new Error(`Judge response missing JSON object: ${cleaned.slice(0, 140)}`);
  const parsed = JSON.parse(m[0]) as { match?: unknown; confidence?: unknown; reasoning?: unknown };
  return {
    match: parsed.match === true,
    confidence: typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence) ? parsed.confidence : 0,
    reasoning: typeof parsed.reasoning === 'string' ? parsed.reasoning : '',
  };
}

export function computeFBeta(precision: number, recall: number, beta: number): number {
  const b2 = beta * beta;
  const denom = b2 * precision + recall;
  return denom > 0 ? ((1 + b2) * precision * recall) / denom : 0;
}

export function computeCalibrationMetrics(
  samples: Array<{ prob: number; label: 0 | 1 }>,
  numBins = 10,
): CalibrationMetrics {
  if (samples.length === 0) {
    return { sampleCount: 0, positiveCount: 0, ece: 0, brierScore: 0, auroc: null };
  }
  const n = samples.length;
  const positives = samples.filter((s) => s.label === 1).length;
  const brierScore =
    samples.reduce((sum, s) => sum + (s.prob - s.label) ** 2, 0) / n;

  let ece = 0;
  for (let b = 0; b < numBins; b++) {
    const lo = b / numBins;
    const hi = (b + 1) / numBins;
    const bucket = samples.filter(
      (s) => (s.prob >= lo && s.prob < hi) || (b === numBins - 1 && s.prob === 1),
    );
    if (bucket.length === 0) continue;
    const avgP = bucket.reduce((sum, s) => sum + s.prob, 0) / bucket.length;
    const avgY = bucket.reduce((sum, s) => sum + s.label, 0) / bucket.length;
    ece += (bucket.length / n) * Math.abs(avgP - avgY);
  }

  let auroc: number | null = null;
  if (positives > 0 && positives < n) {
    const posSamples = samples.filter((s) => s.label === 1);
    const negSamples = samples.filter((s) => s.label === 0);
    let concordant = 0;
    for (const p of posSamples) {
      for (const neg of negSamples) {
        if (p.prob > neg.prob) concordant += 1;
        else if (p.prob === neg.prob) concordant += 0.5;
      }
    }
    auroc = concordant / (posSamples.length * negSamples.length);
  }

  return {
    sampleCount: n,
    positiveCount: positives,
    ece,
    brierScore,
    auroc,
  };
}

export function findingFingerprint(
  finding: Pick<ReviewFinding, 'file' | 'line' | 'startLine' | 'message'>,
): string {
  const line = finding.startLine ?? finding.line ?? 0;
  const normalizedMessage = (finding.message ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  return `${finding.file}:${line}:${normalizedMessage}`;
}

function formatCandidateText(finding: ReviewFinding): string {
  const parts = [
    `[${finding.file}:${finding.line ?? finding.startLine ?? '?'}] (${finding.severity}/${finding.type}) ${finding.message}`,
    finding.description,
    finding.suggestion ? `Fix: ${finding.suggestion}` : undefined,
  ].filter((x): x is string => Boolean(x?.trim()));
  return parts.join('\n');
}

declare module 'cordis' {
  interface Context {
    martianEvaluation?: MartianEvaluationService;
  }
}

export class MartianEvaluationService extends Service {
  static [Service.provide] = 'martianEvaluation';
  static inject = { judgeLlm: { required: false }, llm: { required: false } };

  constructor(ctx: Context) {
    super(ctx, {});
  }

  private getJudgeClient(): LLMService {
    if (this.ctx.judgeLlm?.client) return this.ctx.judgeLlm.client;
    if (this.ctx.llm) return this.ctx.llm;
    throw new Error('MartianEvaluationService requires judgeLlm (bcilabpro) or llm service');
  }

  async deduplicateCandidates(
    findings: ReviewFinding[],
  ): Promise<{ groups: number[][]; judgeTokens: number }> {
    const n = findings.length;
    if (n <= 1) {
      return { groups: n === 1 ? [[0]] : [], judgeTokens: 0 };
    }
    const judge = this.getJudgeClient();
    const numbered = findings.map((f, i) => `${i}. ${formatCandidateText(f)}`).join('\n\n');
    const prompt = DEDUP_PROMPT_TEMPLATE.replace('{candidates}', numbered);

    let tokens = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await judge.askDetailed(
          prompt,
          'You are a precise code review deduplicator. Respond with valid JSON only.',
          { temperature: 0, responseFormat: { type: 'json_object' } },
        );
        tokens += res.usage?.totalTokens ?? 0;
        const groups = parseDedupGroups(res.content, n);
        if (groups) return { groups, judgeTokens: tokens };
      } catch {
        // Retry once then fall back to singletons
      }
    }
    return {
      groups: findings.map((_, i) => [i]),
      judgeTokens: tokens,
    };
  }

  async evaluatePr(params: {
    entry: MartianPrEntry;
    findings: ReviewFinding[];
    allL1Candidates?: ReviewFinding[];
    brainTokens: number;
    brainCalls?: number;
    localComputeMs?: number;
    durationMs: number;
    wallDurationMs?: number;
    externalWaitMs?: number;
    triageSkippedFiles: number;
    totalFiles: number;
    tttMetrics?: Sys1TTTMetrics;
    triageDecisions?: Sys1TriageDecision[];
    gateDecisions?: Sys1GateDecision[];
    errors?: string[];
  }): Promise<PrMartianEvaluation> {
    const {
      entry,
      findings,
      allL1Candidates,
      brainTokens,
      brainCalls,
      localComputeMs,
      durationMs,
      wallDurationMs = durationMs,
      externalWaitMs = 0,
      triageSkippedFiles,
      totalFiles,
      tttMetrics,
      triageDecisions,
      gateDecisions = [],
      errors = [],
    } = params;

    const judge = this.getJudgeClient();
    let judgeTokens = 0;
    const evalErrors = [...errors];

    // Step 1: Semantic deduplication
    const { groups, judgeTokens: dedupTokens } = await this.deduplicateCandidates(findings);
    judgeTokens += dedupTokens;

    const candidateToGroup = new Map<number, number>();
    groups.forEach((g, gIdx) => g.forEach((cIdx) => candidateToGroup.set(cIdx, gIdx)));
    const acceptedFindingIds = new Set(findings.map((f) => f.id));
    const acceptedFingerprints = new Set(findings.map((f) => findingFingerprint(f)));

    // Step 2: Clean PR needs zero judge matching (every unique group is an objective FP!)
    if (entry.isClean || entry.goldenComments.length === 0) {
      const uniqueFp = groups.length;
      const candidates: CandidateEvaluationRecord[] = findings.map((f, idx) => {
        const gIdx = candidateToGroup.get(idx) ?? idx;
        return {
          candidateIndex: idx,
          finding: f,
          dedupGroupId: gIdx,
          isGroupRepresentative: groups[gIdx]?.[0] === idx,
          matchedGoldenIds: [],
          isTruePositive: false,
          isMatchedExcluded: false,
          sys1Probability:
            (f.metadata?.criticConfidence as number | undefined) ??
            (f.metadata?.sys1RealBugProbability as number | undefined),
        };
      });
      const calibrationSource = allL1Candidates && allL1Candidates.length > 0 ? allL1Candidates : findings;
      const calibrationSamples: CalibrationSampleRecord[] = [];
      const seenCleanFingerprints = new Set<string>();
      for (const f of calibrationSource) {
        const p =
          (f.metadata?.criticConfidence as number | undefined) ??
          (f.metadata?.sys1RealBugProbability as number | undefined);
        if (typeof p === 'number' && Number.isFinite(p)) {
          const fp = findingFingerprint(f);
          if (seenCleanFingerprints.has(fp)) continue;
          seenCleanFingerprints.add(fp);
          calibrationSamples.push({
            prob: p,
            label: 0,
            accepted: acceptedFindingIds.has(f.id) || acceptedFingerprints.has(fp),
            filePath: f.file,
          });
        }
      }
      const zeroScore = { tp: 0, fp: uniqueFp, fn: 0, matchedExcluded: 0 };
      return {
        prId: entry.id,
        repo: entry.repo,
        language: entry.language,
        split: entry.split,
        isClean: entry.isClean,
        generatedCount: findings.length,
        dedupGroupCount: groups.length,
        goldenCount: 0,
        dedupGroups: groups,
        candidates,
        calibrationSamples,
        matchedGoldenIds: [],
        missedGoldenComments: [],
        profileScores: {
          strict: { ...zeroScore },
          core: { ...zeroScore },
          all: { ...zeroScore },
        },
        cleanPassed: uniqueFp === 0,
        brainTokens,
        brainCalls,
        localComputeMs,
        judgeTokens,
        durationMs,
        wallDurationMs,
        externalWaitMs,
        triageSkippedFiles,
        totalFiles,
        tttMetrics,
        triageDecisions,
        gateDecisions,
        errors: evalErrors,
      };
    }

    // Step 3: Match each dedup group representative against each golden comment
    const groupMatchedGoldens = new Map<number, Set<string>>();
    const goldenMatchedBy = new Map<string, Set<number>>();

    for (let gIdx = 0; gIdx < groups.length; gIdx++) {
      const repIdx = groups[gIdx][0];
      const candidateText = formatCandidateText(findings[repIdx]);
      const matchedSet = new Set<string>();

      await Promise.all(
        entry.goldenComments.map(async (golden) => {
          const prompt = JUDGE_PROMPT_TEMPLATE
            .replace('{golden_comment}', `[${golden.severity}/${golden.category}] ${golden.comment}`)
            .replace('{candidate}', candidateText);
          try {
            const res = await judge.askDetailed(
              prompt,
              'You are a precise code review evaluator. Always respond with valid JSON.',
              { temperature: 0, responseFormat: { type: 'json_object' } },
            );
            judgeTokens += res.usage?.totalTokens ?? 0;
            const parsed = parseJudgeMatch(res.content);
            if (parsed.match && parsed.confidence >= 0.5) {
              matchedSet.add(golden.id);
              if (!goldenMatchedBy.has(golden.id)) goldenMatchedBy.set(golden.id, new Set());
              goldenMatchedBy.get(golden.id)!.add(gIdx);
            }
          } catch (err) {
            evalErrors.push(`judge(${entry.id},g${gIdx},${golden.id}): ${err instanceof Error ? err.message : String(err)}`);
          }
        }),
      );

      groupMatchedGoldens.set(gIdx, matchedSet);
    }

    const goldenById = new Map<string, MartianGoldenComment>(
      entry.goldenComments.map((g) => [g.id, g]),
    );

    const profileScores: PrMartianEvaluation['profileScores'] = {
      strict: { tp: 0, fp: 0, fn: 0, matchedExcluded: 0 },
      core: { tp: 0, fp: 0, fn: 0, matchedExcluded: 0 },
      all: { tp: 0, fp: 0, fn: 0, matchedExcluded: 0 },
    };

    for (const profile of ['strict', 'core', 'all'] as MartianProfile[]) {
      const allowedCats = MARTIAN_PROFILE_CATEGORIES[profile];
      let tp = 0;
      let fn = 0;
      for (const golden of entry.goldenComments) {
        if (!allowedCats.has(golden.category.toLowerCase())) continue;
        if ((goldenMatchedBy.get(golden.id)?.size ?? 0) > 0) tp++;
        else fn++;
      }

      let fp = 0;
      let matchedExcluded = 0;
      for (let gIdx = 0; gIdx < groups.length; gIdx++) {
        const matched = groupMatchedGoldens.get(gIdx) ?? new Set<string>();
        if (matched.size === 0) {
          fp++;
        } else {
          const hitsIncluded = [...matched].some((gid) =>
            allowedCats.has((goldenById.get(gid)?.category ?? '').toLowerCase()),
          );
          if (!hitsIncluded) matchedExcluded++;
        }
      }
      profileScores[profile] = { tp, fp, fn, matchedExcluded };
    }

    const coreCats = MARTIAN_PROFILE_CATEGORIES.core;
    const candidates: CandidateEvaluationRecord[] = findings.map((f, idx) => {
      const gIdx = candidateToGroup.get(idx) ?? idx;
      const matchedIds = [...(groupMatchedGoldens.get(gIdx) ?? [])];
      const hitsCore = matchedIds.some((gid) =>
        coreCats.has((goldenById.get(gid)?.category ?? '').toLowerCase()),
      );
      return {
        candidateIndex: idx,
        finding: f,
        dedupGroupId: gIdx,
        isGroupRepresentative: groups[gIdx]?.[0] === idx,
        matchedGoldenIds: matchedIds,
        isTruePositive: hitsCore,
        isMatchedExcluded: matchedIds.length > 0 && !hitsCore,
        sys1Probability:
          (f.metadata?.criticConfidence as number | undefined) ??
          (f.metadata?.sys1RealBugProbability as number | undefined),
      };
    });

    const matchedGoldenIds = [...goldenMatchedBy.keys()];
    const missedGoldenComments = entry.goldenComments.filter((g) => !goldenMatchedBy.has(g.id));

    // Step 4: Un-truncated calibration samples across ALL L1-verified candidates (accepted + L2-rejected)
    // Deduplicated by stable fingerprint (file:line:normalizedMessage) so ReviewAggregator ID rewrites never double-count.
    const calibrationSamples: CalibrationSampleRecord[] = [];
    const seenAcceptedCalFingerprints = new Set<string>();
    for (const c of candidates) {
      const fp = findingFingerprint(c.finding);
      acceptedFingerprints.add(fp);
      if (
        typeof c.sys1Probability === 'number' &&
        Number.isFinite(c.sys1Probability) &&
        !c.isMatchedExcluded &&
        !seenAcceptedCalFingerprints.has(fp)
      ) {
        seenAcceptedCalFingerprints.add(fp);
        calibrationSamples.push({
          prob: c.sys1Probability,
          label: c.isTruePositive ? 1 : 0,
          accepted: true,
          filePath: c.finding.file,
        });
      }
    }
    const seenRejectedFingerprints = new Set<string>();
    const rejectedCandidates = (allL1Candidates ?? []).filter((f) => {
      const fp = findingFingerprint(f);
      if (acceptedFindingIds.has(f.id) || acceptedFingerprints.has(fp) || seenRejectedFingerprints.has(fp)) {
        return false;
      }
      const p =
        (f.metadata?.criticConfidence as number | undefined) ??
        (f.metadata?.sys1RealBugProbability as number | undefined);
      if (typeof p !== 'number' || !Number.isFinite(p)) return false;
      seenRejectedFingerprints.add(fp);
      return true;
    });
    if (rejectedCandidates.length > 0) {
      const { groups: rejGroups, judgeTokens: rejDedupTokens } = await this.deduplicateCandidates(rejectedCandidates);
      judgeTokens += rejDedupTokens;
      const rejGroupMatched = new Map<number, Set<string>>();
      for (let rgIdx = 0; rgIdx < rejGroups.length; rgIdx++) {
        const rep = rejectedCandidates[rejGroups[rgIdx][0]];
        const candidateText = formatCandidateText(rep);
        const matchedSet = new Set<string>();
        await Promise.all(
          entry.goldenComments.map(async (golden) => {
            const prompt = JUDGE_PROMPT_TEMPLATE
              .replace('{golden_comment}', `[${golden.severity}/${golden.category}] ${golden.comment}`)
              .replace('{candidate}', candidateText);
            try {
              const res = await judge.askDetailed(
                prompt,
                'You are a precise code review evaluator. Always respond with valid JSON.',
                { temperature: 0, responseFormat: { type: 'json_object' } },
              );
              judgeTokens += res.usage?.totalTokens ?? 0;
              const parsed = parseJudgeMatch(res.content);
              if (parsed.match && parsed.confidence >= 0.5) {
                matchedSet.add(golden.id);
              }
            } catch (err) {
              evalErrors.push(`judge-cal(${entry.id},rg${rgIdx},${golden.id}): ${err instanceof Error ? err.message : String(err)}`);
            }
          }),
        );
        rejGroupMatched.set(rgIdx, matchedSet);
      }
      const rejCandToGroup = new Map<number, number>();
      rejGroups.forEach((g, rgIdx) => g.forEach((cIdx) => rejCandToGroup.set(cIdx, rgIdx)));
      rejectedCandidates.forEach((f, idx) => {
        const rgIdx = rejCandToGroup.get(idx) ?? idx;
        const matchedIds = [...(rejGroupMatched.get(rgIdx) ?? [])];
        const hitsCore = matchedIds.some((gid) =>
          coreCats.has((goldenById.get(gid)?.category ?? '').toLowerCase()),
        );
        const isMatchedExcluded = matchedIds.length > 0 && !hitsCore;
        if (!isMatchedExcluded) {
          calibrationSamples.push({
            prob:
              (f.metadata?.criticConfidence as number | undefined) ??
              (f.metadata!.sys1RealBugProbability as number),
            label: hitsCore ? 1 : 0,
            accepted: false,
            filePath: f.file,
          });
        }
      });
    }

    return {
      prId: entry.id,
      repo: entry.repo,
      language: entry.language,
      split: entry.split,
      isClean: false,
      generatedCount: findings.length,
      dedupGroupCount: groups.length,
      goldenCount: entry.goldenComments.length,
      dedupGroups: groups,
      candidates,
      calibrationSamples,
      matchedGoldenIds,
      missedGoldenComments,
      profileScores,
      cleanPassed: true,
      brainTokens,
      brainCalls,
      localComputeMs,
      judgeTokens,
      durationMs,
      wallDurationMs,
      externalWaitMs,
      triageSkippedFiles,
      totalFiles,
      tttMetrics,
      triageDecisions,
      gateDecisions,
      errors: evalErrors,
    };
  }

  aggregate(params: {
    runId: string;
    armId: string;
    armLabel: string;
    split: 'dev' | 'test';
    specVersion: string;
    specJson: string;
    prResults: PrMartianEvaluation[];
  }): AggregateMartianReport {
    const { runId, armId, armLabel, split, specVersion, specJson, prResults } = params;
    const martianResults = prResults.filter((r) => !r.isClean);
    const cleanResults = prResults.filter((r) => r.isClean);

    const profiles = {} as AggregateMartianReport['profiles'];
    for (const profile of ['strict', 'core', 'all'] as MartianProfile[]) {
      // Include Martian PRs for TP/FN/FP, plus Clean PR FPs for overall precision accountability
      const tp = martianResults.reduce((s, r) => s + r.profileScores[profile].tp, 0);
      const fp = martianResults.reduce((s, r) => s + r.profileScores[profile].fp, 0);
      const fn = martianResults.reduce((s, r) => s + r.profileScores[profile].fn, 0);
      const matchedExcluded = martianResults.reduce(
        (s, r) => s + r.profileScores[profile].matchedExcluded,
        0,
      );
      const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
      const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
      profiles[profile] = {
        tp,
        fp,
        fn,
        matchedExcluded,
        precision,
        recall,
        f1: computeFBeta(precision, recall, 1.0),
        f05: computeFBeta(precision, recall, 0.5),
      };
    }

    const zeroFpPrCount = cleanResults.filter((r) => r.cleanPassed).length;
    const totalCleanFp = cleanResults.reduce((s, r) => s + r.dedupGroupCount, 0);

    // Calibration samples from un-truncated L1 candidate set when available (falls back to accepted candidates for legacy runs)
    const calSamples: Array<{ prob: number; label: 0 | 1 }> = [];
    for (const pr of prResults) {
      if (Array.isArray(pr.calibrationSamples)) {
        for (const s of pr.calibrationSamples) {
          if (typeof s.prob === 'number' && Number.isFinite(s.prob)) {
            calSamples.push({ prob: s.prob, label: s.label });
          }
        }
      } else {
        for (const c of pr.candidates) {
          if (typeof c.sys1Probability === 'number' && Number.isFinite(c.sys1Probability)) {
            if (c.isMatchedExcluded) continue;
            calSamples.push({ prob: c.sys1Probability, label: c.isTruePositive ? 1 : 0 });
          }
        }
      }
    }

    const totalBrainTokens = prResults.reduce((s, r) => s + r.brainTokens, 0);
    const totalBrainCalls = prResults.reduce((s, r) => s + (r.brainCalls ?? 0), 0);
    const totalLocalComputeMs = prResults.reduce((s, r) => s + (r.localComputeMs ?? 0), 0);
    const totalJudgeTokens = prResults.reduce((s, r) => s + r.judgeTokens, 0);
    const totalNetDurationMs = prResults.reduce((s, r) => s + r.durationMs, 0);
    const sortedNetMs = prResults.map((r) => r.durationMs).sort((a, b) => a - b);
    const medianNetDurationMsPerPr =
      sortedNetMs.length === 0
        ? 0
        : sortedNetMs.length % 2 === 1
          ? sortedNetMs[Math.floor(sortedNetMs.length / 2)]
          : (sortedNetMs[sortedNetMs.length / 2 - 1] + sortedNetMs[sortedNetMs.length / 2]) / 2;
    const totalWallDurationMs = prResults.reduce((s, r) => s + (r.wallDurationMs ?? r.durationMs), 0);
    const totalExternalWaitMs = prResults.reduce((s, r) => s + (r.externalWaitMs ?? 0), 0);
    const totalFiles = prResults.reduce((s, r) => s + r.totalFiles, 0);
    const triageSkippedFiles = prResults.reduce((s, r) => s + r.triageSkippedFiles, 0);
    const tttRan = prResults.filter((r) => r.tttMetrics?.ran);
    const tttFallbacks = tttRan.filter((r) => r.tttMetrics?.fell_back).length;
    const avgTttDurationMs =
      tttRan.length > 0
        ? tttRan.reduce((s, r) => s + (r.tttMetrics?.duration_ms ?? 0), 0) / tttRan.length
        : 0;

    return {
      runId,
      armId,
      armLabel,
      split,
      specVersion,
      specHash: crypto.createHash('sha256').update(specJson).digest('hex').slice(0, 16),
      createdAt: new Date().toISOString(),
      prCount: prResults.length,
      martianPrCount: martianResults.length,
      cleanPrCount: cleanResults.length,
      profiles,
      cleanMetrics: {
        cleanPrCount: cleanResults.length,
        zeroFpPrCount,
        specificity: cleanResults.length > 0 ? zeroFpPrCount / cleanResults.length : 1,
        totalCleanFp,
        avgFpPerCleanPr: cleanResults.length > 0 ? totalCleanFp / cleanResults.length : 0,
      },
      calibration: computeCalibrationMetrics(calSamples),
      efficiency: {
        totalBrainTokens,
        avgBrainTokensPerPr: prResults.length > 0 ? totalBrainTokens / prResults.length : 0,
        avgBrainCallsPerPr: prResults.length > 0 ? totalBrainCalls / prResults.length : 0,
        avgLocalComputeMsPerPr: prResults.length > 0 ? totalLocalComputeMs / prResults.length : 0,
        totalJudgeTokens,
        avgNetDurationMsPerPr: prResults.length > 0 ? totalNetDurationMs / prResults.length : 0,
        medianNetDurationMsPerPr,
        avgDurationMsPerPr: prResults.length > 0 ? totalWallDurationMs / prResults.length : 0,
        avgExternalWaitMsPerPr: prResults.length > 0 ? totalExternalWaitMs / prResults.length : 0,
        totalFiles,
        triageSkippedFiles,
        triageSkipRate: totalFiles > 0 ? triageSkippedFiles / totalFiles : 0,
        tttRunCount: tttRan.length,
        tttFallbackCount: tttFallbacks,
        avgTttDurationMs,
      },
      prResults,
    };
  }
}

export default MartianEvaluationService;
