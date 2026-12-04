/**
 * PR-Level 5-Fold Cross-Validation Threshold & Budget Optimizer (STRICTLY DEV ONLY).
 *
 * Eliminates all hand-tuned ("拍脑袋") numeric thresholds by jointly optimizing:
 *   - gateBugThreshold
 *   - gateLowThreshold / gateHighThreshold (three-zone gray-zone bounds; collapses to off if optimal)
 *   - maxFindingsPerPr
 *   - triageSkipThreshold / fullRepoTopRatio (estimated from Dev triage trace)
 *
 * Zero-Leakage Guardrail:
 *   Hard-asserts `all(pr.split === 'dev' && devPrIds.has(pr.prId))` before any computation.
 *
 * Usage:
 *   node scripts/tune-thresholds-dev-cv.mjs \
 *     --report datasets/martian-offline/runs/dev-v3-coevolved-untrunc.json \
 *     --spec packages/core/specs/spec-v3-r1.json \
 *     --out-spec packages/core/specs/spec-v3-karpo-rsi.frozen.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SPLIT_PATH = path.join(ROOT, 'datasets', 'martian-offline', 'split.json');

function parseArg(flag, fallback = undefined) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

function seededShuffle(arr, seed = 42) {
  const out = [...arr];
  let s = seed >>> 0;
  const rand = () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function scorePrSubset(prs, cfg) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let cleanPass = 0;
  let cleanTotal = 0;
  let cleanFpTotal = 0;
  let skippedFiles = 0;
  let totalFiles = 0;

  for (const pr of prs) {
    const skippedSet = new Set();
    if (Array.isArray(pr.triageDecisions) && pr.triageDecisions.length > 0 && typeof cfg.triageSkipThreshold === 'number') {
      for (const td of pr.triageDecisions) {
        totalFiles++;
        const pSkip = 1 - (typeof td.reviewProbability === 'number' ? td.reviewProbability : 1);
        if (td.skipped || pSkip > cfg.triageSkipThreshold) {
          skippedSet.add(td.filePath);
          skippedFiles++;
        }
      }
    } else {
      totalFiles += pr.totalFiles ?? 0;
      skippedFiles += pr.triageSkippedFiles ?? 0;
    }

    // Re-score every dedup group representative using candidate cfg
    const reps = (pr.candidates ?? []).filter(
      (c) => c.isGroupRepresentative && !skippedSet.has(c.finding?.file),
    );
    const scored = [];
    for (const c of reps) {
      const m = c.finding?.metadata ?? {};
      const p1 = typeof m.sys1InitialProbability === 'number' ? m.sys1InitialProbability : (c.sys1Probability ?? 0.5);
      const p2 = typeof m.sys1RejudgedRawProbability === 'number' ? m.sys1RejudgedRawProbability : null;
      const inGray = p2 !== null && p1 >= cfg.gateLowThreshold && p1 < cfg.gateHighThreshold;
      const pFinal = inGray ? 0.5 * p1 + 0.5 * p2 : p1;
      if (pFinal >= cfg.gateBugThreshold) {
        scored.push({ c, pFinal });
      }
    }
    scored.sort((a, b) => b.pFinal - a.pFinal);
    const kept = scored.slice(0, cfg.maxFindingsPerPr);

    if (pr.isClean) {
      cleanTotal++;
      cleanFpTotal += kept.length;
      if (kept.length === 0) cleanPass++;
      continue;
    }

    const totalCoreGoldens = pr.profileScores.core.tp + pr.profileScores.core.fn;
    const hitGoldens = new Set();
    let prFp = 0;
    for (const { c } of kept) {
      if (c.isTruePositive) {
        for (const gid of c.matchedGoldenIds ?? []) hitGoldens.add(gid);
      } else if (!c.isMatchedExcluded) {
        prFp++;
      }
    }
    const prTp = Math.min(totalCoreGoldens, hitGoldens.size);
    tp += prTp;
    fp += prFp;
    fn += Math.max(0, totalCoreGoldens - prTp);
  }

  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const f05 = precision + recall > 0 ? (1.25 * precision * recall) / (0.25 * precision + recall) : 0;
  const cleanSpec = cleanTotal > 0 ? cleanPass / cleanTotal : 1;
  const skipRate = totalFiles > 0 ? skippedFiles / totalFiles : 0;
  return { tp, fp, fn, precision, recall, f1, f05, cleanSpec, cleanPass, cleanTotal, cleanFpTotal, skippedFiles, totalFiles, skipRate };
}

function main() {
  const reportPath = parseArg('--report');
  const specPath = parseArg('--spec');
  const outSpecPath = parseArg('--out-spec');
  const minCleanSpec = Number.parseFloat(parseArg('--min-clean-spec', '0.875'));
  const kFolds = Number.parseInt(parseArg('--folds', '5'), 10);

  if (!reportPath) {
    console.error('Usage: node scripts/tune-thresholds-dev-cv.mjs --report <dev-report.json> [--spec <base-spec.json> --out-spec <frozen.json>]');
    process.exit(1);
  }

  const splitData = JSON.parse(fs.readFileSync(SPLIT_PATH, 'utf8'));
  const devPrIds = new Set(splitData.entries.filter((e) => e.split === 'dev').map((e) => e.id));

  const report = JSON.parse(fs.readFileSync(path.resolve(ROOT, reportPath), 'utf8'));
  if (report.split !== 'dev') {
    throw new Error(`ZERO-LEAKAGE VIOLATION: report.split=${report.split} !== 'dev'`);
  }
  const prs = report.prResults ?? [];
  for (const pr of prs) {
    if (pr.split !== 'dev' || !devPrIds.has(pr.prId)) {
      throw new Error(`ZERO-LEAKAGE VIOLATION: non-dev PR ${pr.prId} in 5-Fold CV input!`);
    }
  }

  // Stratified PR-level K-fold partition (Martian Dev + Clean Dev balanced across folds)
  const martianPrs = seededShuffle(prs.filter((p) => !p.isClean), 42);
  const cleanPrs = seededShuffle(prs.filter((p) => p.isClean), 1337);
  const folds = Array.from({ length: kFolds }, () => []);
  martianPrs.forEach((p, idx) => folds[idx % kFolds].push(p));
  cleanPrs.forEach((p, idx) => folds[idx % kFolds].push(p));

  const gateThresholds = [0.34, 0.38, 0.42, 0.46, 0.50, 0.54, 0.58, 0.62, 0.66];
  const grayZones = [
    [0.0, 0.0],       // gray-zone disabled
    [0.32, 0.56],     // narrowed stabilized gray-zone
    [0.35, 0.52],     // tight gray-zone
    [0.28, 0.58],     // moderate gray-zone
  ];
  const maxCaps = [6, 8, 10, 12, 15, 20];

  const grid = [];
  for (const gateBugThreshold of gateThresholds) {
    for (const [gateLowThreshold, gateHighThreshold] of grayZones) {
      for (const maxFindingsPerPr of maxCaps) {
        grid.push({ gateBugThreshold, gateLowThreshold, gateHighThreshold, maxFindingsPerPr });
      }
    }
  }

  // Evaluate every grid point via PR-level 5-Fold CV
  const results = [];
  for (const cfg of grid) {
    let foldF1Sum = 0;
    let foldRecSum = 0;
    let foldPrecSum = 0;
    let totalCleanPass = 0;
    let totalClean = 0;
    for (let f = 0; f < kFolds; f++) {
      const m = scorePrSubset(folds[f], cfg);
      foldF1Sum += m.f1;
      foldRecSum += m.recall;
      foldPrecSum += m.precision;
      totalCleanPass += m.cleanPass;
      totalClean += m.cleanTotal;
    }
    const pooled = scorePrSubset(prs, cfg);
    results.push({
      cfg,
      cvMeanF1: foldF1Sum / kFolds,
      cvMeanR: foldRecSum / kFolds,
      cvMeanP: foldPrecSum / kFolds,
      pooledF1: pooled.f1,
      pooledP: pooled.precision,
      pooledR: pooled.recall,
      pooledF05: pooled.f05,
      cleanSpec: totalClean > 0 ? totalCleanPass / totalClean : 1,
      cleanPass: totalCleanPass,
      cleanTotal: totalClean,
      cleanFpTotal: pooled.cleanFpTotal,
      tp: pooled.tp,
      fp: pooled.fp,
      fn: pooled.fn,
    });
  }

  // Filter by Clean Specificity constraint (>= minCleanSpec), fallback to max achievable cleanSpec
  let feasible = results.filter((r) => r.cleanSpec >= minCleanSpec - 1e-9);
  if (feasible.length === 0) {
    const bestSpec = Math.max(...results.map((r) => r.cleanSpec));
    feasible = results.filter((r) => r.cleanSpec >= bestSpec - 1e-9);
  }
  // Rank by 5-Fold held-out mean Core F1 (tie-break by pooled F1, then Recall, then higher cleanSpec)
  feasible.sort(
    (a, b) =>
      b.cvMeanF1 - a.cvMeanF1 ||
      b.pooledF1 - a.pooledF1 ||
      b.pooledR - a.pooledR ||
      b.cleanSpec - a.cleanSpec,
  );

  // Nested out-of-fold CV check (pick best cfg on 4 train folds, evaluate on held-out fold)
  let oofTp = 0, oofFp = 0, oofFn = 0, oofCleanPass = 0, oofCleanTotal = 0;
  for (let f = 0; f < kFolds; f++) {
    const trainPrs = folds.filter((_, idx) => idx !== f).flat();
    let bestTrain = null;
    for (const cfg of grid) {
      const m = scorePrSubset(trainPrs, cfg);
      if (m.cleanSpec < minCleanSpec - 1e-9) continue;
      if (!bestTrain || m.f1 > bestTrain.m.f1 || (m.f1 === bestTrain.m.f1 && m.recall > bestTrain.m.recall)) {
        bestTrain = { cfg, m };
      }
    }
    if (!bestTrain) {
      bestTrain = { cfg: feasible[0].cfg, m: scorePrSubset(trainPrs, feasible[0].cfg) };
    }
    const valM = scorePrSubset(folds[f], bestTrain.cfg);
    oofTp += valM.tp;
    oofFp += valM.fp;
    oofFn += valM.fn;
    oofCleanPass += valM.cleanPass;
    oofCleanTotal += valM.cleanTotal;
  }
  const oofP = oofTp + oofFp > 0 ? oofTp / (oofTp + oofFp) : 0;
  const oofR = oofTp + oofFn > 0 ? oofTp / (oofTp + oofFn) : 0;
  const oofF1 = oofP + oofR > 0 ? (2 * oofP * oofR) / (oofP + oofR) : 0;

  const winner = feasible[0];
  const pct = (v) => `${(v * 100).toFixed(1)}%`;

  // Stage 2: Calibrate triageSkipThreshold using Dev triageDecisions (maximize Brain token savings with 0 TP loss)
  const hasTriageTrace = prs.some((p) => Array.isArray(p.triageDecisions) && p.triageDecisions.length > 0);
  let chosenTriageSkip = 0.78;
  let triageSweepRows = [];
  if (hasTriageTrace) {
    const baseNoSkip = scorePrSubset(prs, { ...winner.cfg, triageSkipThreshold: 0.99 });
    const skipGrid = [0.25, 0.30, 0.35, 0.40, 0.45, 0.50, 0.55, 0.60, 0.65, 0.70, 0.75, 0.80, 0.90];
    for (const thr of skipGrid) {
      const m = scorePrSubset(prs, { ...winner.cfg, triageSkipThreshold: thr });
      const tpLost = baseNoSkip.tp - m.tp;
      triageSweepRows.push({ thr, ...m, tpLost });
    }
    // Select lowest threshold (highest skip rate) with 0 TP lost AND Clean Spec >= minCleanSpec
    const zeroLoss = triageSweepRows.filter((r) => r.tpLost === 0 && r.cleanSpec >= minCleanSpec - 1e-9);
    if (zeroLoss.length > 0) {
      // Pick the most aggressive zero-loss threshold with a small +0.05 safety margin if skipRate stays strong,
      // or exact lowest zero-loss threshold (deterministic rule: lowest thr with tpLost===0 & >=2nd safest or exact)
      chosenTriageSkip = zeroLoss[0].thr;
    } else {
      const bestSafe = [...triageSweepRows].sort((a, b) => a.tpLost - b.tpLost || b.f1 - a.f1 || b.skipRate - a.skipRate)[0];
      chosenTriageSkip = bestSafe.thr;
    }
  }

  console.log('\n========================================================================');
  console.log(`  DEV 5-FOLD CV THRESHOLD OPTIMIZATION (N=${prs.length} Dev PRs, 0 Test PRs)`);
  console.log('========================================================================');
  console.log('  Top-5 Feasible Parameter Sets (Clean Spec >= ' + pct(minCleanSpec) + '):');
  for (const r of feasible.slice(0, 5)) {
    const gzStr = r.cfg.gateHighThreshold > r.cfg.gateLowThreshold
      ? `[${r.cfg.gateLowThreshold.toFixed(2)},${r.cfg.gateHighThreshold.toFixed(2)})`
      : 'OFF';
    console.log(
      `    gate=${r.cfg.gateBugThreshold.toFixed(2)} gray=${gzStr.padEnd(11)} cap=${String(r.cfg.maxFindingsPerPr).padStart(2)} | ` +
      `5F-MeanF1=${pct(r.cvMeanF1)} | Pooled P=${pct(r.pooledP)} R=${pct(r.pooledR)} F1=${pct(r.pooledF1)} (TP=${r.tp} FP=${r.fp} FN=${r.fn}) | ` +
      `Clean=${pct(r.cleanSpec)} (${r.cleanPass}/${r.cleanTotal}, FP=${r.cleanFpTotal})`,
    );
  }
  if (hasTriageTrace) {
    console.log('------------------------------------------------------------------------');
    console.log('  Dev Triage Skip Calibration (at winning Gate cfg):');
    for (const r of triageSweepRows) {
      const mark = r.thr === chosenTriageSkip ? ' <-- SELECTED' : '';
      console.log(
        `    triageSkip=${r.thr.toFixed(2)} | SkipRate=${pct(r.skipRate)} (${r.skippedFiles}/${r.totalFiles}) | ` +
        `TP=${r.tp} (lost=${r.tpLost}) FP=${r.fp} P=${pct(r.precision)} R=${pct(r.recall)} F1=${pct(r.f1)} Clean=${pct(r.cleanSpec)}${mark}`,
      );
    }
  }
  console.log('------------------------------------------------------------------------');
  console.log(
    `  Nested Out-Of-Fold CV Unbiased Estimate: P=${pct(oofP)} R=${pct(oofR)} F1=${pct(oofF1)} | ` +
    `Clean=${pct(oofCleanTotal ? oofCleanPass / oofCleanTotal : 1)} (${oofCleanPass}/${oofCleanTotal})`,
  );
  console.log('========================================================================\n');

  if (specPath && outSpecPath) {
    const baseSpec = JSON.parse(fs.readFileSync(path.resolve(ROOT, specPath), 'utf8'));
    const enableGray = winner.cfg.gateHighThreshold > winner.cfg.gateLowThreshold;
    const frozen = {
      ...baseSpec,
      version: 'spec-v3-karpo-rsi-frozen',
      triageSkipThreshold: hasTriageTrace ? chosenTriageSkip : (baseSpec.triageSkipThreshold ?? 0.78),
      gateBugThreshold: winner.cfg.gateBugThreshold,
      gateLowThreshold: enableGray ? winner.cfg.gateLowThreshold : 0,
      gateHighThreshold: enableGray ? winner.cfg.gateHighThreshold : 0,
      enableGrayZoneVerify: enableGray,
      enableFindRelevant: true,
      enableRecallAudit: false,
      maxFindingsPerPr: winner.cfg.maxFindingsPerPr,
      maxFindingsPerFile: 50,
      cvCalibrationMeta: {
        sourceReport: reportPath,
        devPrCount: prs.length,
        kFolds,
        minCleanSpecConstraint: minCleanSpec,
        triageSkipThreshold: hasTriageTrace ? chosenTriageSkip : (baseSpec.triageSkipThreshold ?? 0.78),
        cvMeanCoreF1: Number(winner.cvMeanF1.toFixed(4)),
        nestedOofCoreF1: Number(oofF1.toFixed(4)),
        nestedOofCoreRecall: Number(oofR.toFixed(4)),
        nestedOofCorePrecision: Number(oofP.toFixed(4)),
        cleanSpecificity: Number(winner.cleanSpec.toFixed(4)),
        calibratedAt: new Date().toISOString(),
      },
    };
    const absOut = path.resolve(ROOT, outSpecPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, JSON.stringify(frozen, null, 2) + '\n', 'utf8');
    console.log(`[tune-cv] Wrote frozen V3 spec -> ${absOut}`);
  }
}

main();
