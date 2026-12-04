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
import { parseUnifiedDiff } from '../src/plugins/services/dual-system-orchestrator.js';
import { DEFAULT_DUAL_SYSTEM_SPEC } from '../src/plugins/services/rsi-evolver.js';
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

const DATASET_PATH = path.join(ROOT, 'datasets', 'martian-offline', 'split.json');
const RUNS_DIR = path.join(ROOT, 'datasets', 'martian-offline', 'runs');

type ArmId = 'E0' | 'E1' | 'E2' | 'E3' | 'E4' | 'E5' | 'M0' | 'M1' | 'M2' | 'M3' | 'M4' | 'M4-LLM';

interface ArmPreset {
  label: string;
  sys1: Partial<Sys1DecisionConfig>;
  contextMode: 'diff-only' | 'full-repo' | 'auto';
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
};

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx < 0 || idx + 1 >= process.argv.length) return undefined;
  return process.argv[idx + 1];
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

export async function runMartianArm(options: {
  armId: ArmId;
  split: 'dev' | 'test';
  limit?: number;
  includeClean?: boolean;
  spec?: DualSystemSpec;
  runId?: string;
  exportCalibrationPath?: string;
  concurrency?: number;
  runtime?: OfficialCordisRuntime;
}): Promise<AggregateMartianReport> {
  const {
    armId,
    split,
    limit,
    includeClean = true,
    spec = DEFAULT_DUAL_SYSTEM_SPEC,
    runId = `${split}-${armId.toLowerCase()}-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`,
    exportCalibrationPath,
    concurrency = 10,
  } = options;

  const preset = ARM_PRESETS[armId];
  const dataset = JSON.parse(fs.readFileSync(DATASET_PATH, 'utf8')) as MartianSplitDataset;
  let entries: MartianPrEntry[] = dataset.entries.filter(
    (e) => e.split === split && !e.diffMissing && e.diffFile && (includeClean || !e.isClean),
  );
  if (limit && limit > 0) {
    // Keep proportional mix when limited: prioritize martian PRs + at least 1 clean PR if limit >= 3
    const martian = entries.filter((e) => !e.isClean);
    const clean = entries.filter((e) => e.isClean);
    if (includeClean && limit >= 3 && clean.length > 0) {
      const nClean = Math.max(1, Math.min(clean.length, Math.floor(limit * 0.25)));
      entries = [...martian.slice(0, limit - nClean), ...clean.slice(0, nClean)];
    } else {
      entries = entries.slice(0, limit);
    }
  }

  const ownedLoader = !options.runtime;
  const runtime = options.runtime ?? (await startOfficialCordis());
  const { dualSystemOrchestrator, martianEvaluation, sys1Decision } = runtime.services;

  try {
    if (preset.sys1.enabled && sys1Decision) {
      const h = await sys1Decision.health();
      console.log(
        `[benchmark] Sys1 ready: model=${h.model} device=${h.device} lora=${h.has_lora} vram=${h.vram_allocated_mb}MB`,
      );
      if (preset.sys1.useLora && !h.has_lora) {
        console.warn('[benchmark] WARNING: arm requests useLora=true but sys1-engine has no LoRA loaded!');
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

      const effectiveSys1 =
        exportCalibrationPath && split === 'dev'
          ? { ...preset.sys1, gateBugThreshold: 0, triageSkipThreshold: 0.99 }
          : preset.sys1;

      const repoBarePath = entry.repoBarePath ? path.join(ROOT, entry.repoBarePath) : undefined;
      const reviewOut = await dualSystemOrchestrator.reviewPrDiff(diff, {
        prTitle: entry.prTitle,
        spec,
        sys1Overrides: effectiveSys1,
        concurrency,
        repoBarePath: repoBarePath && fs.existsSync(repoBarePath) ? repoBarePath : undefined,
        prHeadRef: entry.prHeadRef,
        contextMode: preset.contextMode,
      });

      const evalRes = await martianEvaluation.evaluatePr({
        entry,
        findings: reviewOut.findings,
        allL1Candidates: reviewOut.l1VerifiedCandidates,
        brainTokens: reviewOut.brainTokens,
        durationMs: reviewOut.durationMs,
        wallDurationMs: reviewOut.wallDurationMs,
        externalWaitMs: reviewOut.externalWaitMs,
        triageSkippedFiles: reviewOut.triageSkippedFiles,
        totalFiles: reviewOut.totalFiles,
        tttMetrics: reviewOut.tttMetrics,
        gateDecisions: reviewOut.gateDecisions,
        errors: reviewOut.errors,
      });

      prResults.push(evalRes);

      // Export Dev-only calibration samples (strictly forbidden on test split!)
      if (exportCalibrationPath && split === 'dev') {
        const prPrefix = buildPrSys1Prefix(entry.prTitle, diff);
        const tpFiles = new Set(
          evalRes.candidates.filter((c) => c.isTruePositive).map((c) => c.finding.file),
        );
        // 1) File-level Triage calibration samples (3-way routing: 0=high/full-repo, 1=low/diff-only, 2=skip)
        const TRIVIAL_SKIP_RE = /\.(?:md|mdx|txt|rst|json|ya?ml|toml|css|scss|less|svg|po|pot|locales?)$/i;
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
      console.log(
        `  [${i + 1}/${entries.length}] ${entry.id} (${entry.language}) | ${tag} | ` +
          `files=${evalRes.totalFiles - evalRes.triageSkippedFiles}/${evalRes.totalFiles}` +
          `(repo=${reviewOut.fullRepoFiles},diff=${reviewOut.diffOnlyFiles}) | ` +
          `tokens=${evalRes.brainTokens} | net=${(evalRes.durationMs / 1000).toFixed(1)}s` +
          ((evalRes.externalWaitMs ?? 0) > 0
            ? `(wall=${((evalRes.wallDurationMs ?? evalRes.durationMs) / 1000).toFixed(1)}s,wait=${((evalRes.externalWaitMs ?? 0) / 1000).toFixed(1)}s)`
            : '') +
          (evalRes.tttMetrics?.ran
            ? ` | TTT(${evalRes.tttMetrics.steps_completed}st,drift=${evalRes.tttMetrics.param_drift_l2.toFixed(3)},${evalRes.tttMetrics.duration_ms.toFixed(0)}ms)`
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
    `  Efficiency     | AvgBrainTokens/PR=${Math.round(report.efficiency.avgBrainTokensPerPr)} | ` +
      `TriageSkip=${pct(report.efficiency.triageSkipRate)} | ` +
      `AvgNetLatency=${(report.efficiency.avgNetDurationMsPerPr / 1000).toFixed(1)}s ` +
      `(Wall=${(report.efficiency.avgDurationMsPerPr / 1000).toFixed(1)}s, ExtWait=${(report.efficiency.avgExternalWaitMsPerPr / 1000).toFixed(1)}s)`,
  );
  console.log(`  Report saved   | ${outPath}`);
  console.log('='.repeat(76) + '\n');
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const armId = ((parseArg('--arm') ?? 'E0').toUpperCase()) as ArmId;
  if (!(armId in ARM_PRESETS)) {
    throw new Error(`Unknown --arm ${armId}. Valid: ${Object.keys(ARM_PRESETS).join(', ')}`);
  }
  const split = (parseArg('--split') ?? 'dev') as 'dev' | 'test';
  const limit = parseArg('--limit') ? Number.parseInt(parseArg('--limit')!, 10) : undefined;
  const specPath = parseArg('--spec');
  const spec = specPath
    ? (JSON.parse(fs.readFileSync(specPath, 'utf8')) as DualSystemSpec)
    : DEFAULT_DUAL_SYSTEM_SPEC;
  const exportCalibrationPath = parseArg('--export-calibration');
  const runId = parseArg('--run-id');
  const includeClean = !hasFlag('--no-clean');
  const concurrency = parseArg('--concurrency') ? Number.parseInt(parseArg('--concurrency')!, 10) : 10;

  runMartianArm({
    armId,
    split,
    limit,
    includeClean,
    spec,
    runId,
    exportCalibrationPath,
    concurrency,
  }).catch((err) => {
    console.error('[benchmark] Fatal error:', err);
    process.exit(1);
  });
}
