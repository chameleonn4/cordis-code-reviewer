/**
 * Cordis Dual-System Review Orchestrator (Agnes Brain + Cerebellum + TTT + L1/L2 Gate).
 *
 * Parses unified PR diffs (from local git or cached Martian `.diff` files) and executes:
 *   1. Deterministic zero-leakage Per-PR TTT auxiliary task construction
 *   2. Sys1 Triage & Context Routing (skipping low-value files)
 *   3. ReviewBrainAgent (System 2, bcilite) focused single-pass deep defect analysis
 *   4. L1 Deterministic Evidence Verifier (structure/file/line/verbatim code/changed scope)
 *   5. Sys1 L2 Calibrated Precision Gatekeeper P(RealBug) + Top-N PR noise budget
 */

import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { Context, Service } from 'cordis';
import type { GitDiffInfo, GitFileChange } from './git.js';
import type { ReviewFinding } from '../../types/index.js';
import type { ContextSnippet } from '../../types/context.js';
import type {
  DualSystemSpec,
  Sys1GateDecision,
  Sys1TTTMetrics,
  Sys1TriageDecision,
} from '../../types/dual-system.js';
import type { Sys1DecisionConfig } from './sys1-decision.js';
import type { ReviewBrainContext } from '../agents/review-brain-agent.js';
import { buildPrTTTAuxTasks } from '../../context/ttt-task-builder.js';
import { Semaphore } from '../../utils/semaphore.js';
import type {} from './sys1-decision.js';
import type {} from './evidence-verifier.js';
import type {} from './review-aggregator.js';
import type {} from './repo-context-retriever.js';
import type {} from '../agents/review-brain-agent.js';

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
}

export interface DualSystemReviewOutput {
  findings: ReviewFinding[];
  l1VerifiedCandidates: ReviewFinding[];
  triageDecisions: Sys1TriageDecision[];
  gateDecisions: Sys1GateDecision[];
  tttMetrics?: Sys1TTTMetrics;
  brainTokens: number;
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
    const errors: string[] = [];

    // 1. Build zero-leakage Per-PR TTT auxiliary tasks
    const tttTasks = buildPrTTTAuxTasks(diff, 8);

    // 2. Sys1 Triage (Cerebellum)
    const effectiveSys1Overrides: Partial<Sys1DecisionConfig> = {
      triageSkipThreshold: spec.triageSkipThreshold,
      gateBugThreshold: spec.gateBugThreshold,
      ...sys1Overrides,
    };

    let triageDecisions: Sys1TriageDecision[] = [];
    let tttMetrics: Sys1TTTMetrics | undefined;

    if (this.ctx.sys1Decision) {
      const triageRes = await this.ctx.sys1Decision.triageFiles(
        prTitle,
        diff,
        tttTasks,
        effectiveSys1Overrides,
      );
      triageDecisions = triageRes.decisions;
      tttMetrics = triageRes.tttMetrics;
    } else {
      triageDecisions = diff.files.map((f) => ({
        filePath: f.path,
        riskTier: 'high',
        reviewProbability: 1,
        contextPolicy: 'diff-only',
        entropy: 0,
        skipped: false,
      }));
    }

    const decisionByPath = new Map(triageDecisions.map((d) => [d.filePath, d]));
    const activeFiles = diff.files.filter((f) => !decisionByPath.get(f.path)?.skipped);
    const triageSkippedFiles = diff.files.length - activeFiles.length;

    // 3. System 2 Deep Review (bcilite ReviewBrainAgent) + Optional Full-Repo Cross-File Context + L1/L2 Gate
    const sem = new Semaphore(concurrency);
    let brainTokens = 0;
    let fullRepoFiles = 0;
    let diffOnlyFiles = 0;
    const allWaitIntervals: Array<[number, number]> = [];
    const allL1Candidates: ReviewFinding[] = [];
    const allAccepted: ReviewFinding[] = [];
    const allGateDecisions: Sys1GateDecision[] = [];

    const canRetrieveRepo = Boolean(this.ctx.repoContextRetriever && repoBarePath && prHeadRef);

    await Promise.all(
      activeFiles.map(async (fileChange) => {
        await sem.acquire();
        try {
          const context = buildDiffAgentContext(fileChange, diff, prTitle, spec);
          const triageDec = decisionByPath.get(fileChange.path);
          const wantsFullRepo =
            canRetrieveRepo &&
            (contextMode === 'full-repo' ||
              (contextMode === 'auto' && triageDec?.riskTier === 'high'));

          if (wantsFullRepo) {
            const retrieved = await this.ctx.repoContextRetriever!.retrieveForFile({
              repoBarePath: repoBarePath!,
              prHeadRef: prHeadRef!,
              fileChange,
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
          } else {
            diffOnlyFiles++;
          }

          const result = await this.ctx.reviewBrainAgent!.review(context);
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
            (f) => this.ctx.evidenceVerifier.verify(context, f).status === 'verified',
          );

          if (l1Verified.length === 0) return;

          // L2 Sys1 Calibrated Precision Gatekeeper
          if (this.ctx.sys1Decision) {
            const gateRes = await this.ctx.sys1Decision.gateFindings(
              prTitle,
              diff,
              fileChange,
              l1Verified,
              tttTasks,
              effectiveSys1Overrides,
            );
            allL1Candidates.push(...gateRes.accepted, ...gateRes.rejected);
            allGateDecisions.push(...gateRes.decisions);
            allAccepted.push(...gateRes.accepted);
            if (!tttMetrics && gateRes.tttMetrics) tttMetrics = gateRes.tttMetrics;
          } else {
            allL1Candidates.push(...l1Verified);
            allAccepted.push(...l1Verified);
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

    // 4. Deterministic aggregation + rank by calibrated P(RealBug) + enforce PR noise cap
    const aggregated = this.ctx.reviewAggregator.aggregate(allAccepted);
    aggregated.sort((a, b) => {
      const pA = (a.metadata?.sys1RealBugProbability as number | undefined) ?? a.metadata?.confidence ?? 0;
      const pB = (b.metadata?.sys1RealBugProbability as number | undefined) ?? b.metadata?.confidence ?? 0;
      return pB - pA;
    });
    const finalFindings = aggregated.slice(0, spec.maxFindingsPerPr);

    const endedAt = Date.now();
    const wallDurationMs = endedAt - startedAt;
    const externalWaitMs = mergeWaitIntervalsDuration(allWaitIntervals, startedAt, endedAt);
    const netDurationMs = Math.max(0, wallDurationMs - externalWaitMs);

    return {
      findings: finalFindings,
      l1VerifiedCandidates: allL1Candidates,
      triageDecisions,
      gateDecisions: allGateDecisions,
      tttMetrics,
      brainTokens,
      durationMs: netDurationMs,
      wallDurationMs,
      externalWaitMs,
      totalFiles: diff.files.length,
      triageSkippedFiles,
      fullRepoFiles,
      diffOnlyFiles,
      errors,
    };
  }
}

export default DualSystemOrchestratorService;
