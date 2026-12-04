/**
 * Martian Offline + Clean PR Benchmark Runner for Cordis × Agnes Dual-System Architecture.
 *
 * Usage:
 *   pnpm benchmark:martian -- --arm E0 --split dev --limit 3
 *   pnpm benchmark:martian -- --arm E1 --split dev --limit 5
 *   pnpm benchmark:martian -- --arm E2 --split dev --export-calibration datasets/martian-offline/runs/dev-cal.jsonl
 *   pnpm benchmark:martian -- --arm E4 --split test --spec datasets/martian-offline/runs/rsi/best-spec.json
 */

import { config as loadDotenv } from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startOfficialCordis, type OfficialCordisRuntime } from './official-loader.js';
import {
  parseUnifiedDiff,
  type DualSystemReviewOptions,
} from '../src/plugins/services/dual-system-orchestrator.js';
import {
  DEFAULT_DUAL_SYSTEM_SPEC,
  DEFAULT_V3_HIGH_RECALL_SPEC,
  DEFAULT_V4_HIGH_RECALL_SPEC,
} from '../src/plugins/services/rsi-evolver.js';
import { buildPrSys1Prefix } from '../src/context/ttt-task-builder.js';
import type {
  AggregateMartianReport,
  DualSystemSpec,
  MartianPrEntry,
  MartianSplitDataset,
  PrMartianEvaluation,
} from '../src/types/dual-system.js';
import type { Sys1DecisionConfig } from '../src/plugins/services/sys1-decision.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
loadDotenv({ path: path.join(ROOT, '.env') });

// Fair benchmark latency protocol (fixed concurrency, no AIMD slow-crawl, retry gateway 5xx)
if (process.env.CORDIS_LLM_DISABLE_AIMD === undefined) process.env.CORDIS_LLM_DISABLE_AIMD = '1';
if (process.env.CORDIS_LLM_RETRY_5XX === undefined) process.env.CORDIS_LLM_RETRY_5XX = '1';

function applyBenchmarkTimeoutProtocol(): void {
  const provider = process.env.CORDIS_LLM_PROVIDER?.trim();
  if (provider !== 'bciflash' && process.env.CORDIS_LLM_TIMEOUT_MS === undefined) {
    process.env.CORDIS_LLM_TIMEOUT_MS = '90000';
  }
}

const DATASET_PATH = path.join(ROOT, 'datasets', 'martian-offline', 'split.json');
const RUNS_DIR = path.join(ROOT, 'datasets', 'martian-offline', 'runs');

type ArmId =
  | 'E0'
  | 'E1'
  | 'E2'
  | 'E3'
  | 'E4'
  | 'E5'
  | 'M0'
  | 'M1'
  | 'M2'
  | 'M3'
  | 'M4'
  | 'M4-LLM'
  | 'SMOKE-A'
  | 'SMOKE-B'
  | 'SMOKE-C'
  | 'V3-OPT-A'
  | 'V3-BASE'
  | 'V3-FAST'
  | 'V3-COEVOLVED'
  | 'V4-BARE-REPO'
  | 'V4-BASE'
  | 'V4-CRITIC-DAY0'
  | 'V4-EVOLVED-DAYN'
  | 'C1-E0'
  | 'C1-KARPO';

interface ArmPreset {
  label: string;
  sys1: Partial<Sys1DecisionConfig>;
  contextMode: 'diff-only' | 'full-repo' | 'auto';
  defaultSpec?: DualSystemSpec;
  orchestratorOptions?: Partial<
    Pick<
      DualSystemReviewOptions,
      | 'hunterMode'
      | 'enablePrChangeMap'
      | 'fullRepoTopRatio'
      | 'fullRepoAlwaysBelowFiles'
      | 'fullRepoMinProb'
      | 'enableFindRelevant'
      | 'retrievalProfile'
      | 'enableCritic'
      | 'skipSys1Gate'
      | 'l1Mode'
      | 'criticOptions'
    >
  >;
}

const ARM_PRESETS: Record<ArmId, ArmPreset> = {
  E0: {
    label: 'Baseline: Single-pass bcilite Brain (Diff-Only, No Sys1)',
    sys1: { enabled: false, debias: false, useLora: false, enableTtt: false },
    contextMode: 'diff-only',
  },
  E1: {
    label: 'Brain + Raw Qwen3-4B Sys1 (No Debias/LoRA/TTT)',
    sys1: { enabled: true, debias: false, useLora: false, enableTtt: false },
    contextMode: 'diff-only',
  },
  E2: {
    label: 'Brain + Qwen3-4B Sys1 + Cyclic Debias',
    sys1: { enabled: true, debias: true, useLora: false, enableTtt: false },
    contextMode: 'diff-only',
  },
  E3: {
    label: 'Brain + Calibrated Brier-LoRA Sys1 + Debias',
    sys1: { enabled: true, debias: true, useLora: true, enableTtt: false },
    contextMode: 'diff-only',
  },
  E4: {
    label: 'Brain + Calibrated LoRA Sys1 + Debias + Per-PR RMSNorm TTT',
    sys1: { enabled: true, debias: true, useLora: true, enableTtt: true },
    contextMode: 'diff-only',
  },
  E5: {
    label: 'Full Dual-System Self-Evolving (LoRA + Debias + TTT + RSI Spec)',
    sys1: { enabled: true, debias: true, useLora: true, enableTtt: true },
    contextMode: 'diff-only',
  },
  M0: {
    label: 'V2 M0: Diff-Only Brain (No Repo Context, No Sys1)',
    sys1: { enabled: false, debias: false, useLora: false, enableTtt: false },
    contextMode: 'diff-only',
  },
  M1: {
    label: 'V2 M1: Full-Repo Cross-File Brain (No Sys1)',
    sys1: { enabled: false, debias: false, useLora: false, enableTtt: false },
    contextMode: 'full-repo',
  },
  M2: {
    label: 'V2 M2: Full-Repo + Zero-Shot karpo-decision-4B Sys1',
    sys1: { enabled: true, debias: false, useLora: false, enableTtt: false },
    contextMode: 'auto',
  },
  M3: {
    label: 'V2 M3: Full-Repo + Dev-Calibrated karpo-decision-4B Sys1',
    sys1: { enabled: true, debias: false, useLora: true, enableTtt: false },
    contextMode: 'auto',
  },
  M4: {
    label: 'V2 M4: Full-Repo + Calibrated karpo-decision-4B + RMSNorm TTT + RSI',
    sys1: { enabled: true, debias: false, useLora: true, enableTtt: true },
    contextMode: 'auto',
  },
  'M4-LLM': {
    label: 'V2 M4-LLM: Full-Repo + Calibrated Qwen3-4B LoRA + Debias + TTT + RSI',
    sys1: { enabled: true, debias: true, useLora: true, enableTtt: true },
    contextMode: 'auto',
  },
  'SMOKE-A': {
    label: 'V3 Smoke-A: High-Recall Brain + PR Change Map + Activated Full-Repo + Zero-Shot karpo-4B',
    sys1: { enabled: true, debias: false, useLora: false, enableTtt: false },
    contextMode: 'auto',
    defaultSpec: DEFAULT_V3_HIGH_RECALL_SPEC,
    orchestratorOptions: {
      hunterMode: 'high-recall',
      enablePrChangeMap: true,
      fullRepoTopRatio: 0.5,
      fullRepoAlwaysBelowFiles: 10,
      fullRepoMinProb: 0.3,
      enableFindRelevant: false,
    },
  },
  'SMOKE-B': {
    label: 'V3 Smoke-B: Smoke-A + BM25->karpo-4B find_relevant',
    sys1: { enabled: true, debias: false, useLora: false, enableTtt: false },
    contextMode: 'auto',
    defaultSpec: DEFAULT_V3_HIGH_RECALL_SPEC,
    orchestratorOptions: {
      hunterMode: 'high-recall',
      enablePrChangeMap: true,
      fullRepoTopRatio: 0.5,
      fullRepoAlwaysBelowFiles: 10,
      fullRepoMinProb: 0.3,
      enableFindRelevant: true,
    },
  },
  'SMOKE-C': {
    label: 'V3 Smoke-C: Smoke-B baseline',
    sys1: { enabled: true, debias: false, useLora: false, enableTtt: false },
    contextMode: 'auto',
    defaultSpec: DEFAULT_V3_HIGH_RECALL_SPEC,
    orchestratorOptions: {
      hunterMode: 'high-recall',
      enablePrChangeMap: true,
      fullRepoTopRatio: 0.5,
      fullRepoAlwaysBelowFiles: 10,
      fullRepoMinProb: 0.3,
      enableFindRelevant: true,
    },
  },
  'V3-OPT-A': {
    label: 'V3 Option-A: High-Recall + Local-Hunk Batch Gate + find_relevant',
    sys1: { enabled: true, debias: false, useLora: false, enableTtt: false },
    contextMode: 'auto',
    defaultSpec: DEFAULT_V3_HIGH_RECALL_SPEC,
    orchestratorOptions: {
      hunterMode: 'high-recall',
      enablePrChangeMap: true,
      fullRepoTopRatio: 0.5,
      fullRepoAlwaysBelowFiles: 10,
      fullRepoMinProb: 0.3,
      enableFindRelevant: true,
    },
  },
  'V3-BASE': {
    label: 'V3-Base: High-Recall Brain + PR Change Map + Full-Repo (No Sys1)',
    sys1: { enabled: false, debias: false, useLora: false, enableTtt: false },
    contextMode: 'full-repo',
    defaultSpec: DEFAULT_V3_HIGH_RECALL_SPEC,
    orchestratorOptions: {
      hunterMode: 'high-recall',
      enablePrChangeMap: true,
      enableFindRelevant: false,
      retrievalProfile: 'v3',
    },
  },
  'V4-BARE-REPO': {
    label: 'V4-Bare-Repo: Same-Base Target-Only Full-Repo Brain (No Multilingual Graph, No Sys1, No Critic)',
    sys1: { enabled: false, debias: false, useLora: false, enableTtt: false },
    contextMode: 'full-repo',
    defaultSpec: DEFAULT_V3_HIGH_RECALL_SPEC,
    orchestratorOptions: {
      hunterMode: 'high-recall',
      enablePrChangeMap: false,
      enableFindRelevant: false,
      retrievalProfile: 'bare',
      enableCritic: false,
    },
  },
  'V4-BASE': {
    label: 'V4-Base: Fair Zero-Shot Multilingual 128K Retrieval + High-Recall Brain (No Sys1, No Critic)',
    sys1: { enabled: false, debias: false, useLora: false, enableTtt: false },
    contextMode: 'full-repo',
    defaultSpec: DEFAULT_V3_HIGH_RECALL_SPEC,
    orchestratorOptions: {
      hunterMode: 'high-recall',
      enablePrChangeMap: true,
      enableFindRelevant: false,
      retrievalProfile: 'v4',
      enableCritic: false,
    },
  },
  'V4-CRITIC-DAY0': {
    label: 'V4-Critic-Day0: Hybrid Dual-System (Zero-Shot Triage + Auto Context + bcilite Brain + bciflash 1-Call Critic)',
    sys1: {
      enabled: true,
      debias: false,
      useLora: false,
      enableTtt: false,
      binaryValueTriage: true,
      triageSkipThreshold: 0.78,
    },
    contextMode: 'auto',
    defaultSpec: DEFAULT_V3_HIGH_RECALL_SPEC,
    orchestratorOptions: {
      hunterMode: 'high-recall',
      enablePrChangeMap: true,
      fullRepoTopRatio: 0.5,
      fullRepoAlwaysBelowFiles: 10,
      fullRepoMinProb: 0.3,
      enableFindRelevant: false,
      retrievalProfile: 'v4',
      enableCritic: true,
      skipSys1Gate: true,
      criticOptions: { confirmThreshold: 0.72, warningThreshold: 0.65, watchlistThreshold: 0.3 },
    },
  },
  'V4-EVOLVED-DAYN': {
    label: 'V4-Evolved-DayN: Hybrid Self-Evolved Dual-System (LoRA Triage + Auto Context + RSI + CV-Calibrated bciflash Critic)',
    sys1: {
      enabled: true,
      debias: false,
      useLora: true,
      enableTtt: false,
      binaryValueTriage: true,
      triageSkipThreshold: 0.78,
    },
    contextMode: 'auto',
    defaultSpec: DEFAULT_V4_HIGH_RECALL_SPEC,
    orchestratorOptions: {
      hunterMode: 'high-recall',
      enablePrChangeMap: true,
      fullRepoTopRatio: 0.5,
      fullRepoAlwaysBelowFiles: 10,
      fullRepoMinProb: 0.3,
      enableFindRelevant: false,
      retrievalProfile: 'v4',
      enableCritic: true,
      skipSys1Gate: true,
    },
  },
  'C1-E0': {
    label: 'C1-E0: Single-System Baseline (bcilite Diff-Only + Anti-Hallucination-Only L1, No Sys1)',
    sys1: { enabled: false, debias: false, useLora: false, enableTtt: false },
    contextMode: 'diff-only',
    defaultSpec: DEFAULT_DUAL_SYSTEM_SPEC,
    orchestratorOptions: {
      skipSys1Gate: true,
      enableCritic: false,
      l1Mode: 'anti-hallucination-only',
    },
  },
  'C1-KARPO': {
    label: 'C1-Karpo: Minimalist Agnes Dual-System (Zero-Shot Karpo Triage tau=0.64 + bcilite Diff-Only + Anti-Hallucination L1)',
    sys1: {
      enabled: true,
      debias: false,
      useLora: false,
      enableTtt: false,
      binaryValueTriage: false,
      stage1AlignedPrompt: false,
      triageSkipThreshold: 0.64,
    },
    contextMode: 'diff-only',
    defaultSpec: DEFAULT_DUAL_SYSTEM_SPEC,
    orchestratorOptions: {
      skipSys1Gate: true,
      enableCritic: false,
      l1Mode: 'anti-hallucination-only',
    },
  },
  'V3-FAST': {
    label: 'V3-Fast: High-Recall + Calibrated karpo-4B + find_relevant (No TTT, Base Spec)',
    sys1: {
      enabled: true,
      debias: false,
      useLora: true,
      enableTtt: false,
      triageSkipThreshold: 0.55,
      gateBugThreshold: 0.42,
    },
    contextMode: 'auto',
    defaultSpec: DEFAULT_V3_HIGH_RECALL_SPEC,
    orchestratorOptions: {
      hunterMode: 'high-recall',
      enablePrChangeMap: true,
      fullRepoTopRatio: 0.5,
      fullRepoAlwaysBelowFiles: 10,
      fullRepoMinProb: 0.3,
      enableFindRelevant: true,
    },
  },
  'V3-COEVOLVED': {
    label: 'V3-CoEvolved: High-Recall + Calibrated karpo-4B + Frozen RSI Spec (TTT disabled in V4)',
    sys1: { enabled: true, debias: false, useLora: true, enableTtt: false },
    contextMode: 'auto',
    defaultSpec: DEFAULT_V3_HIGH_RECALL_SPEC,
    orchestratorOptions: {
      hunterMode: 'high-recall',
      enablePrChangeMap: true,
    },
  },
};

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx < 0 || idx + 1 >= process.argv.length) return undefined;
  return process.argv[idx + 1];
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function selectStratifiedEntries(items: MartianPrEntry[], targetCount: number): MartianPrEntry[] {
  if (targetCount >= items.length) return items;
  if (targetCount <= 0) return [];
  const groups = new Map<string, MartianPrEntry[]>();
  for (const item of items) {
    const key = `${item.repo}::${item.language}`;
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  const groupList = [...groups.values()];
  const baseQuota = Math.floor(targetCount / groupList.length);
  let remainder = targetCount % groupList.length;
  const picked: MartianPrEntry[] = [];
  for (const group of groupList) {
    const quota = Math.min(group.length, baseQuota + (remainder > 0 ? 1 : 0));
    if (remainder > 0) remainder--;
    for (let k = 0; k < quota; k++) {
      const idx = Math.floor((k * group.length) / quota);
      picked.push(group[idx]);
    }
  }
  return picked.slice(0, targetCount);
}

export async function runMartianArm(options: {
  armId: ArmId;
  split: 'dev' | 'test';
  limit?: number;
  martianLimit?: number;
  cleanLimit?: number;
  stratified?: boolean;
  includeClean?: boolean;
  spec?: DualSystemSpec;
  runId?: string;
  exportCalibrationPath?: string;
  untruncated?: boolean;
  concurrency?: number;
  runtime?: OfficialCordisRuntime;
}): Promise<AggregateMartianReport> {
  const preset = ARM_PRESETS[options.armId];
  const {
    armId,
    split,
    limit,
    martianLimit,
    cleanLimit,
    stratified = false,
    includeClean = true,
    spec = preset.defaultSpec ?? DEFAULT_DUAL_SYSTEM_SPEC,
    runId = `${split}-${armId.toLowerCase()}-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`,
    exportCalibrationPath,
    untruncated = false,
    concurrency = 10,
  } = options;
  if (untruncated && split !== 'dev') {
    throw new Error('ZERO-LEAKAGE VIOLATION: --untruncated is strictly forbidden on test split!');
  }
  if (stratified && split !== 'dev') {
    throw new Error('ZERO-LEAKAGE VIOLATION: --stratified smoke sampling is only allowed on dev split!');
  }

  const dataset = JSON.parse(fs.readFileSync(DATASET_PATH, 'utf8')) as MartianSplitDataset;
  const devPrIdSet = new Set(dataset.entries.filter((e) => e.split === 'dev').map((e) => e.id));
  let entries: MartianPrEntry[] = dataset.entries.filter(
    (e) => e.split === split && !e.diffMissing && e.diffFile && (includeClean || !e.isClean),
  );
  const pickSlice = (list: MartianPrEntry[], count: number | undefined): MartianPrEntry[] => {
    if (count === undefined) return list;
    return stratified ? selectStratifiedEntries(list, count) : list.slice(0, count);
  };
  if (martianLimit !== undefined || cleanLimit !== undefined) {
    const martian = entries.filter((e) => !e.isClean);
    const clean = entries.filter((e) => e.isClean);
    const pickedMartian = pickSlice(martian, martianLimit);
    const pickedClean = includeClean ? pickSlice(clean, cleanLimit) : [];
    entries = [...pickedMartian, ...pickedClean];
  } else if (limit && limit > 0) {
    // Keep proportional mix when limited: prioritize martian PRs + at least 1 clean PR if limit >= 3
    const martian = entries.filter((e) => !e.isClean);
    const clean = entries.filter((e) => e.isClean);
    if (includeClean && limit >= 3 && clean.length > 0) {
      const nClean = Math.max(1, Math.min(clean.length, Math.floor(limit * 0.25)));
      entries = [...pickSlice(martian, limit - nClean), ...pickSlice(clean, nClean)];
    } else {
      entries = pickSlice(entries, limit);
    }
  }

  applyBenchmarkTimeoutProtocol();
  const ownedLoader = !options.runtime;
  const runtime = options.runtime ?? (await startOfficialCordis());
  const { dualSystemOrchestrator, martianEvaluation, sys1Decision } = runtime.services;

  try {
    let sys1Available = Boolean(preset.sys1.enabled && sys1Decision);
    if (preset.sys1.enabled && sys1Decision) {
      try {
        const h = await sys1Decision.health();
        console.log(
          `[benchmark] Sys1 ready: model=${h.model} device=${h.device} lora=${h.has_lora} vram=${h.vram_allocated_mb}MB`,
        );
        if (preset.sys1.useLora && !h.has_lora) {
          console.warn('[benchmark] WARNING: arm requests useLora=true but sys1-engine has no LoRA loaded!');
        }
      } catch (err) {
        sys1Available = false;
        console.warn(
          `[benchmark] WARNING: sys1-engine unreachable (${err instanceof Error ? err.message : String(err)}); falling back to sys1.enabled=false for ${armId}.`,
        );
      }
    }

    fs.mkdirSync(RUNS_DIR, { recursive: true });
    const progressPath = path.join(RUNS_DIR, `${runId}.json`);
    const prResults: PrMartianEvaluation[] = [];
    const completedIds = new Set<string>();
    if (fs.existsSync(progressPath)) {
      try {
        const prev = JSON.parse(fs.readFileSync(progressPath, 'utf8')) as AggregateMartianReport;
        if (Array.isArray(prev.prResults) && prev.prResults.length > 0 && prev.armId === armId && prev.split === split) {
          for (const item of prev.prResults) {
            if (!item.errors?.length) {
              prResults.push(item);
              completedIds.add(item.prId);
            }
          }
          if (completedIds.size > 0) {
            console.log(`[benchmark] Resuming ${runId}: reusing ${completedIds.size}/${entries.length} completed PRs from checkpoint.`);
          }
        }
      } catch {
        // Ignore corrupt checkpoint and start fresh
      }
    }
    const calLines: string[] = [];

    console.log(
      `\n[benchmark] Starting ${runId} | arm=${armId} (${preset.label}) | split=${split} | PRs=${entries.length} (remaining=${entries.length - completedIds.size}) | spec=${spec.version}`,
    );

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (completedIds.has(entry.id)) {
        continue;
      }
      const diffAbs = path.join(ROOT, entry.diffFile!);
      const diffText = fs.readFileSync(diffAbs, 'utf8');
      const diff = parseUnifiedDiff(diffText, entry.id);

      const baseSys1 = sys1Available ? preset.sys1 : { ...preset.sys1, enabled: false };
      const effectiveSys1 =
        (exportCalibrationPath || untruncated) && split === 'dev'
          ? { ...baseSys1, gateBugThreshold: 0, triageSkipThreshold: 0.99 }
          : baseSys1;
      const effectiveSpec =
        (exportCalibrationPath || untruncated) && split === 'dev'
          ? {
              ...spec,
              maxFindingsPerPr: 50,
              ...(preset.orchestratorOptions?.enableCritic
                ? { criticConfirmThreshold: 0, criticWarningThreshold: 0, criticWatchlistThreshold: 0 }
                : {}),
            }
          : spec;

      const repoBarePath = entry.repoBarePath ? path.join(ROOT, entry.repoBarePath) : undefined;
      const reviewOut = await dualSystemOrchestrator.reviewPrDiff(diff, {
        prTitle: entry.prTitle,
        spec: effectiveSpec,
        sys1Overrides: effectiveSys1,
        concurrency,
        repoBarePath: repoBarePath && fs.existsSync(repoBarePath) ? repoBarePath : undefined,
        prHeadRef: entry.prHeadRef,
        contextMode: preset.contextMode,
        ...(preset.orchestratorOptions ?? {}),
      });

      const evalRes = await martianEvaluation.evaluatePr({
        entry,
        findings: reviewOut.findings,
        allL1Candidates: reviewOut.l1VerifiedCandidates,
        brainTokens: reviewOut.brainTokens,
        brainCalls: reviewOut.brainCalls,
        localComputeMs: reviewOut.localComputeMs,
        durationMs: reviewOut.durationMs,
        wallDurationMs: reviewOut.wallDurationMs,
        externalWaitMs: reviewOut.externalWaitMs,
        triageSkippedFiles: reviewOut.triageSkippedFiles,
        totalFiles: reviewOut.totalFiles,
        triageDecisions: reviewOut.triageDecisions,
        gateDecisions: reviewOut.gateDecisions,
        errors: reviewOut.errors,
      });

      prResults.push(evalRes);

      // Export Dev-only calibration samples (ZERO-LEAKAGE HARD ASSERTION: strictly forbidden on test split!)
      if (exportCalibrationPath) {
        if (split !== 'dev' || entry.split !== 'dev' || !devPrIdSet.has(entry.id)) {
          throw new Error(
            `ZERO-LEAKAGE VIOLATION: refused to export calibration sample for non-Dev PR ${entry.id} (split=${entry.split})`,
          );
        }
        const prPrefix = buildPrSys1Prefix(entry.prTitle, diff);
        const tpFiles = new Set(
          evalRes.candidates.filter((c) => c.isTruePositive).map((c) => c.finding.file),
        );
        // 1) File-level Triage calibration samples (3-way routing: 0=high/full-repo, 1=low/diff-only, 2=skip)
        const TRIVIAL_SKIP_RE = /\.(?:md|mdx|txt|rst|json|ya?ml|toml|svg|po|pot|locales?)$/i;
        for (const f of diff.files.slice(0, 16)) {
          const preview = (f.diff ?? '').slice(0, 600).replace(/\n+/g, '\n');
          const labelIdx = tpFiles.has(f.path)
            ? 0
            : entry.isClean || TRIVIAL_SKIP_RE.test(f.path)
              ? 2
              : 1;
          calLines.push(
            JSON.stringify({
              pr_id: entry.id,
              task_type: 'triage',
              prefix: prPrefix,
              prompt:
                `Assess defect risk for modified file \`${f.path}\` (+${f.additions}/-${f.deletions}).\n` +
                `Snippet:\n${preview}\nShould a deep code review brain inspect this file for functional bugs, security, concurrency, data, or API defects?`,
              options: [
                { label: 'high', description: 'High defect risk: core business logic, state, auth, queries, APIs, or concurrency — must deep review' },
                { label: 'low', description: 'Moderate/low risk: helper code, minor edge cases, or tests — review if budget permits' },
                { label: 'skip', description: 'Negligible defect risk: pure docs, comments, formatting, translations, or trivial rename — skip deep review' },
              ],
              label_index: labelIdx,
            }),
          );
        }
        // 2) Finding-level Gatekeeper calibration samples (positive = TP, negative = FP / Clean-FP)
        for (const cand of evalRes.candidates) {
          if (cand.isMatchedExcluded) continue;
          const fileChange = diff.files.find((f) => f.path === cand.finding.file) ?? diff.files[0];
          const prefix = buildPrSys1Prefix(entry.prTitle, diff, fileChange);
          const prompt =
            `Candidate review comment on \`${cand.finding.file}\` line ${cand.finding.line ?? '?'} [${cand.finding.severity}/${cand.finding.type}]:\n` +
            `Summary: ${cand.finding.message}\n` +
            (cand.finding.description ? `Details: ${cand.finding.description.slice(0, 400)}\n` : '') +
            (cand.finding.code ? `Cited code: \`${cand.finding.code.slice(0, 200)}\`\n` : '') +
            `Is this a genuine, concrete defect introduced or exposed by this PR (not a stylistic nitpick, speculative guess, or false positive)?`;
          calLines.push(
            JSON.stringify({
              pr_id: entry.id,
              task_type: 'gate',
              prefix,
              prompt,
              options: [
                { label: 'real_bug', description: 'Yes — genuine, concrete bug, security, concurrency, data integrity, or API defect' },
                { label: 'false_positive', description: 'No — false positive, speculative concern, stylistic nitpick, or already handled' },
              ],
              label_index: cand.isTruePositive ? 0 : 1,
            }),
          );
        }
      }

      const tag = entry.isClean
        ? `CLEAN(${evalRes.cleanPassed ? 'PASS/0FP' : `FAIL/${evalRes.dedupGroupCount}FP`})`
        : `TP=${evalRes.profileScores.core.tp} FP=${evalRes.profileScores.core.fp} FN=${evalRes.profileScores.core.fn}`;
      const v3RoutesStr =
        (reviewOut.findRelevantFiles ?? 0) > 0
          ? ` | find=${reviewOut.findRelevantFiles ?? 0}/${reviewOut.findRelevantSnippetsKept ?? 0}sn`
          : '';
      console.log(
        `  [${i + 1}/${entries.length}] ${entry.id} (${entry.language}) | ${tag} | ` +
          `L1=${reviewOut.l1VerifiedCandidates.length}->out=${reviewOut.findings.length} | ` +
          `files=${evalRes.totalFiles - evalRes.triageSkippedFiles}/${evalRes.totalFiles}` +
          `(repo=${reviewOut.fullRepoFiles},diff=${reviewOut.diffOnlyFiles})${v3RoutesStr} | ` +
          `tokens=${evalRes.brainTokens} | net=${(evalRes.durationMs / 1000).toFixed(1)}s` +
          ((evalRes.externalWaitMs ?? 0) > 0
            ? `(wall=${((evalRes.wallDurationMs ?? evalRes.durationMs) / 1000).toFixed(1)}s,wait=${((evalRes.externalWaitMs ?? 0) / 1000).toFixed(1)}s)`
            : ''),
      );

      // Incremental checkpoint save after every PR
      const interim = martianEvaluation.aggregate({
        runId,
        armId,
        armLabel: preset.label,
        split,
        specVersion: spec.version,
        specJson: JSON.stringify(spec),
        prResults,
      });
      fs.writeFileSync(progressPath, JSON.stringify(interim, null, 2), 'utf8');
    }

    const report = martianEvaluation.aggregate({
      runId,
      armId,
      armLabel: preset.label,
      split,
      specVersion: spec.version,
      specJson: JSON.stringify(spec),
      prResults,
    });
    fs.writeFileSync(progressPath, JSON.stringify(report, null, 2), 'utf8');

    if (exportCalibrationPath && split === 'dev' && calLines.length > 0) {
      fs.mkdirSync(path.dirname(exportCalibrationPath), { recursive: true });
      fs.appendFileSync(exportCalibrationPath, calLines.join('\n') + '\n', 'utf8');
      console.log(`[benchmark] Exported ${calLines.length} Dev calibration samples -> ${exportCalibrationPath}`);
    }

    printSummary(report, progressPath);
    return report;
  } finally {
    if (ownedLoader) await runtime.stop();
  }
}

function printSummary(report: AggregateMartianReport, outPath: string): void {
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  console.log('\n' + '='.repeat(76));
  console.log(`  MARTIAN BENCHMARK SUMMARY | ${report.armId} (${report.split}) | ${report.specVersion}`);
  console.log('='.repeat(76));
  for (const p of ['strict', 'core', 'all'] as const) {
    const m = report.profiles[p];
    console.log(
      `  Profile ${p.toUpperCase().padEnd(6)} | P=${pct(m.precision).padStart(6)} R=${pct(m.recall).padStart(6)} ` +
        `F1=${pct(m.f1).padStart(6)} F0.5=${pct(m.f05).padStart(6)} | TP=${m.tp} FP=${m.fp} FN=${m.fn} (excl=${m.matchedExcluded})`,
    );
  }
  console.log(
    `  Clean PRs (${report.cleanMetrics.cleanPrCount})  | Specificity=${pct(report.cleanMetrics.specificity)} ` +
      `(Zero-FP: ${report.cleanMetrics.zeroFpPrCount}/${report.cleanMetrics.cleanPrCount}, Total Clean FP=${report.cleanMetrics.totalCleanFp})`,
  );
  console.log(
    `  Calibration    | N=${report.calibration.sampleCount} | ECE=${report.calibration.ece.toFixed(4)} | ` +
      `Brier=${report.calibration.brierScore.toFixed(4)} | AUROC=${report.calibration.auroc?.toFixed(4) ?? 'N/A'}`,
  );
  console.log(
    `  Efficiency     | AvgBrainTokens/PR=${Math.round(report.efficiency.avgBrainTokensPerPr)} ` +
      `(Calls=${(report.efficiency.avgBrainCallsPerPr ?? 0).toFixed(1)}/PR) | ` +
      `TriageSkip=${pct(report.efficiency.triageSkipRate)} | ` +
      `AvgNet=${(report.efficiency.avgNetDurationMsPerPr / 1000).toFixed(1)}s ` +
      `(P50=${((report.efficiency.medianNetDurationMsPerPr ?? report.efficiency.avgNetDurationMsPerPr) / 1000).toFixed(1)}s, ` +
      `Local=${((report.efficiency.avgLocalComputeMsPerPr ?? 0) / 1000).toFixed(2)}s, ` +
      `Wall=${(report.efficiency.avgDurationMsPerPr / 1000).toFixed(1)}s, ` +
      `ExtWait=${(report.efficiency.avgExternalWaitMsPerPr / 1000).toFixed(1)}s)`,
  );
  console.log(`  Report saved   | ${outPath}`);
  console.log('='.repeat(76) + '\n');
}

export async function runMartianInterleaved(options: {
  arms: ArmId[];
  split: 'dev' | 'test';
  runPrefix: string;
  specByArm?: Partial<Record<ArmId, DualSystemSpec>>;
  limit?: number;
  includeClean?: boolean;
  concurrency?: number;
}): Promise<Record<string, AggregateMartianReport>> {
  const {
    arms,
    split,
    runPrefix,
    specByArm = {},
    limit,
    includeClean = true,
    concurrency = 10,
  } = options;

  const dataset = JSON.parse(fs.readFileSync(DATASET_PATH, 'utf8')) as MartianSplitDataset;
  let entries: MartianPrEntry[] = dataset.entries.filter(
    (e) => e.split === split && !e.diffMissing && e.diffFile && (includeClean || !e.isClean),
  );
  if (limit && limit > 0) {
    const martian = entries.filter((e) => !e.isClean);
    const clean = entries.filter((e) => e.isClean);
    if (includeClean && limit >= 3 && clean.length > 0) {
      const nClean = Math.max(1, Math.min(clean.length, Math.floor(limit * 0.25)));
      entries = [...martian.slice(0, limit - nClean), ...clean.slice(0, nClean)];
    } else {
      entries = entries.slice(0, limit);
    }
  }

  applyBenchmarkTimeoutProtocol();
  const runtime = await startOfficialCordis();
  const { dualSystemOrchestrator, martianEvaluation, sys1Decision } = runtime.services;

  try {
    const needsSys1 = arms.some((a) => ARM_PRESETS[a].sys1.enabled);
    if (needsSys1 && sys1Decision) {
      const h = await sys1Decision.health();
      console.log(
        `[benchmark] Sys1 ready: model=${h.model} device=${h.device} lora=${h.has_lora} vram=${h.vram_allocated_mb}MB`,
      );
      if (arms.some((a) => ARM_PRESETS[a].sys1.useLora) && !h.has_lora) {
        throw new Error('FATAL: interleaved arm requests useLora=true but sys1-engine has has_lora=false!');
      }
    }

    fs.mkdirSync(RUNS_DIR, { recursive: true });
    const stateByArm = new Map<
      ArmId,
      {
        runId: string;
        progressPath: string;
        spec: DualSystemSpec;
        prResults: PrMartianEvaluation[];
        completedIds: Set<string>;
      }
    >();

    for (const armId of arms) {
      const preset = ARM_PRESETS[armId];
      const spec = specByArm[armId] ?? preset.defaultSpec ?? DEFAULT_DUAL_SYSTEM_SPEC;
      const suffix = armId.toLowerCase().replace(/^v3-/, '');
      const runId = `${runPrefix}-${suffix}`;
      const progressPath = path.join(RUNS_DIR, `${runId}.json`);
      const prResults: PrMartianEvaluation[] = [];
      const completedIds = new Set<string>();
      if (fs.existsSync(progressPath)) {
        try {
          const prev = JSON.parse(fs.readFileSync(progressPath, 'utf8')) as AggregateMartianReport;
          if (Array.isArray(prev.prResults) && prev.armId === armId && prev.split === split) {
            for (const item of prev.prResults) {
              if (!item.errors?.length) {
                prResults.push(item);
                completedIds.add(item.prId);
              }
            }
            if (completedIds.size > 0) {
              console.log(
                `[benchmark] Resuming ${runId} (${armId}): reusing ${completedIds.size}/${entries.length} completed PRs.`,
              );
            }
          }
        } catch {
          // ignore corrupt checkpoint
        }
      }
      stateByArm.set(armId, { runId, progressPath, spec, prResults, completedIds });
    }

    console.log(
      `\n[benchmark] Starting PR-Interleaved Latin-Square Eval | arms=[${arms.join(', ')}] | split=${split} | PRs=${entries.length} | concurrency=${concurrency}`,
    );

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const diffAbs = path.join(ROOT, entry.diffFile!);
      const diffText = fs.readFileSync(diffAbs, 'utf8');
      const diff = parseUnifiedDiff(diffText, entry.id);
      const repoBarePath = entry.repoBarePath ? path.join(ROOT, entry.repoBarePath) : undefined;
      const validRepoPath = repoBarePath && fs.existsSync(repoBarePath) ? repoBarePath : undefined;

      // Rotate execution order per PR (Latin-square) to eliminate intra-PR order & gateway time drift
      for (let j = 0; j < arms.length; j++) {
        const armId = arms[(i + j) % arms.length];
        const preset = ARM_PRESETS[armId];
        const st = stateByArm.get(armId)!;
        if (st.completedIds.has(entry.id)) continue;

        const reviewOut = await dualSystemOrchestrator.reviewPrDiff(diff, {
          prTitle: entry.prTitle,
          spec: st.spec,
          sys1Overrides: preset.sys1,
          concurrency,
          repoBarePath: validRepoPath,
          prHeadRef: entry.prHeadRef,
          contextMode: preset.contextMode,
          ...(preset.orchestratorOptions ?? {}),
        });

        const evalRes = await martianEvaluation.evaluatePr({
          entry,
          findings: reviewOut.findings,
          allL1Candidates: reviewOut.l1VerifiedCandidates,
          brainTokens: reviewOut.brainTokens,
          brainCalls: reviewOut.brainCalls,
          localComputeMs: reviewOut.localComputeMs,
          durationMs: reviewOut.durationMs,
          wallDurationMs: reviewOut.wallDurationMs,
          externalWaitMs: reviewOut.externalWaitMs,
          triageSkippedFiles: reviewOut.triageSkippedFiles,
          totalFiles: reviewOut.totalFiles,
          triageDecisions: reviewOut.triageDecisions,
          gateDecisions: reviewOut.gateDecisions,
          errors: reviewOut.errors,
        });

        st.prResults.push(evalRes);
        st.completedIds.add(entry.id);

        const tag = entry.isClean
          ? `CLEAN(${evalRes.cleanPassed ? 'PASS/0FP' : `FAIL/${evalRes.dedupGroupCount}FP`})`
          : `TP=${evalRes.profileScores.core.tp} FP=${evalRes.profileScores.core.fp} FN=${evalRes.profileScores.core.fn}`;
        const v3RoutesStr =
          (reviewOut.findRelevantFiles ?? 0) > 0
            ? ` | find=${reviewOut.findRelevantFiles ?? 0}/${reviewOut.findRelevantSnippetsKept ?? 0}sn`
            : '';
        console.log(
          `  [PR ${i + 1}/${entries.length}] [${armId.padEnd(12)}] ${entry.id} (${entry.language}) | ${tag} | ` +
            `L1=${reviewOut.l1VerifiedCandidates.length}->out=${reviewOut.findings.length} | ` +
            `files=${evalRes.totalFiles - evalRes.triageSkippedFiles}/${evalRes.totalFiles}` +
            `(repo=${reviewOut.fullRepoFiles},diff=${reviewOut.diffOnlyFiles})${v3RoutesStr} | ` +
            `tokens=${evalRes.brainTokens} | net=${(evalRes.durationMs / 1000).toFixed(1)}s` +
            ((evalRes.externalWaitMs ?? 0) > 0
              ? `(wall=${((evalRes.wallDurationMs ?? evalRes.durationMs) / 1000).toFixed(1)}s,wait=${((evalRes.externalWaitMs ?? 0) / 1000).toFixed(1)}s)`
              : ''),
        );

        const interim = martianEvaluation.aggregate({
          runId: st.runId,
          armId,
          armLabel: preset.label,
          split,
          specVersion: st.spec.version,
          specJson: JSON.stringify(st.spec),
          prResults: st.prResults,
        });
        fs.writeFileSync(st.progressPath, JSON.stringify(interim, null, 2), 'utf8');
      }
    }

    const finalReports: Record<string, AggregateMartianReport> = {};
    for (const armId of arms) {
      const preset = ARM_PRESETS[armId];
      const st = stateByArm.get(armId)!;
      const report = martianEvaluation.aggregate({
        runId: st.runId,
        armId,
        armLabel: preset.label,
        split,
        specVersion: st.spec.version,
        specJson: JSON.stringify(st.spec),
        prResults: st.prResults,
      });
      fs.writeFileSync(st.progressPath, JSON.stringify(report, null, 2), 'utf8');
      printSummary(report, st.progressPath);
      finalReports[armId] = report;
    }
    return finalReports;
  } finally {
    await runtime.stop();
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const providerArg = parseArg('--provider')?.trim();
  if (providerArg) {
    if (!['bcilite', 'bciflash', 'bcilabpro', 'aixj'].includes(providerArg)) {
      throw new Error(`Unknown --provider ${providerArg}. Valid: bcilite, bciflash, bcilabpro, aixj`);
    }
    process.env.CORDIS_LLM_PROVIDER = providerArg;
  }
  const reasoningEffortArg = parseArg('--reasoning-effort')?.trim();
  if (reasoningEffortArg !== undefined) {
    process.env.CORDIS_LLM_REASONING_EFFORT = reasoningEffortArg;
  }
  applyBenchmarkTimeoutProtocol();

  const interleavedArg = parseArg('--interleaved');
  const split = (parseArg('--split') ?? 'dev') as 'dev' | 'test';
  const limit = parseArg('--limit') ? Number.parseInt(parseArg('--limit')!, 10) : undefined;
  const includeClean = !hasFlag('--no-clean');
  const concurrency = parseArg('--concurrency') ? Number.parseInt(parseArg('--concurrency')!, 10) : 10;

  if (interleavedArg) {
    const arms = interleavedArg
      .split(',')
      .map((s) => s.trim().toUpperCase() as ArmId)
      .filter(Boolean);
    for (const a of arms) {
      if (!(a in ARM_PRESETS)) {
        throw new Error(`Unknown arm ${a} in --interleaved. Valid: ${Object.keys(ARM_PRESETS).join(', ')}`);
      }
    }
    const runPrefix = parseArg('--run-prefix') ?? `${split}-v3`;
    const coevolvedSpecPath = parseArg('--coevolved-spec') ?? parseArg('--spec');
    const specByArm: Partial<Record<ArmId, DualSystemSpec>> = {};
    if (coevolvedSpecPath) {
      specByArm['V3-COEVOLVED'] = JSON.parse(fs.readFileSync(coevolvedSpecPath, 'utf8')) as DualSystemSpec;
    }
    runMartianInterleaved({
      arms,
      split,
      runPrefix,
      specByArm,
      limit,
      includeClean,
      concurrency,
    }).catch((err) => {
      console.error('[benchmark] Fatal error:', err);
      process.exit(1);
    });
  } else {
    const armId = ((parseArg('--arm') ?? 'E0').toUpperCase()) as ArmId;
    if (!(armId in ARM_PRESETS)) {
      throw new Error(`Unknown --arm ${armId}. Valid: ${Object.keys(ARM_PRESETS).join(', ')}`);
    }
    const martianLimit = parseArg('--martian-limit')
      ? Number.parseInt(parseArg('--martian-limit')!, 10)
      : undefined;
    const cleanLimit = parseArg('--clean-limit')
      ? Number.parseInt(parseArg('--clean-limit')!, 10)
      : undefined;
    const stratified = hasFlag('--stratified');
    const specPath = parseArg('--spec');
    const spec = specPath
      ? (JSON.parse(fs.readFileSync(specPath, 'utf8')) as DualSystemSpec)
      : (ARM_PRESETS[armId].defaultSpec ?? DEFAULT_DUAL_SYSTEM_SPEC);
    const exportCalibrationPath = parseArg('--export-calibration');
    const untruncated = hasFlag('--untruncated');
    const runId = parseArg('--run-id');

    runMartianArm({
      armId,
      split,
      limit,
      martianLimit,
      cleanLimit,
      stratified,
      includeClean,
      spec,
      runId,
      exportCalibrationPath,
      untruncated,
      concurrency,
    }).catch((err) => {
      console.error('[benchmark] Fatal error:', err);
      process.exit(1);
    });
  }
}
