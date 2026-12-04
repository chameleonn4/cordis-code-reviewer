/**
 * Dual-System Self-Evolving Code Review Types (Cordis × Agnes Architecture).
 */

import type { ReviewFinding } from './index.js';

export type MartianCategory =
  | 'bug'
  | 'security'
  | 'concurrency'
  | 'data'
  | 'api'
  | 'perf'
  | 'test_gap'
  | 'doc_defect'
  | 'style'
  | 'speculative';

export type MartianProfile = 'strict' | 'core' | 'all';

export interface MartianGoldenComment {
  id: string;
  comment: string;
  severity: 'Low' | 'Medium' | 'High' | 'Critical' | string;
  category: MartianCategory | string;
}

export interface MartianPrEntry {
  id: string;
  repo: string;
  language: string;
  split: 'dev' | 'test';
  prTitle: string;
  url: string;
  originalUrl?: string | null;
  isClean: boolean;
  goldenComments: MartianGoldenComment[];
  fileCount?: number;
  changedLinesTotal?: number;
  diffFile?: string;
  diffMissing?: boolean;
  repoBarePath?: string;
  prHeadRef?: string;
}

export interface MartianSplitDataset {
  version: string;
  createdAt: string;
  counts: {
    total: number;
    martianDev: number;
    martianTest: number;
    cleanDev: number;
    cleanTest: number;
    goldenCommentsTotal: number;
  };
  entries: MartianPrEntry[];
}

export interface Sys1OptionSpec {
  label: string;
  description: string;
}

export interface TTTAuxTask {
  prompt: string;
  options: Sys1OptionSpec[];
  correct_index: number;
  kind?: 'file_attribution' | 'polarity' | 'changed_line' | 'guard_fact';
}

export interface Sys1TTTConfig {
  enabled: boolean;
  steps?: number;
  lr?: number;
  num_last_rmsnorm_layers?: number;
  alpha_cons?: number;
  beta_anchor?: number;
  gamma_l2?: number;
  max_grad_norm?: number;
  max_drift_l2?: number;
  max_seconds?: number;
}

export interface Sys1TTTMetrics {
  ran: boolean;
  fell_back: boolean;
  fallback_reason?: string | null;
  steps_completed: number;
  num_tasks: number;
  num_updated_params: number;
  initial_loss?: number | null;
  final_loss?: number | null;
  param_drift_l2: number;
  duration_ms: number;
}

export interface Sys1TriageDecision {
  filePath: string;
  riskTier: 'skip' | 'low' | 'high';
  reviewProbability: number;
  /** Calibrated P(high) risk score used for relative top-ratio full-repo routing. */
  highRiskProbability?: number;
  contextPolicy: 'diff-only' | 'file' | 'related-file';
  entropy: number;
  skipped: boolean;
  rawProbabilities?: Record<string, number>;
}

export interface Sys1GateDecision {
  findingId: string;
  filePath: string;
  line: number;
  realBugProbability: number;
  rawRealBugProbability?: number;
  /** Initial P(real_bug) before gray-zone 1-hop verification (if re-judged). */
  initialProbability?: number;
  /** Whether this finding entered the gray-zone 1-hop tool verification path. */
  grayZoneVerified?: boolean;
  entropy: number;
  accepted: boolean;
  threshold: number;
}

export interface DualSystemSpec {
  version: string;
  iteration: number;
  parentVersion?: string;
  rationale: string;
  /** Core system instructions for the ReviewBrain LLM (bcilite) */
  brainSystemPrompt: string;
  /** Brain generation mode: 'precision' (V2) vs 'high-recall' (V3 no hard cap / no self-censoring) */
  hunterMode?: 'precision' | 'high-recall';
  /** Negative constraints & repo-level false-positive suppression rules evolved by RSI */
  negativeConstraints: string[];
  /** Focused defect patterns to prioritize */
  defectFocusHints: string[];
  /** Sys1 triage threshold: files with P(skip) > triageSkipThreshold are skipped */
  triageSkipThreshold: number;
  /** Sys1 gate threshold: candidate findings with P(real_bug) >= gateBugThreshold pass */
  gateBugThreshold: number;
  /** Three-zone L2 gate lower bound (below = reject; [low, high) = gray-zone 1-hop verify) */
  gateLowThreshold?: number;
  /** Three-zone L2 gate upper bound (>= high = direct accept) */
  gateHighThreshold?: number;
  /** Top fraction of active code files in a PR routed to full-repo context (e.g. 0.5) */
  fullRepoTopRatio?: number;
  /** Minimum P(high) to unconditionally route a code file to full-repo */
  fullRepoMinProb?: number;
  /** Hard cap on findings emitted per PR after ranking by calibrated probability */
  maxFindingsPerPr: number;
  /** Hard cap on findings emitted per file (ignored in prompt when hunterMode === 'high-recall') */
  maxFindingsPerFile: number;
  /** Optional feature flags for V3/V4 retrieval routes */
  enableFindRelevant?: boolean;
  /** V4 PR-level Critic thresholds (calibrated on Dev 5-Fold CV for Day-N) */
  criticConfirmThreshold?: number;
  criticWarningThreshold?: number;
  criticWatchlistThreshold?: number;
}

export interface ExperimentArmConfig {
  armId: 'E0' | 'E1' | 'E2' | 'E3' | 'E4' | 'E5';
  label: string;
  useSys1: boolean;
  debias: boolean;
  useLora: boolean;
  enableTtt: boolean;
  spec: DualSystemSpec;
}

export interface CandidateEvaluationRecord {
  candidateIndex: number;
  finding: ReviewFinding;
  dedupGroupId: number;
  isGroupRepresentative: boolean;
  matchedGoldenIds: string[];
  isTruePositive: boolean;
  isMatchedExcluded: boolean;
  sys1Probability?: number;
}

export interface CalibrationSampleRecord {
  prob: number;
  label: 0 | 1;
  accepted: boolean;
  filePath: string;
}

export interface PrMartianEvaluation {
  prId: string;
  repo: string;
  language: string;
  split: 'dev' | 'test';
  isClean: boolean;
  generatedCount: number;
  dedupGroupCount: number;
  goldenCount: number;
  dedupGroups: number[][];
  candidates: CandidateEvaluationRecord[];
  /** Full un-truncated L1 candidate calibration records (both L2-accepted and L2-rejected). */
  calibrationSamples?: CalibrationSampleRecord[];
  matchedGoldenIds: string[];
  missedGoldenComments: MartianGoldenComment[];
  profileScores: Record<MartianProfile, { tp: number; fp: number; fn: number; matchedExcluded: number }>;
  cleanPassed: boolean;
  brainTokens: number;
  /** Number of Brain LLM API calls made for this PR (load-invariant workload metric). */
  brainCalls?: number;
  /** Local compute time (ms): Triage + Repo/BM25/find_relevant + L2 Gate + Gray-Zone 1-Hop + TTT. */
  localComputeMs?: number;
  judgeTokens: number;
  /** Net end-to-end review duration excluding external 429 cooldown & transient network backoff waits. */
  durationMs: number;
  /** Raw wall-clock duration including external waits. */
  wallDurationMs?: number;
  /** Merged union duration (ms) spent waiting on external 429 / network backoff during brain calls. */
  externalWaitMs?: number;
  triageSkippedFiles: number;
  totalFiles: number;
  tttMetrics?: Sys1TTTMetrics;
  triageDecisions?: Sys1TriageDecision[];
  gateDecisions: Sys1GateDecision[];
  errors: string[];
}

export interface CalibrationMetrics {
  sampleCount: number;
  positiveCount: number;
  ece: number;
  brierScore: number;
  auroc: number | null;
}

export interface AggregateMartianReport {
  runId: string;
  armId: string;
  armLabel: string;
  split: 'dev' | 'test';
  specVersion: string;
  specHash: string;
  createdAt: string;
  prCount: number;
  martianPrCount: number;
  cleanPrCount: number;
  profiles: Record<
    MartianProfile,
    {
      tp: number;
      fp: number;
      fn: number;
      matchedExcluded: number;
      precision: number;
      recall: number;
      f1: number;
      f05: number;
    }
  >;
  cleanMetrics: {
    cleanPrCount: number;
    zeroFpPrCount: number;
    specificity: number;
    totalCleanFp: number;
    avgFpPerCleanPr: number;
  };
  calibration: CalibrationMetrics;
  efficiency: {
    totalBrainTokens: number;
    avgBrainTokensPerPr: number;
    /** Average Brain LLM API calls per PR (100% invariant to gateway latency & concurrency). */
    avgBrainCallsPerPr?: number;
    /** Average local GPU/git compute time per PR (ms), completely decoupled from external API jitter. */
    avgLocalComputeMsPerPr?: number;
    totalJudgeTokens: number;
    /** Primary latency metric: average net review duration per PR (excluding 429, 5xx & 90s timeout waits). */
    avgNetDurationMsPerPr: number;
    /** Median (P50) net review duration per PR — robust against single-request network outliers. */
    medianNetDurationMsPerPr?: number;
    /** Raw wall-clock duration per PR (including external waits). */
    avgDurationMsPerPr: number;
    avgExternalWaitMsPerPr: number;
    totalFiles: number;
    triageSkippedFiles: number;
    triageSkipRate: number;
    tttRunCount: number;
    tttFallbackCount: number;
    avgTttDurationMs: number;
  };
  prResults: PrMartianEvaluation[];
}

export interface RsiIterationRecord {
  iteration: number;
  candidateSpecVersion: string;
  parentSpecVersion: string;
  promoted: boolean;
  promotionReason: string;
  devCoreF1: number;
  devStrictF1: number;
  devPrecision: number;
  devRecall: number;
  devCleanSpecificity: number;
  rationale: string;
  specPath: string;
}

export type CriticVerdict = 'confirm' | 'reject' | 'duplicate';
export type CriticTier = 'inline' | 'watchlist' | 'rejected';

export interface CriticDecision {
  findingId: string;
  filePath: string;
  line: number;
  verdict: CriticVerdict;
  confidence: number;
  reason: string;
  triggerPath?: string;
  mergedIntoId?: string;
  tier: CriticTier;
  thresholdApplied: number;
}

export interface PrRiskNavigation {
  totalChangedFiles: number;
  activeFiles: string[];
  highRiskModules: Array<{ path: string; additions: number; deletions: number }>;
  skippedFiles: string[];
  crossFileSummary: string;
}
