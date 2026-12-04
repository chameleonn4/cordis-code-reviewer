/**
 * System-Level Recursive Self-Improvement (RSI) Evolution Runner.
 *
 * Strictly operates on the Dev split (enforced in code — refuses test split).
 * Loop:
 *   1. Evaluate current promoted Spec v_t on Dev PRs
 *   2. Diagnose FP / Clean-FP / Missed Golden trajectories
 *   3. Ask Meta-Proposer (bcilabpro) for next Spec v_{t+1}
 *   4. Evaluate Spec v_{t+1} on Dev PRs
 *   5. Promote only if Dev Core F1 improves without regressing Clean Specificity
 *   6. Persist versioned specs & evolution ledger to datasets/martian-offline/runs/rsi/
 */

import { config as loadDotenv } from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startOfficialCordis } from './official-loader.js';
import { runMartianArm } from './benchmark-martian.js';
import {
  DEFAULT_DUAL_SYSTEM_SPEC,
  DEFAULT_V3_HIGH_RECALL_SPEC,
  shouldPromoteCandidate,
} from '../src/plugins/services/rsi-evolver.js';
import type { DualSystemSpec, RsiIterationRecord } from '../src/types/dual-system.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
loadDotenv({ path: path.join(ROOT, '.env') });

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx < 0 || idx + 1 >= process.argv.length) return undefined;
  return process.argv[idx + 1];
}

async function main() {
  const rounds = Number.parseInt(parseArg('--rounds') ?? '3', 10);
  const limit = parseArg('--limit') ? Number.parseInt(parseArg('--limit')!, 10) : undefined;
  const armId = ((parseArg('--arm') ?? 'M4').toUpperCase()) as
    | 'E2'
    | 'E3'
    | 'E4'
    | 'E5'
    | 'M2'
    | 'M3'
    | 'M4'
    | 'M4-LLM'
    | 'V3-OPT-A'
    | 'V3-FAST'
    | 'V3-COEVOLVED';
  const concurrency = parseArg('--concurrency') ? Number.parseInt(parseArg('--concurrency')!, 10) : 10;
  const initSpecPath = parseArg('--spec');
  const runId = parseArg('--run-id') ?? `rsi-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
  const outDir = path.join(ROOT, 'datasets', 'martian-offline', 'runs', 'rsi', runId);
  fs.mkdirSync(outDir, { recursive: true });

  const defaultSpec = armId.startsWith('V3') ? DEFAULT_V3_HIGH_RECALL_SPEC : DEFAULT_DUAL_SYSTEM_SPEC;
  let bestSpec: DualSystemSpec = initSpecPath
    ? (JSON.parse(fs.readFileSync(initSpecPath, 'utf8')) as DualSystemSpec)
    : defaultSpec;

  const runtime = await startOfficialCordis();
  try {
    const ledger: RsiIterationRecord[] = [];
    const saveSpec = (spec: DualSystemSpec) => {
      const p = path.join(outDir, `${spec.version}.json`);
      fs.writeFileSync(p, JSON.stringify(spec, null, 2), 'utf8');
      return p;
    };

    const v0Path = saveSpec(bestSpec);
    console.log(`[rsi] Round 0 baseline evaluation on DEV split (${bestSpec.version})...`);
    let bestReport = await runMartianArm({
      armId,
      split: 'dev',
      limit,
      spec: bestSpec,
      runId: `${runId}-iter0`,
      concurrency,
      runtime,
    });

    ledger.push({
      iteration: 0,
      candidateSpecVersion: bestSpec.version,
      parentSpecVersion: 'none',
      promoted: true,
      promotionReason: 'Initial baseline',
      devCoreF1: bestReport.profiles.core.f1,
      devStrictF1: bestReport.profiles.strict.f1,
      devPrecision: bestReport.profiles.core.precision,
      devRecall: bestReport.profiles.core.recall,
      devCleanSpecificity: bestReport.cleanMetrics.specificity,
      rationale: bestSpec.rationale,
      specPath: v0Path,
    });

    let consecutiveRejects = 0;
    for (let r = 1; r <= rounds; r++) {
      console.log(`\n[rsi] === Iteration ${r}/${rounds}: Diagnosing & proposing candidate spec ===`);
      const existingSpecPath = path.join(outDir, `spec-v${bestSpec.iteration + 1}-rsi.json`);
      let candidateSpec: DualSystemSpec;
      let specPath: string;
      if (fs.existsSync(existingSpecPath)) {
        candidateSpec = JSON.parse(fs.readFileSync(existingSpecPath, 'utf8')) as DualSystemSpec;
        specPath = existingSpecPath;
        console.log(`[rsi] Reusing existing proposed spec ${candidateSpec.version}: ${candidateSpec.rationale}`);
      } else {
        candidateSpec = await runtime.services.rsiEvolver.proposeNextSpec(bestSpec, bestReport);
        specPath = saveSpec(candidateSpec);
        console.log(`[rsi] Proposed ${candidateSpec.version}: ${candidateSpec.rationale}`);
      }

      const candidateReport = await runMartianArm({
        armId,
        split: 'dev',
        limit,
        spec: candidateSpec,
        runId: `${runId}-iter${r}`,
        concurrency,
        runtime,
      });

      const gate = shouldPromoteCandidate(bestReport, candidateReport);
      console.log(`[rsi] Gate decision for ${candidateSpec.version}: ${gate.reason}`);

      ledger.push({
        iteration: r,
        candidateSpecVersion: candidateSpec.version,
        parentSpecVersion: bestSpec.version,
        promoted: gate.promoted,
        promotionReason: gate.reason,
        devCoreF1: candidateReport.profiles.core.f1,
        devStrictF1: candidateReport.profiles.strict.f1,
        devPrecision: candidateReport.profiles.core.precision,
        devRecall: candidateReport.profiles.core.recall,
        devCleanSpecificity: candidateReport.cleanMetrics.specificity,
        rationale: candidateSpec.rationale,
        specPath,
      });

      if (gate.promoted) {
        bestSpec = candidateSpec;
        bestReport = candidateReport;
        consecutiveRejects = 0;
        fs.writeFileSync(path.join(outDir, 'best-spec.json'), JSON.stringify(bestSpec, null, 2), 'utf8');
      } else {
        consecutiveRejects++;
      }

      fs.writeFileSync(path.join(outDir, 'ledger.json'), JSON.stringify(ledger, null, 2), 'utf8');
      if (consecutiveRejects >= 2) {
        console.log('[rsi] Early stopping after 2 consecutive rejected iterations.');
        break;
      }
    }

    fs.writeFileSync(path.join(outDir, 'best-spec.json'), JSON.stringify(bestSpec, null, 2), 'utf8');
    console.log(`\n[rsi] Evolution complete! Best promoted spec: ${bestSpec.version} -> ${path.join(outDir, 'best-spec.json')}`);
  } finally {
    await runtime.stop();
  }
}

main().catch((err) => {
  console.error('[rsi] Fatal error:', err);
  process.exit(1);
});
