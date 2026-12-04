/**
 * Cordis System-1 Decision Service (Cerebellum / 小脑插件).
 *
 * Connects to the local Python FastAPI Sys1 Engine (Qwen3-4B BF16 on RTX 5070 Ti)
 * to perform:
 *   1. File/Hunk Risk Triage & Context Policy Routing
 *   2. Calibrated P(RealBug | diff, finding, evidence) Precision Gatekeeping
 *   3. Optional Per-PR Ephemeral RMSNorm Test-Time Training (TTT)
 *
 * Supports clean ablation toggles:
 *   - enabled=false (E0 pure brain baseline)
 *   - debias=false/true (E1 vs E2 cyclic option permutation)
 *   - useLora=false/true (E2 vs E3 CE+Brier Decision-LoRA)
 *   - enableTtt=false/true (E3 vs E4 Per-PR RMSNorm TTT)
 */

import { Context, Service } from 'cordis';
import type { GitDiffInfo, GitFileChange } from './git.js';
import type { ReviewFinding } from '../../types/index.js';
import type {
  Sys1GateDecision,
  Sys1OptionSpec,
  Sys1TTTConfig,
  Sys1TTTMetrics,
  Sys1TriageDecision,
  TTTAuxTask,
} from '../../types/dual-system.js';
import {
  buildPrSys1GatePrefix,
  buildPrSys1Prefix,
  extractLocalDiffHunk,
} from '../../context/ttt-task-builder.js';
import type { CrossFileCandidate, SymbolEvidenceItem } from './repo-context-retriever.js';

export interface Sys1DecisionConfig {
  /** Base URL of local FastAPI sys1-engine */
  endpoint?: string;
  /** Whether Sys1 is active (false = passthrough for E0 pure-brain baseline) */
  enabled?: boolean;
  /** Enable cyclic option permutation debiasing with shared prefix KV cache */
  debias?: boolean;
  /** Activate offline CE+Brier Decision-LoRA adapter */
  useLora?: boolean;
  /** Enable Per-PR ephemeral RMSNorm Test-Time Training */
  enableTtt?: boolean;
  /** TTT hyperparameters */
  tttSteps?: number;
  tttLr?: number;
  tttNumLastLayers?: number;
  /** Skip files when P(skip) exceeds this threshold */
  triageSkipThreshold?: number;
  /** Accept findings when P(real_bug) >= this threshold */
  gateBugThreshold?: number;
  /** Whether auxiliary Agnes routes (find_relevant / recall_audit) use LoRA (default false = native zero-shot karpo-4B) */
  useLoraForAuxRoutes?: boolean;
  /** Threshold for recall_audit Pass-2 trigger */
  recallAuditThreshold?: number;
  /** Request timeout in ms */
  timeoutMs?: number;
}

interface EngineQuestion {
  id: string;
  prompt: string;
  options: Sys1OptionSpec[];
}

interface EngineDecideResponse {
  model: string;
  adapter_active: boolean;
  debias: boolean;
  decisions: Array<{
    id: string;
    selected_label: string;
    selected_index: number;
    probabilities: Record<string, number>;
    entropy: number;
    raw_probabilities_unpermuted?: Record<string, number> | null;
  }>;
  ttt_metrics: Sys1TTTMetrics;
  prefix_tokens: number;
  duration_ms: number;
}

export interface Sys1HealthStatus {
  status: string;
  model?: string;
  device?: string;
  has_lora?: boolean;
  rmsnorm_layers?: number;
  vram_allocated_mb?: number;
}

export interface Sys1TriageBatchResult {
  decisions: Sys1TriageDecision[];
  tttMetrics?: Sys1TTTMetrics;
}

export interface Sys1GateBatchResult {
  decisions: Sys1GateDecision[];
  accepted: ReviewFinding[];
  rejected: ReviewFinding[];
  tttMetrics?: Sys1TTTMetrics;
}

export interface Sys1FindRelevantResult {
  selected: CrossFileCandidate[];
  scores: Array<{ id: string; path: string; prob: number; kept: boolean }>;
}

export interface Sys1RecallAuditResult {
  flaggedFiles: GitFileChange[];
  scores: Array<{ filePath: string; needPass2Prob: number; triggered: boolean }>;
}

export interface Sys1GrayZoneRejudgeItem {
  finding: ReviewFinding;
  evidence: SymbolEvidenceItem[];
}

export interface Sys1GrayZoneRejudgeResult {
  results: Array<{
    findingId: string;
    realBugProbability: number;
    rawRealBugProbability?: number;
    entropy: number;
  }>;
}

const ALWAYS_SKIP_PATTERNS = [
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Gemfile\.lock|go\.sum|Cargo\.lock|poetry\.lock)$/i,
  /\.(png|jpg|jpeg|gif|svg|ico|woff2?|ttf|eot|pdf|zip|lock|min\.js|min\.css|map)$/i,
  /(^|\/)(__snapshots__|snapshots|locales|i18n|translations)\//i,
];

declare module 'cordis' {
  interface Context {
    sys1Decision?: Sys1DecisionService;
  }
}

export class Sys1DecisionService extends Service<Sys1DecisionConfig> {
  static [Service.provide] = 'sys1Decision';

  private readonly endpoint: string;

  constructor(ctx: Context, config: Sys1DecisionConfig = {}) {
    super(ctx, {
      endpoint: process.env.SYS1_ENDPOINT ?? 'http://127.0.0.1:8765',
      enabled: true,
      debias: true,
      useLora: false,
      enableTtt: false,
      tttSteps: 3,
      tttLr: 1e-3,
      tttNumLastLayers: 6,
      triageSkipThreshold: 0.65,
      gateBugThreshold: 0.5,
      timeoutMs: 60_000,
      ...config,
    });
    this.endpoint = (this.config.endpoint ?? 'http://127.0.0.1:8765').replace(/\/$/, '');
  }

  getRuntimeOptions(overrides: Partial<Sys1DecisionConfig> = {}): Required<
    Pick<
      Sys1DecisionConfig,
      'enabled' | 'debias' | 'useLora' | 'enableTtt' | 'triageSkipThreshold' | 'gateBugThreshold'
    >
  > {
    return {
      enabled: overrides.enabled ?? this.config.enabled ?? true,
      debias: overrides.debias ?? this.config.debias ?? true,
      useLora: overrides.useLora ?? this.config.useLora ?? false,
      enableTtt: overrides.enableTtt ?? this.config.enableTtt ?? false,
      triageSkipThreshold: overrides.triageSkipThreshold ?? this.config.triageSkipThreshold ?? 0.65,
      gateBugThreshold: overrides.gateBugThreshold ?? this.config.gateBugThreshold ?? 0.5,
    };
  }

  async health(): Promise<Sys1HealthStatus> {
    const res = await fetch(`${this.endpoint}/health`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`Sys1 health check failed: HTTP ${res.status}`);
    return (await res.json()) as Sys1HealthStatus;
  }

  private async callEngine(payload: {
    prefix: string;
    questions: EngineQuestion[];
    debias: boolean;
    use_lora: boolean;
    ttt: Sys1TTTConfig;
    ttt_tasks: TTTAuxTask[];
    max_prefix_tokens?: number;
  }): Promise<EngineDecideResponse> {
    const res = await fetch(`${this.endpoint}/v1/sys1/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.config.timeoutMs ?? 60_000),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Sys1 engine error HTTP ${res.status}: ${txt.slice(0, 300)}`);
    }
    return (await res.json()) as EngineDecideResponse;
  }

  private buildTttConfig(enableTtt: boolean): Sys1TTTConfig {
    return {
      enabled: enableTtt,
      steps: this.config.tttSteps ?? 3,
      lr: this.config.tttLr ?? 5e-4,
      num_last_rmsnorm_layers: this.config.tttNumLastLayers ?? 6,
      alpha_cons: 0.15,
      beta_anchor: 0.15,
      gamma_l2: 0.05,
      max_grad_norm: 1.0,
      max_drift_l2: 0.5,
      max_seconds: 15.0,
    };
  }

  /**
   * Triage all changed files in a PR:
   * - Deterministically skips lockfiles/assets/snapshots
   * - Queries Sys1 (sharing PR prefix KV cache) to score risk tier & context policy
   */
  async triageFiles(
    prTitle: string,
    diff: GitDiffInfo,
    tttTasks: TTTAuxTask[] = [],
    overrides: Partial<Sys1DecisionConfig> = {},
  ): Promise<Sys1TriageBatchResult> {
    const opts = this.getRuntimeOptions(overrides);
    const decisions: Sys1TriageDecision[] = [];
    const candidates: GitFileChange[] = [];

    for (const file of diff.files) {
      if (ALWAYS_SKIP_PATTERNS.some((re) => re.test(file.path)) || (file.additions === 0 && file.deletions === 0)) {
        decisions.push({
          filePath: file.path,
          riskTier: 'skip',
          reviewProbability: 0,
          highRiskProbability: 0,
          contextPolicy: 'diff-only',
          entropy: 0,
          skipped: true,
        });
      } else {
        candidates.push(file);
      }
    }

    if (!opts.enabled || candidates.length === 0) {
      for (const file of candidates) {
        decisions.push({
          filePath: file.path,
          riskTier: 'high',
          reviewProbability: 1.0,
          highRiskProbability: 1.0,
          contextPolicy: 'diff-only',
          entropy: 0,
          skipped: false,
        });
      }
      return { decisions };
    }

    const prefix = buildPrSys1Prefix(prTitle, diff);
    const questions: EngineQuestion[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const f = candidates[i];
      const preview = (f.diff ?? '').slice(0, 600).replace(/\n+/g, '\n');
      questions.push({
        id: `triage:${i}`,
        prompt:
          `Assess defect risk for modified file \`${f.path}\` (+${f.additions}/-${f.deletions}).\n` +
          `Snippet:\n${preview}\nShould a deep code review brain inspect this file for functional bugs, security, concurrency, data, or API defects?`,
        options: [
          { label: 'high', description: 'High defect risk: core business logic, state, auth, queries, APIs, or concurrency — must deep review' },
          { label: 'low', description: 'Moderate/low risk: helper code, minor edge cases, or tests — review if budget permits' },
          { label: 'skip', description: 'Negligible defect risk: pure docs, comments, formatting, translations, or trivial rename — skip deep review' },
        ],
      });
    }

    const response = await this.callEngine({
      prefix,
      questions,
      debias: opts.debias,
      use_lora: opts.useLora,
      ttt: this.buildTttConfig(opts.enableTtt),
      ttt_tasks: opts.enableTtt ? tttTasks : [],
      max_prefix_tokens: 2048,
    });

    for (let i = 0; i < candidates.length; i++) {
      const f = candidates[i];
      const dec = response.decisions.find((d) => d.id === `triage:${i}`);
      const pSkip = dec?.probabilities['skip'] ?? 0;
      const pHigh = dec?.probabilities['high'] ?? 0.5;
      const pReview = 1 - pSkip;
      const skipped = pSkip > opts.triageSkipThreshold;
      const riskTier: 'skip' | 'low' | 'high' = skipped ? 'skip' : pHigh >= 0.4 ? 'high' : 'low';
      const contextPolicy: 'diff-only' | 'file' | 'related-file' =
        riskTier === 'high' ? 'file' : 'diff-only';

      decisions.push({
        filePath: f.path,
        riskTier,
        reviewProbability: pReview,
        highRiskProbability: pHigh,
        contextPolicy,
        entropy: dec?.entropy ?? 0,
        skipped,
        rawProbabilities: dec?.raw_probabilities_unpermuted ?? undefined,
      });
    }

    return {
      decisions,
      tttMetrics: response.ttt_metrics,
    };
  }

  /**
   * L2 Precision Gatekeeper (PR-level single batch + single shared RMSNorm TTT):
   * Evaluates ALL L1-verified candidate findings across the entire PR in ONE request,
   * running ephemeral RMSNorm TTT at most ONCE per PR (~3.0s) instead of per file.
   */
  async gatePrFindings(
    prTitle: string,
    diff: GitDiffInfo,
    findings: ReviewFinding[],
    tttTasks: TTTAuxTask[] = [],
    overrides: Partial<Sys1DecisionConfig> = {},
  ): Promise<Sys1GateBatchResult> {
    const opts = this.getRuntimeOptions(overrides);
    if (findings.length === 0) {
      return { decisions: [], accepted: [], rejected: [] };
    }

    if (!opts.enabled) {
      const decisions = findings.map((f) => ({
        findingId: f.id,
        filePath: f.file,
        line: f.line ?? f.startLine ?? 1,
        realBugProbability: f.metadata?.confidence ?? 0.8,
        entropy: 0,
        accepted: true,
        threshold: 0,
      }));
      return { decisions, accepted: [...findings], rejected: [] };
    }

    const prefix = buildPrSys1GatePrefix(
      prTitle,
      diff,
      findings.map((f) => f.file),
    );
    const fileByPath = new Map(diff.files.map((f) => [f.path, f]));
    const questions: EngineQuestion[] = findings.map((f, idx) => {
      const targetLine = f.line ?? f.startLine ?? 1;
      const localHunk = extractLocalDiffHunk(fileByPath.get(f.file), targetLine, 650);
      return {
        id: `gate:${idx}`,
        prompt:
          `Candidate review comment on \`${f.file}\` line ${targetLine} [${f.severity}/${f.type}]:\n` +
          `Summary: ${f.message}\n` +
          (f.description ? `Details: ${f.description.slice(0, 380)}\n` : '') +
          (f.code ? `Cited code: \`${f.code.slice(0, 200)}\`\n` : '') +
          (localHunk ? `Local diff around line ${targetLine}:\n${localHunk}\n` : '') +
          `Is this a genuine, concrete defect introduced or exposed by this PR (not a stylistic nitpick, speculative guess, or false positive)?`,
        options: [
          { label: 'real_bug', description: 'Yes — genuine, concrete bug, security, concurrency, data integrity, or API defect' },
          { label: 'false_positive', description: 'No — false positive, speculative concern, stylistic nitpick, or already handled' },
        ],
      };
    });

    const response = await this.callEngine({
      prefix,
      questions,
      debias: opts.debias,
      use_lora: opts.useLora,
      ttt: this.buildTttConfig(opts.enableTtt),
      ttt_tasks: opts.enableTtt ? tttTasks : [],
      max_prefix_tokens: 2048,
    });

    const decisions: Sys1GateDecision[] = [];
    const accepted: ReviewFinding[] = [];
    const rejected: ReviewFinding[] = [];

    for (let i = 0; i < findings.length; i++) {
      const f = findings[i];
      const dec = response.decisions.find((d) => d.id === `gate:${i}`);
      const pBug = dec?.probabilities['real_bug'] ?? 0.5;
      const rawPBug = dec?.raw_probabilities_unpermuted?.['real_bug'];
      const isAccepted = pBug >= opts.gateBugThreshold;

      const enriched: ReviewFinding = {
        ...f,
        metadata: {
          ...f.metadata,
          confidence: pBug,
          sys1RealBugProbability: pBug,
          sys1RawProbability: rawPBug,
          sys1Entropy: dec?.entropy ?? 0,
        },
      };

      decisions.push({
        findingId: f.id,
        filePath: f.file,
        line: f.line ?? f.startLine ?? 1,
        realBugProbability: pBug,
        rawRealBugProbability: rawPBug,
        entropy: dec?.entropy ?? 0,
        accepted: isAccepted,
        threshold: opts.gateBugThreshold,
      });

      if (isAccepted) accepted.push(enriched);
      else rejected.push(enriched);
    }

    return {
      decisions,
      accepted,
      rejected,
      tttMetrics: response.ttt_metrics,
    };
  }

  /**
   * L2 Precision Gatekeeper (single-file wrapper kept for backward compatibility).
   */
  async gateFindings(
    prTitle: string,
    diff: GitDiffInfo,
    _fileChange: GitFileChange,
    findings: ReviewFinding[],
    tttTasks: TTTAuxTask[] = [],
    overrides: Partial<Sys1DecisionConfig> = {},
  ): Promise<Sys1GateBatchResult> {
    return this.gatePrFindings(prTitle, diff, findings, tttTasks, overrides);
  }

  /**
   * V3 Agnes Route 1 (`uses.find` -> `find_relevant`):
   * Stage-2 semantic cross-file reranker over BM25 Top-16 candidate summaries in ONE
   * single bidirectional forward pass (~150-200ms, 0 Brain LLM tokens).
   */
  async findRelevantSnippets(
    prTitle: string,
    fileChange: GitFileChange,
    candidates: readonly CrossFileCandidate[],
    overrides: Partial<Sys1DecisionConfig> = {},
    options: { primaryThreshold?: number; fallbackThreshold?: number; maxKeep?: number } = {},
  ): Promise<Sys1FindRelevantResult> {
    const opts = this.getRuntimeOptions(overrides);
    const primaryThreshold = options.primaryThreshold ?? 0.45;
    const fallbackThreshold = options.fallbackThreshold ?? 0.20;
    const maxKeep = options.maxKeep ?? 6;

    if (candidates.length === 0) {
      return { selected: [], scores: [] };
    }
    if (!opts.enabled) {
      const selected = candidates.slice(0, maxKeep);
      return {
        selected,
        scores: candidates.map((c, idx) => ({
          id: c.id,
          path: c.path,
          prob: idx < maxKeep ? 1 : 0,
          kept: idx < maxKeep,
        })),
      };
    }

    const prefix =
      `Pull Request: ${prTitle}\n` +
      `Target File Under Review: ${fileChange.path} (+${fileChange.additions}/-${fileChange.deletions})\n` +
      `Target Diff:\n${(fileChange.diff ?? '').slice(0, 1600)}`;

    const bounded = candidates.slice(0, 16);
    const questions: EngineQuestion[] = bounded.map((cand, idx) => ({
      id: `find:${idx}`,
      prompt:
        `Cross-file candidate [${cand.kind}] \`${cand.path}\` lines ${cand.startLine}-${cand.endLine}` +
        (cand.symbol ? ` (symbol: ${cand.symbol})` : '') +
        `:\n${cand.summary.slice(0, 256)}\n` +
        `Is this cross-file snippet directly relevant for checking bugs, contracts, callers, or edge cases in \`${fileChange.path}\`?`,
      options: [
        { label: 'relevant', description: 'Yes — directly helps verify contracts, callers, callees, types, or invariants for the target diff' },
        { label: 'irrelevant', description: 'No — unrelated boilerplate, tangential usage, or noise' },
      ],
    }));

    const useLoraAux = overrides.useLoraForAuxRoutes ?? this.config.useLoraForAuxRoutes ?? false;
    const response = await this.callEngine({
      prefix,
      questions,
      debias: opts.debias,
      use_lora: useLoraAux,
      ttt: this.buildTttConfig(false),
      ttt_tasks: [],
      max_prefix_tokens: 1024,
    });

    const scored = bounded.map((cand, idx) => {
      const dec = response.decisions.find((d) => d.id === `find:${idx}`);
      const prob = dec?.probabilities['relevant'] ?? 0;
      return { cand, prob };
    });
    scored.sort((a, b) => b.prob - a.prob);

    let kept = scored.filter((s) => s.prob >= primaryThreshold).slice(0, maxKeep);
    if (kept.length < 2) {
      kept = scored.filter((s) => s.prob >= fallbackThreshold).slice(0, Math.min(4, maxKeep));
    }
    const keptIds = new Set(kept.map((k) => k.cand.id));

    return {
      selected: kept.map((k) => k.cand),
      scores: scored.map((s) => ({
        id: s.cand.id,
        path: s.cand.path,
        prob: s.prob,
        kept: keptIds.has(s.cand.id),
      })),
    };
  }

  /**
   * V3 Agnes Route 2 (`uses.stop` -> `recall_audit`):
   * Audits high-risk (`full-repo`) files that produced 0 findings in Pass-1 in ONE batched
   * forward pass (~60-120ms), triggering Pass-2 adversarial hunter ONLY on high-miss-risk files.
   */
  async auditEmptyFilesForPass2(
    prTitle: string,
    diff: GitDiffInfo,
    emptyFiles: readonly GitFileChange[],
    overrides: Partial<Sys1DecisionConfig> = {},
    maxPass2Files = 4,
  ): Promise<Sys1RecallAuditResult> {
    const opts = this.getRuntimeOptions(overrides);
    const threshold = overrides.recallAuditThreshold ?? this.config.recallAuditThreshold ?? 0.50;
    if (emptyFiles.length === 0 || !opts.enabled) {
      return { flaggedFiles: [], scores: [] };
    }

    const prefix = buildPrSys1GatePrefix(
      prTitle,
      diff,
      emptyFiles.map((f) => f.path),
    );
    const questions: EngineQuestion[] = emptyFiles.map((f, idx) => ({
      id: `audit:${idx}`,
      prompt:
        `First-pass code review reported 0 defects for high-risk file \`${f.path}\` (+${f.additions}/-${f.deletions}).\n` +
        `Diff preview:\n${(f.diff ?? '').slice(0, 500)}\n` +
        `Does this file contain complex logic, state transitions, error paths, deleted checks, auth/security, or cross-file contract changes with high risk of a missed bug that merits a focused second-pass audit?`,
      options: [
        { label: 'need_pass2', description: 'Yes — high risk of a missed real bug (logic, contract, deleted guard, concurrency, or security); run second pass' },
        { label: 'clean', description: 'No — straightforward or low-risk change; empty first pass is likely accurate' },
      ],
    }));

    const useLoraAux = overrides.useLoraForAuxRoutes ?? this.config.useLoraForAuxRoutes ?? false;
    const response = await this.callEngine({
      prefix,
      questions,
      debias: opts.debias,
      use_lora: useLoraAux,
      ttt: this.buildTttConfig(false),
      ttt_tasks: [],
      max_prefix_tokens: 1536,
    });

    const scored = emptyFiles.map((f, idx) => {
      const dec = response.decisions.find((d) => d.id === `audit:${idx}`);
      const needPass2Prob = dec?.probabilities['need_pass2'] ?? 0;
      return { file: f, needPass2Prob };
    });
    scored.sort((a, b) => b.needPass2Prob - a.needPass2Prob);

    const flagged = scored
      .filter((s) => s.needPass2Prob >= threshold)
      .slice(0, maxPass2Files);
    const flaggedSet = new Set(flagged.map((s) => s.file.path));

    return {
      flaggedFiles: flagged.map((s) => s.file),
      scores: scored.map((s) => ({
        filePath: s.file.path,
        needPass2Prob: s.needPass2Prob,
        triggered: flaggedSet.has(s.file.path),
      })),
    };
  }

  /**
   * V3 Agnes Route 3 (`uses.batch` -> Gray-Zone 1-Hop Re-Judgment):
   * Re-scores gray-zone L2 findings in ONE single batched forward pass after appending
   * deterministic 1-Hop cross-file code evidence (0 extra Brain LLM calls).
   */
  async rejudgeGrayZoneFindings(
    prTitle: string,
    diff: GitDiffInfo,
    items: readonly Sys1GrayZoneRejudgeItem[],
    overrides: Partial<Sys1DecisionConfig> = {},
  ): Promise<Sys1GrayZoneRejudgeResult> {
    const opts = this.getRuntimeOptions(overrides);
    if (items.length === 0 || !opts.enabled) {
      return { results: [] };
    }

    const prefix = buildPrSys1GatePrefix(
      prTitle,
      diff,
      items.map((it) => it.finding.file),
    );
    const fileByPath = new Map(diff.files.map((f) => [f.path, f]));
    const questions: EngineQuestion[] = items.map(({ finding: f, evidence }, idx) => {
      const targetLine = f.line ?? f.startLine ?? 1;
      const localHunk = extractLocalDiffHunk(fileByPath.get(f.file), targetLine, 550);
      const evBlock = evidence
        .map(
          (e) =>
            `[${e.kind}] ${e.filePath}:${e.startLine}-${e.endLine} (symbol \`${e.symbol}\`):\n${e.excerpt.slice(0, 420)}`,
        )
        .join('\n---\n');
      return {
        id: `gray:${idx}`,
        prompt:
          `Candidate review comment on \`${f.file}\` line ${targetLine} [${f.severity}/${f.type}]:\n` +
          `Summary: ${f.message}\n` +
          (f.description ? `Details: ${f.description.slice(0, 350)}\n` : '') +
          (f.code ? `Cited code: \`${f.code.slice(0, 180)}\`\n` : '') +
          (localHunk ? `Local diff around line ${targetLine}:\n${localHunk}\n` : '') +
          `Additional Cross-File Context (may confirm, refute, or be neutral):\n${evBlock}\n` +
          `Considering BOTH the local diff and this additional cross-file context, is this a genuine, concrete defect introduced or exposed by this PR?`,
        options: [
          { label: 'real_bug', description: 'Yes — genuine, concrete bug, security, concurrency, data integrity, or API defect supported by the diff or cross-file context' },
          { label: 'false_positive', description: 'No — false positive, speculative concern, or stylistic nitpick' },
        ],
      };
    });

    const response = await this.callEngine({
      prefix,
      questions,
      debias: opts.debias,
      use_lora: opts.useLora,
      ttt: this.buildTttConfig(false),
      ttt_tasks: [],
      max_prefix_tokens: 2048,
    });

    const results = items.map(({ finding: f }, idx) => {
      const dec = response.decisions.find((d) => d.id === `gray:${idx}`);
      return {
        findingId: f.id,
        realBugProbability: dec?.probabilities['real_bug'] ?? (f.metadata?.sys1RealBugProbability as number | undefined) ?? 0.5,
        rawRealBugProbability: dec?.raw_probabilities_unpermuted?.['real_bug'],
        entropy: dec?.entropy ?? 0,
      };
    });

    return { results };
  }
}

export default Sys1DecisionService;
