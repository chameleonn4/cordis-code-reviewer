/**
 * Cordis Dual-System Review Orchestrator (Agnes Brain + Cerebellum + L1/L2 Gate).
 *
 * Parses unified PR diffs (from local git or cached Martian `.diff` files) and executes:
 *   1. Sys1 Triage & Context Routing (skipping low-value files)
 *   2. ReviewBrainAgent (System 2) focused single-pass deep defect analysis
 *   3. L1 Deterministic Evidence Verifier (structure/file/line/verbatim code/changed scope)
 *   4. Sys1 L2 Calibrated Precision Gatekeeper P(RealBug) + Top-N PR noise budget
 */

import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { Context, Service } from 'cordis';
import type { GitDiffInfo, GitFileChange } from './git.js';
import type { ReviewFinding } from '../../types/index.js';
import type { ContextSnippet } from '../../types/context.js';
import type {
  CriticDecision,
  DualSystemSpec,
  PrRiskNavigation,
  Sys1GateDecision,
  Sys1TriageDecision,
} from '../../types/dual-system.js';
import type { Sys1DecisionConfig } from './sys1-decision.js';
import type { ReviewBrainContext } from '../agents/review-brain-agent.js';
import { Semaphore } from '../../utils/semaphore.js';
import {
  ANTI_HALLUCINATION_ONLY_OPTIONS,
  RELAXED_VERIFY_OPTIONS,
} from './evidence-verifier.js';
import {
  buildHolisticPrSiblingContext,
  buildPrChangeMap,
} from './repo-context-retriever.js';
import type {} from './sys1-decision.js';
import type {} from './evidence-verifier.js';
import type {} from './review-aggregator.js';
import type {} from './repo-context-retriever.js';
import type {} from './review-critic.js';
import type {} from '../agents/review-brain-agent.js';

const NON_CODE_FILE_RE = /\.(?:md|mdx|txt|rst|json|ya?ml|toml|svg|po|pot|html|xml|lock)$/i;
const NON_CODE_FILE_V3_RE = /\.(?:md|mdx|txt|rst|json|ya?ml|toml|css|scss|less|svg|po|pot|html|xml|lock)$/i;

export interface DualSystemReviewOptions {
  prTitle: string;
  spec: DualSystemSpec;
  sys1Overrides?: Partial<Sys1DecisionConfig>;
  concurrency?: number;
  /** Optional local bare repo directory (`--git-dir`) for full-repo cross-file retrieval. */
  repoBarePath?: string;
  /** Optional Git ref for the PR head snapshot (e.g., `refs/pr/8087`). */
  prHeadRef?: string;
  /**
   * Context retrieval mode:
   * - `diff-only`: M0 baseline (no repo retrieval)
   * - `full-repo`: M1 baseline (full head file + cross-file callers/callees on every active file)
   * - `auto`: Dynamic 3-way routing via Sys1 triage (`skip` / `diff-only` / `full-repo`)
   */
  contextMode?: 'diff-only' | 'full-repo' | 'auto';
  /** V3 generation mode override ('precision' vs 'high-recall'). */
  hunterMode?: 'precision' | 'high-recall';
  /** Inject compact PR-wide Cross-File Change Map into active files. */
  enablePrChangeMap?: boolean;
  /** Fraction of active code files routed to full-repo by relative risk rank (e.g. 0.5). */
  fullRepoTopRatio?: number;
  /** Keep all active code files on full-repo when PR active file count <= this threshold (e.g. 10). */
  fullRepoAlwaysBelowFiles?: number;
  /** Minimum P(high) threshold to trigger full-repo regardless of relative rank. */
  fullRepoMinProb?: number;
  /** Enable V3 Route 1: Two-stage BM25 -> Sys1 find_relevant semantic cross-file retrieval. */
  enableFindRelevant?: boolean;
  /** Context retrieval profile ('bare' target-only vs 'v3' legacy vs 'v4' 128K multilingual). Default 'v4'. */
  retrievalProfile?: 'bare' | 'v3' | 'v4';
  /** Enable V4 Stage-3 PR-level adversarial Skeptical Critic. */
  enableCritic?: boolean;
  /** Skip Sys1 L2 Gatekeeper (keep Sys1 only for triage when Critic handles precision). */
  skipSys1Gate?: boolean;
  /** L1 evidence gate strictness ('relaxed' default vs 'anti-hallucination-only'). */
  l1Mode?: 'relaxed' | 'anti-hallucination-only';
  /** Optional Critic threshold overrides. */
  criticOptions?: {
    confirmThreshold?: number;
    warningThreshold?: number;
    watchlistThreshold?: number;
  };
}

export interface DualSystemReviewOutput {
  findings: ReviewFinding[];
  watchlistFindings?: ReviewFinding[];
  l1VerifiedCandidates: ReviewFinding[];
  triageDecisions: Sys1TriageDecision[];
  gateDecisions: Sys1GateDecision[];
  criticDecisions?: CriticDecision[];
  prRiskNavigation?: PrRiskNavigation;
  brainTokens: number;
  brainCalls: number;
  criticTokens?: number;
  criticCalls?: number;
  localComputeMs: number;
  /** Net end-to-end duration (ms) excluding external 429 cooldown & transient network backoff waits. */
  durationMs: number;
  /** Raw wall-clock duration (ms) including external waits. */
  wallDurationMs: number;
  /** Merged union of external wait intervals (ms) so concurrent waits are never double-subtracted. */
  externalWaitMs: number;
  totalFiles: number;
  triageSkippedFiles: number;
  fullRepoFiles: number;
  diffOnlyFiles: number;
  /** V3 Agnes routing telemetry */
  findRelevantFiles?: number;
  findRelevantSnippetsKept?: number;
  errors: string[];
}

/**
 * Compute exact total duration of possibly overlapping [startMs, endMs] intervals
 * clipped to [windowStart, windowEnd]. Prevents double-subtraction under concurrency.
 */
export function mergeWaitIntervalsDuration(
  intervals: ReadonlyArray<[number, number]>,
  windowStart?: number,
  windowEnd?: number,
): number {
  const clipped: Array<[number, number]> = [];
  for (const [rawStart, rawEnd] of intervals) {
    const start = windowStart !== undefined ? Math.max(rawStart, windowStart) : rawStart;
    const end = windowEnd !== undefined ? Math.min(rawEnd, windowEnd) : rawEnd;
    if (end > start) clipped.push([start, end]);
  }
  if (clipped.length === 0) return 0;
  clipped.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [curStart, curEnd] = clipped[0];
  for (let i = 1; i < clipped.length; i++) {
    const [s, e] = clipped[i];
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  total += curEnd - curStart;
  return total;
}

/**
 * Parse a standard unified diff (`git diff` / GitHub `.diff`) into GitDiffInfo
 * with accurate head-side line numbers and changedLines so L1 EvidenceVerifier works identically.
 */
export function parseUnifiedDiff(diffText: string, repoId = 'martian-pr'): GitDiffInfo {
  const files: GitFileChange[] = [];
  const rawChunks = diffText.split(/^diff --git /m).slice(1);

  for (const chunk of rawChunks) {
    const lines = chunk.split('\n');
    const header = lines[0] ?? '';
    const m = header.match(/^a\/(.+?) b\/(.+)$/);
    const filePath = (m ? m[2] : 'unknown').trim();
    const isDeleted = lines.some((l) => l.startsWith('+++ /dev/null'));
    const isAdded = lines.some((l) => l.startsWith('--- /dev/null'));
    const isBinary = lines.some((l) => l.startsWith('Binary files '));
    if (isBinary) continue;

    let additions = 0;
    let deletions = 0;
    const changedLines: number[] = [];
    const deletionAnchorSet = new Set<number>();
    let currentNewLine = 0;

    for (const line of lines) {
      const hunkMatch = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunkMatch) {
        currentNewLine = Number.parseInt(hunkMatch[1], 10);
        continue;
      }
      if (currentNewLine <= 0) continue;
      if (line.startsWith('+') && !line.startsWith('+++')) {
        additions++;
        changedLines.push(currentNewLine);
        currentNewLine++;
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        deletions++;
        deletionAnchorSet.add(currentNewLine);
      } else if (line.startsWith(' ')) {
        currentNewLine++;
      }
    }

    files.push({
      path: filePath,
      type: isDeleted ? 'deleted' : isAdded ? 'added' : 'modified',
      diff: `diff --git ${chunk}`,
      additions,
      deletions,
      changedLines,
      deletionAnchorLines: [...deletionAnchorSet],
    });
  }

  return {
    repositoryPath: repoId,
    baseCommit: 'base',
    headCommit: 'head',
    files,
    totalAdditions: files.reduce((s, f) => s + f.additions, 0),
    totalDeletions: files.reduce((s, f) => s + f.deletions, 0),
  };
}

function buildDiffAgentContext(
  change: GitFileChange,
  diff: GitDiffInfo,
  prTitle: string,
  spec: DualSystemSpec,
): ReviewBrainContext {
  const lines = (change.diff ?? '').split('\n');
  const snippets: ContextSnippet[] = [];

  let curStart = 0;
  let buf: string[] = [];

  const flush = () => {
    if (curStart > 0 && buf.length > 0) {
      const content = buf.join('\n');
      const endLine = curStart + buf.length - 1;
      const side: 'head' | 'base' = change.type === 'deleted' ? 'base' : 'head';
      const contentHash = createHash('sha256').update(content).digest('hex');
      snippets.push({
        id: `diff:${change.path}:${side}:${curStart}-${endLine}:${contentHash.slice(0, 12)}`,
        kind: 'diff',
        content,
        reason: { code: 'changed-hunk', detail: 'Unified PR diff hunk' },
        source: {
          path: change.path,
          side,
          revision: side === 'base' ? diff.baseCommit : (diff.headCommit ?? 'head'),
          startLine: curStart,
          endLine,
          contentHash,
        },
      });
    }
    curStart = 0;
    buf = [];
  };

  for (const line of lines) {
    const hunkMatch = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkMatch) {
      flush();
      curStart = Number.parseInt(change.type === 'deleted' ? hunkMatch[1] : hunkMatch[2], 10);
      continue;
    }
    if (curStart <= 0) continue;
    if (change.type === 'deleted') {
      if ((line.startsWith('-') && !line.startsWith('---')) || line.startsWith(' ')) {
        buf.push(line.slice(1));
      }
    } else {
      if ((line.startsWith('+') && !line.startsWith('+++')) || line.startsWith(' ')) {
        buf.push(line.slice(1));
      }
    }
  }
  flush();

  return {
    filePath: change.path,
    relativePath: change.path,
    extension: extname(change.path),
    policy: { id: 'dual-system-diff', version: '1.0.0' },
    snippets,
    diagnostics: [],
    changeType: change.type,
    changedLines: change.changedLines,
    deletionAnchorLines: change.deletionAnchorLines,
    additions: change.additions,
    deletions: change.deletions,
    prTitle,
    dualSystemSpec: spec,
  };
}

declare module 'cordis' {
  interface Context {
    dualSystemOrchestrator?: DualSystemOrchestratorService;
  }
}

export class DualSystemOrchestratorService extends Service {
  static [Service.provide] = 'dualSystemOrchestrator';
  static inject = {
    reviewBrainAgent: { required: true },
    evidenceVerifier: { required: true },
    reviewAggregator: { required: true },
    sys1Decision: { required: false },
    repoContextRetriever: { required: false },
    reviewCritic: { required: false },
  };

  constructor(ctx: Context) {
    super(ctx, {});
  }

  async reviewPrDiff(
    diff: GitDiffInfo,
    options: DualSystemReviewOptions,
  ): Promise<DualSystemReviewOutput> {
    const startedAt = Date.now();
    const {
      prTitle,
      spec,
      sys1Overrides,
      concurrency = 10,
      repoBarePath,
      prHeadRef,
      contextMode = 'auto',
    } = options;
    const hunterMode = options.hunterMode ?? spec.hunterMode ?? 'precision';
    const isV3 = hunterMode === 'high-recall';
    const enablePrChangeMap = options.enablePrChangeMap ?? isV3;
    const fullRepoTopRatio = options.fullRepoTopRatio ?? spec.fullRepoTopRatio ?? (isV3 ? 0.5 : undefined);
    const fullRepoAlwaysBelowFiles = options.fullRepoAlwaysBelowFiles ?? 0;
    const fullRepoMinProb = options.fullRepoMinProb ?? spec.fullRepoMinProb ?? (isV3 ? 0.3 : 0.4);
    const enableFindRelevant = options.enableFindRelevant ?? spec.enableFindRelevant ?? false;
    const retrievalProfile = options.retrievalProfile ?? 'v4';
    const enableCritic = options.enableCritic ?? false;
    const skipSys1Gate = options.skipSys1Gate ?? enableCritic;
    const l1Mode = options.l1Mode ?? 'relaxed';
    const l1VerifyOpts =
      l1Mode === 'anti-hallucination-only' ? ANTI_HALLUCINATION_ONLY_OPTIONS : RELAXED_VERIFY_OPTIONS;
    const isV4Retrieval = retrievalProfile === 'v4';
    const nonCodeRe = isV4Retrieval ? NON_CODE_FILE_RE : NON_CODE_FILE_V3_RE;
    const errors: string[] = [];
    let localComputeMs = 0;

    // 1. Sys1 Triage (Cerebellum — pure single forward pass, online TTT disabled in V4)
    const effectiveSys1Overrides: Partial<Sys1DecisionConfig> = {
      triageSkipThreshold: spec.triageSkipThreshold,
      gateBugThreshold: spec.gateBugThreshold,
      ...sys1Overrides,
      enableTtt: false,
    };

    let triageDecisions: Sys1TriageDecision[] = [];

    if (this.ctx.sys1Decision) {
      const triageStart = Date.now();
      const triageRes = await this.ctx.sys1Decision.triageFiles(
        prTitle,
        diff,
        [],
        effectiveSys1Overrides,
      );
      localComputeMs += Date.now() - triageStart;
      triageDecisions = triageRes.decisions;
    } else {
      triageDecisions = diff.files.map((f) => ({
        filePath: f.path,
        riskTier: 'high',
        reviewProbability: 1,
        highRiskProbability: 1,
        contextPolicy: 'diff-only',
        entropy: 0,
        skipped: false,
      }));
    }

    const decisionByPath = new Map(triageDecisions.map((d) => [d.filePath, d]));
    const activeFiles = diff.files.filter((f) => !decisionByPath.get(f.path)?.skipped);
    const skippedFiles = diff.files.filter((f) => decisionByPath.get(f.path)?.skipped).map((f) => f.path);
    const triageSkippedFiles = diff.files.length - activeFiles.length;

    // Layer 1: Zero-token PR Risk Navigation Summary
    const prRiskNavigation: PrRiskNavigation = {
      totalChangedFiles: diff.files.length,
      activeFiles: activeFiles.map((f) => f.path),
      highRiskModules: [...activeFiles]
        .sort((a, b) => (b.additions + b.deletions) - (a.additions + a.deletions))
        .slice(0, 8)
        .map((f) => ({ path: f.path, additions: f.additions, deletions: f.deletions })),
      skippedFiles,
      crossFileSummary: buildPrChangeMap(diff, undefined, 2400, 24, 2),
    };

    // 2B. Determine activated full-repo file set (probability + PR-relative top-ratio rank)
    const fullRepoPathSet = new Set<string>();
    if (contextMode === 'auto' && fullRepoTopRatio !== undefined) {
      const activeCodeFiles = activeFiles.filter((f) => !nonCodeRe.test(f.path));
      const rankedCode = [...activeCodeFiles].sort((a, b) => {
        const pA = decisionByPath.get(a.path)?.highRiskProbability ?? 0;
        const pB = decisionByPath.get(b.path)?.highRiskProbability ?? 0;
        if (Math.abs(pB - pA) > 1e-6) return pB - pA;
        return (b.additions + b.deletions) - (a.additions + a.deletions);
      });
      const topCount =
        fullRepoAlwaysBelowFiles > 0 && rankedCode.length <= fullRepoAlwaysBelowFiles
          ? rankedCode.length
          : fullRepoTopRatio > 0 && rankedCode.length > 0
            ? Math.max(1, Math.ceil(rankedCode.length * fullRepoTopRatio))
            : 0;
      for (let i = 0; i < rankedCode.length; i++) {
        const f = rankedCode[i];
        const pHigh = decisionByPath.get(f.path)?.highRiskProbability ?? 0;
        if (i < topCount || pHigh >= fullRepoMinProb) {
          fullRepoPathSet.add(f.path);
        }
      }
    }

    // 3. System 2 Deep Review (bcilite ReviewBrainAgent) + Full-Repo / Two-Stage find_relevant + L1 Gate
    const sem = new Semaphore(concurrency);
    let brainTokens = 0;
    let brainCalls = 0;
    let fullRepoFiles = 0;
    let diffOnlyFiles = 0;
    let findRelevantFiles = 0;
    let findRelevantSnippetsKept = 0;
    const allWaitIntervals: Array<[number, number]> = [];
    const localRetrieveIntervals: Array<[number, number]> = [];
    const rawL1Candidates: ReviewFinding[] = [];
    const allL1Candidates: ReviewFinding[] = [];
    const allAccepted: ReviewFinding[] = [];
    const allGateDecisions: Sys1GateDecision[] = [];

    const canRetrieveRepo = Boolean(this.ctx.repoContextRetriever && repoBarePath && prHeadRef);

    await Promise.all(
      activeFiles.map(async (fileChange) => {
        await sem.acquire();
        try {
          const context = buildDiffAgentContext(fileChange, diff, prTitle, spec);
          context.hunterMode = hunterMode;
          context.l1Mode = l1Mode;
          if (enablePrChangeMap) {
            const changeMap = isV4Retrieval
              ? buildPrChangeMap(diff, fileChange.path, 4000, 32, 3)
              : buildPrChangeMap(diff, fileChange.path);
            if (changeMap) context.prChangeMap = changeMap;
          }
          if (isV4Retrieval) {
            const holistic = buildHolisticPrSiblingContext(diff, fileChange.path);
            if (holistic) context.prHolisticDiff = holistic;
          }

          const triageDec = decisionByPath.get(fileChange.path);
          const wantsFullRepo =
            canRetrieveRepo &&
            (contextMode === 'full-repo' ||
              (contextMode === 'auto' &&
                (fullRepoTopRatio !== undefined
                  ? fullRepoPathSet.has(fileChange.path)
                  : triageDec?.riskTier === 'high')));

          if (wantsFullRepo) {
            const retStart = Date.now();
            if (enableFindRelevant && this.ctx.sys1Decision) {
              // V3 Route 1: Two-Stage Retrieval (In-memory BM25 Top-12 -> Sys1 karpo-4B find_relevant rerank)
              const pool = await this.ctx.repoContextRetriever!.retrieveCandidatePoolForFile({
                repoBarePath: repoBarePath!,
                prHeadRef: prHeadRef!,
                fileChange,
                diff,
              });
              if (pool.headSnippets.length > 0) {
                context.snippets.push(...pool.headSnippets);
              }
              let crossSnippets: ContextSnippet[] = [];
              if (pool.candidates.length > 0) {
                try {
                  const findRes = await this.ctx.sys1Decision.findRelevantSnippets(
                    prTitle,
                    fileChange,
                    pool.candidates,
                    effectiveSys1Overrides,
                  );
                  findRelevantFiles++;
                  if (findRes.selected.length > 0) {
                    crossSnippets = await this.ctx.repoContextRetriever!.materializeCandidates({
                      repoBarePath: repoBarePath!,
                      prHeadRef: prHeadRef!,
                      selected: findRes.selected,
                    });
                    findRelevantSnippetsKept += crossSnippets.length;
                    context.snippets.push(...crossSnippets);
                  }
                } catch (err) {
                  errors.push(
                    `find_relevant(${fileChange.path}): ${err instanceof Error ? err.message : String(err)}`,
                  );
                  // Fallback to top-4 BM25 candidates on Sys1 error
                  crossSnippets = await this.ctx.repoContextRetriever!.materializeCandidates({
                    repoBarePath: repoBarePath!,
                    prHeadRef: prHeadRef!,
                    selected: pool.candidates.slice(0, 4),
                    maxCrossFileSnippets: 4,
                  });
                  context.snippets.push(...crossSnippets);
                }
              }
              if (pool.headSnippets.length > 0 || crossSnippets.length > 0) {
                context.policy = { id: 'dual-system-find-relevant', version: '3.0.0' };
                fullRepoFiles++;
              } else {
                diffOnlyFiles++;
              }
              if (pool.diagnostics.length > 0) {
                context.diagnostics.push(...pool.diagnostics);
              }
            } else {
              const retrieved = await this.ctx.repoContextRetriever!.retrieveForFile({
                repoBarePath: repoBarePath!,
                prHeadRef: prHeadRef!,
                fileChange,
                retrievalProfile,
              });
              if (retrieved.snippets.length > 0) {
                context.snippets.push(...retrieved.snippets);
                context.policy = { id: 'dual-system-full-repo', version: '2.0.0' };
                fullRepoFiles++;
              } else {
                diffOnlyFiles++;
              }
              if (retrieved.diagnostics.length > 0) {
                context.diagnostics.push(...retrieved.diagnostics);
              }
            }
            localRetrieveIntervals.push([retStart, Date.now()]);
          } else {
            diffOnlyFiles++;
          }

          const result = await this.ctx.reviewBrainAgent!.review(context);
          brainCalls += (result.llmMetrics ?? []).length || 1;
          brainTokens += (result.llmMetrics ?? []).reduce(
            (s, m) => s + (m.totalTokens ?? 0),
            0,
          );
          for (const m of result.llmMetrics ?? []) {
            if (m.externalWaitIntervals?.length) {
              allWaitIntervals.push(...m.externalWaitIntervals);
            }
          }
          if (!result.success) {
            errors.push(`brain(${fileChange.path}): ${result.error ?? 'failed'}`);
            return;
          }

          // L1 Deterministic Evidence Gate
          const l1Verified = (result.candidates ?? result.findings).filter(
            (f) => this.ctx.evidenceVerifier.verify(context, f, l1VerifyOpts).status === 'verified',
          );

          if (l1Verified.length > 0) {
            rawL1Candidates.push(...l1Verified);
          }
        } catch (err) {
          errors.push(
            `file(${fileChange.path}): ${err instanceof Error ? err.message : String(err)}`,
          );
        } finally {
          sem.release();
        }
      }),
    );

    localComputeMs += mergeWaitIntervalsDuration(localRetrieveIntervals);

    // Deterministically sort raw L1 candidates by (file, line, message) so concurrent completion order
    // NEVER alters batch ordering, prefix framing, or Sys1 probability scores.
    rawL1Candidates.sort((a, b) => {
      const fileCmp = a.file.localeCompare(b.file);
      if (fileCmp !== 0) return fileCmp;
      const lineCmp = (a.startLine ?? a.line ?? 0) - (b.startLine ?? b.line ?? 0);
      if (lineCmp !== 0) return lineCmp;
      return (a.message ?? '').localeCompare(b.message ?? '');
    });

    let criticTokens = 0;
    let criticCalls = 0;
    let watchlistFindings: ReviewFinding[] = [];
    let criticDecisions: CriticDecision[] = [];

    // 4. PR-level Stage-3 Skeptical Critic (V4) OR legacy L2 Sys1 Gatekeeper
    if (rawL1Candidates.length > 0) {
      if (enableCritic && this.ctx.reviewCritic) {
        const confirmThreshold = options.criticOptions?.confirmThreshold ?? spec.criticConfirmThreshold ?? 0.5;
        const warningThreshold =
          options.criticOptions?.warningThreshold ?? spec.criticWarningThreshold ?? confirmThreshold;
        const watchlistThreshold =
          options.criticOptions?.watchlistThreshold ?? spec.criticWatchlistThreshold ?? 0.3;
        const criticRes = await this.ctx.reviewCritic.critiquePrCandidates({
          prTitle,
          diff,
          candidates: rawL1Candidates,
          repoBarePath,
          prHeadRef,
          confirmThreshold,
          warningThreshold,
          watchlistThreshold,
        });
        criticTokens = criticRes.criticTokens;
        criticCalls = criticRes.criticCalls;
        brainTokens += criticRes.criticTokens;
        brainCalls += criticRes.criticCalls;
        if (criticRes.externalWaitIntervals.length > 0) {
          allWaitIntervals.push(...criticRes.externalWaitIntervals);
        }
        if (criticRes.errors.length > 0) {
          errors.push(...criticRes.errors);
        }
        allL1Candidates.push(
          ...criticRes.inlineFindings,
          ...criticRes.watchlistFindings,
          ...criticRes.rejectedFindings,
        );
        watchlistFindings = criticRes.watchlistFindings;
        criticDecisions = criticRes.decisions;
        allAccepted.push(...criticRes.inlineFindings);
      } else if (!skipSys1Gate && this.ctx.sys1Decision) {
        try {
          const gateStart = Date.now();
          const gateRes = await this.ctx.sys1Decision.gatePrFindings(
            prTitle,
            diff,
            rawL1Candidates,
            [],
            effectiveSys1Overrides,
          );
          localComputeMs += Date.now() - gateStart;

          allL1Candidates.push(...gateRes.accepted, ...gateRes.rejected);
          allGateDecisions.push(...gateRes.decisions);
          allAccepted.push(...gateRes.accepted);
        } catch (err) {
          errors.push(`gate(pr): ${err instanceof Error ? err.message : String(err)}`);
          allL1Candidates.push(...rawL1Candidates);
          allAccepted.push(...rawL1Candidates);
        }
      } else {
        allL1Candidates.push(...rawL1Candidates);
        allAccepted.push(...rawL1Candidates);
      }
    }

    // 5. Deterministic aggregation + TP-priority composite ranking + enforce PR noise cap
    const aggregated = this.ctx.reviewAggregator.aggregate(allAccepted);
    const sevBonus: Record<string, number> = { critical: 0.04, error: 0.02, warning: 0, info: -0.04 };
    const sevOrder: Record<string, number> = { critical: 0, error: 1, warning: 2, info: 3 };
    const testFileRe = /(?:_test\.|\.test\.|\.spec\.|(?:^|\/)tests?\/|(?:^|\/)specs?\/)/i;
    const baseConf = (f: ReviewFinding): number =>
      (f.metadata?.criticConfidence as number | undefined) ??
      (f.metadata?.sys1RealBugProbability as number | undefined) ??
      f.metadata?.confidence ??
      0;
    aggregated.sort((a, b) => {
      const scoreA = baseConf(a) + (sevBonus[a.severity] ?? 0) + (testFileRe.test(a.file) ? -0.08 : 0);
      const scoreB = baseConf(b) + (sevBonus[b.severity] ?? 0) + (testFileRe.test(b.file) ? -0.08 : 0);
      if (scoreB !== scoreA) return scoreB - scoreA;
      const cDiff = baseConf(b) - baseConf(a);
      if (cDiff !== 0) return cDiff;
      return (sevOrder[a.severity] ?? 9) - (sevOrder[b.severity] ?? 9);
    });
    const finalFindings = aggregated.slice(0, spec.maxFindingsPerPr);

    const endedAt = Date.now();
    const wallDurationMs = endedAt - startedAt;
    const externalWaitMs = mergeWaitIntervalsDuration(allWaitIntervals, startedAt, endedAt);
    const netDurationMs = Math.max(0, wallDurationMs - externalWaitMs);

    return {
      findings: finalFindings,
      watchlistFindings,
      l1VerifiedCandidates: allL1Candidates,
      triageDecisions,
      gateDecisions: allGateDecisions,
      criticDecisions,
      prRiskNavigation,
      brainTokens,
      brainCalls,
      criticTokens,
      criticCalls,
      localComputeMs,
      durationMs: netDurationMs,
      wallDurationMs,
      externalWaitMs,
      totalFiles: diff.files.length,
      triageSkippedFiles,
      fullRepoFiles,
      diffOnlyFiles,
      findRelevantFiles,
      findRelevantSnippetsKept,
      errors,
    };
  }
}

export default DualSystemOrchestratorService;
