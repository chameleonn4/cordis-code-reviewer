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
import { buildPrSys1Prefix } from '../../context/ttt-task-builder.js';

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
   * L2 Precision Gatekeeper:
   * Evaluates each L1-verified candidate finding against the file diff to produce a calibrated
   * probability P(RealBug | diff, finding, evidence).
   */
  async gateFindings(
    prTitle: string,
    diff: GitDiffInfo,
    fileChange: GitFileChange,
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

    const prefix = buildPrSys1Prefix(prTitle, diff, fileChange);
    const questions: EngineQuestion[] = findings.map((f, idx) => ({
      id: `gate:${idx}`,
      prompt:
        `Candidate review comment on \`${f.file}\` line ${f.line ?? f.startLine ?? '?'} [${f.severity}/${f.type}]:\n` +
        `Summary: ${f.message}\n` +
        (f.description ? `Details: ${f.description.slice(0, 400)}\n` : '') +
        (f.code ? `Cited code: \`${f.code.slice(0, 200)}\`\n` : '') +
        `Is this a genuine, concrete defect introduced or exposed by this PR (not a stylistic nitpick, speculative guess, or false positive)?`,
      options: [
        { label: 'real_bug', description: 'Yes — genuine, concrete bug, security, concurrency, data integrity, or API defect' },
        { label: 'false_positive', description: 'No — false positive, speculative concern, stylistic nitpick, or already handled' },
      ],
    }));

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
}

export default Sys1DecisionService;
