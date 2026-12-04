#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const DEFAULT_INPUT = path.join(ROOT, 'datasets', 'martian-offline', 'runs', 'dev-v4-dev33-hybrid-evolved-dayn-untrunc.json');
const DEFAULT_OUT_SPEC = path.join(ROOT, 'packages', 'core', 'specs', 'spec-v4-critic-evolved.frozen.json');

const inputPath = process.argv.includes('--input')
  ? path.resolve(process.argv[process.argv.indexOf('--input') + 1])
  : DEFAULT_INPUT;
const outSpecPath = process.argv.includes('--out-spec')
  ? path.resolve(process.argv[process.argv.indexOf('--out-spec') + 1])
  : DEFAULT_OUT_SPEC;

const report = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
if (report.split !== 'dev') {
  console.error(`[ABORT] Refusing to tune on non-dev split: split=${report.split}`);
  process.exit(1);
}

const { DEFAULT_V4_HIGH_RECALL_SPEC } = await import(
  pathToFileURL(path.join(ROOT, 'packages', 'core', 'dist', 'plugins', 'services', 'rsi-evolver.js')).href
);

const SEV_BONUS = { critical: 0.04, error: 0.02, warning: 0, info: -0.04 };
const SEV_ORDER = { critical: 0, error: 1, warning: 2, info: 3 };
const TEST_FILE_RE = /(?:_test\.|\.test\.|\.spec\.|(?:^|\/)tests?\/|(?:^|\/)specs?\/)/i;

function getCriticConf(c) {
  return c.finding?.metadata?.criticConfidence ?? c.sys1Probability ?? c.finding?.metadata?.confidence ?? 0;
}

function getCriticVerdict(c) {
  return c.finding?.metadata?.criticVerdict ?? 'confirm';
}

function compositeScore(c) {
  const f = c.finding || {};
  return getCriticConf(c) + (SEV_BONUS[f.severity] ?? 0) + (TEST_FILE_RE.test(f.file ?? '') ? -0.08 : 0);
}

function filterCandidates(pr, confirmTh, warningTh, maxPerPr) {
  const kept = [];
  for (const c of pr.candidates || []) {
    const conf = getCriticConf(c);
    const verdict = getCriticVerdict(c);
    if (verdict === 'reject') continue;
    const pass = (verdict === 'confirm' && conf >= confirmTh) || conf >= warningTh;
    if (pass) kept.push(c);
  }
  kept.sort((a, b) => {
    const sa = compositeScore(a);
    const sb = compositeScore(b);
    if (sb !== sa) return sb - sa;
    const ca = getCriticConf(a);
    const cb = getCriticConf(b);
    if (cb !== ca) return cb - ca;
    return (SEV_ORDER[a.finding?.severity] ?? 9) - (SEV_ORDER[b.finding?.severity] ?? 9);
  });
  return kept.slice(0, maxPerPr);
}

function evaluatePrSubset(prs, confirmTh, warningTh, maxPerPr) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let cleanTotal = 0;
  let cleanPass = 0;
  let cleanFp = 0;

  for (const pr of prs) {
    const kept = filterCandidates(pr, confirmTh, warningTh, maxPerPr);
    if (pr.isClean) {
      cleanTotal++;
      if (kept.length === 0) cleanPass++;
      cleanFp += kept.length;
      continue;
    }
    const totalCoreGoldens = (pr.profileScores?.core?.tp ?? 0) + (pr.profileScores?.core?.fn ?? 0);
    const matched = new Set();
    const seenGroups = new Set();
    let prFp = 0;
    for (const c of kept) {
      if (seenGroups.has(c.dedupGroupId)) continue;
      seenGroups.add(c.dedupGroupId);
      if (c.isTruePositive) {
        for (const g of c.matchedGoldenIds || []) matched.add(g);
      } else if (!c.isMatchedExcluded) {
        prFp++;
      }
    }
    const prTp = Math.min(totalCoreGoldens, matched.size);
    tp += prTp;
    fp += prFp;
    fn += Math.max(0, totalCoreGoldens - prTp);
  }

  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = 2 * tp + fp + fn > 0 ? (2 * tp) / (2 * tp + fp + fn) : 0;
  const cleanSpecificity = cleanTotal > 0 ? cleanPass / cleanTotal : 1;
  return { tp, fp, fn, precision, recall, f1, cleanTotal, cleanPass, cleanFp, cleanSpecificity };
}

function computeCalibration(samples) {
  const n = samples.length;
  if (n === 0) return { n: 0, auroc: 0.5, brier: 0, ece: 0 };
  let brier = 0;
  for (const s of samples) brier += (s.prob - s.label) ** 2;
  brier /= n;

  const bins = Array.from({ length: 10 }, () => ({ n: 0, sumP: 0, sumY: 0 }));
  for (const s of samples) {
    const idx = Math.min(9, Math.max(0, Math.floor(s.prob * 10)));
    bins[idx].n++;
    bins[idx].sumP += s.prob;
    bins[idx].sumY += s.label;
  }
  let ece = 0;
  for (const b of bins) {
    if (b.n > 0) ece += (b.n / n) * Math.abs(b.sumP / b.n - b.sumY / b.n);
  }

  const pos = samples.filter((s) => s.label === 1);
  const neg = samples.filter((s) => s.label === 0);
  let auroc = 0.5;
  if (pos.length > 0 && neg.length > 0) {
    let wins = 0;
    for (const p of pos) {
      for (const q of neg) {
        if (p.prob > q.prob) wins += 1;
        else if (p.prob === q.prob) wins += 0.5;
      }
    }
    auroc = wins / (pos.length * neg.length);
  }
  return { n, auroc, brier, ece };
}

// Stratified 5-Fold split (Clean vs Buggy PRs)
const cleanPrs = report.prResults.filter((p) => p.isClean);
const buggyPrs = report.prResults.filter((p) => !p.isClean);
const folds = Array.from({ length: 5 }, () => []);
cleanPrs.forEach((p, i) => folds[i % 5].push(p));
buggyPrs.forEach((p, i) => folds[i % 5].push(p));

const confirmGrid = [];
for (let c = 0.72; c <= 0.901; c += 0.02) confirmGrid.push(Number(c.toFixed(2)));
const warningGrid = [];
for (let w = 0.65; w <= 0.901; w += 0.02) warningGrid.push(Number(w.toFixed(2)));
const maxCapGrid = [4, 5, 6, 8, 10, 12, 15];

function selectBestParams(trainPrs, targetCleanSpec = 0.875) {
  let bestQualified = null;
  let bestFallback = null;

  for (const confirmTh of confirmGrid) {
    for (const warningTh of warningGrid) {
      if (warningTh > confirmTh) continue;
      for (const maxPerPr of maxCapGrid) {
        const m = evaluatePrSubset(trainPrs, confirmTh, warningTh, maxPerPr);
        const cand = { confirmTh, warningTh, maxPerPr, ...m };
        if (m.cleanSpecificity >= targetCleanSpec) {
          if (
            !bestQualified ||
            cand.f1 > bestQualified.f1 + 1e-9 ||
            (Math.abs(cand.f1 - bestQualified.f1) <= 1e-9 &&
              (cand.cleanSpecificity > bestQualified.cleanSpecificity ||
                (cand.cleanSpecificity === bestQualified.cleanSpecificity && cand.precision > bestQualified.precision)))
          ) {
            bestQualified = cand;
          }
        }
        if (
          !bestFallback ||
          cand.cleanSpecificity > bestFallback.cleanSpecificity + 1e-9 ||
          (Math.abs(cand.cleanSpecificity - bestFallback.cleanSpecificity) <= 1e-9 && cand.f1 > bestFallback.f1)
        ) {
          bestFallback = cand;
        }
      }
    }
  }
  return bestQualified ?? bestFallback;
}

// Nested 5-Fold OOF CV
let oofTp = 0;
let oofFp = 0;
let oofFn = 0;
let oofCleanTotal = 0;
let oofCleanPass = 0;
let oofCleanFp = 0;

console.log('=== Dev Stratified 5-Fold CV Critic Threshold Calibration ===');
for (let f = 0; f < 5; f++) {
  const valPrs = folds[f];
  const trainPrs = folds.filter((_, idx) => idx !== f).flat();
  const chosen = selectBestParams(trainPrs, 0.875);
  const valM = evaluatePrSubset(valPrs, chosen.confirmTh, chosen.warningTh, chosen.maxPerPr);
  oofTp += valM.tp;
  oofFp += valM.fp;
  oofFn += valM.fn;
  oofCleanTotal += valM.cleanTotal;
  oofCleanPass += valM.cleanPass;
  oofCleanFp += valM.cleanFp;
  console.log(
    `Fold ${f + 1}: train(confirm=${chosen.confirmTh.toFixed(2)}, warn=${chosen.warningTh.toFixed(2)}, cap=${chosen.maxPerPr}) -> val Core F1=${(valM.f1 * 100).toFixed(1)}% (TP=${valM.tp}, FP=${valM.fp}, FN=${valM.fn}), Clean=${valM.cleanPass}/${valM.cleanTotal}`,
  );
}

const oofP = oofTp + oofFp > 0 ? oofTp / (oofTp + oofFp) : 0;
const oofR = oofTp + oofFn > 0 ? oofTp / (oofTp + oofFn) : 0;
const oofF1 = 2 * oofTp + oofFp + oofFn > 0 ? (2 * oofTp) / (2 * oofTp + oofFp + oofFn) : 0;
const oofCleanSpec = oofCleanTotal > 0 ? oofCleanPass / oofCleanTotal : 1;
console.log(
  `\nNested 5-Fold OOF CV | Core P=${(oofP * 100).toFixed(1)}% R=${(oofR * 100).toFixed(1)}% F1=${(oofF1 * 100).toFixed(1)}% (TP=${oofTp} FP=${oofFp} FN=${oofFn}) | Clean Specificity=${(oofCleanSpec * 100).toFixed(1)}% (${oofCleanPass}/${oofCleanTotal}, CleanFP=${oofCleanFp})`,
);

// Full-Dev selection
const fullBest = selectBestParams(report.prResults, 0.875);
console.log(
  `Full-Dev Calibrated    | confirm=${fullBest.confirmTh.toFixed(2)} warn=${fullBest.warningTh.toFixed(2)} cap=${fullBest.maxPerPr} | Core P=${(fullBest.precision * 100).toFixed(1)}% R=${(fullBest.recall * 100).toFixed(1)}% F1=${(fullBest.f1 * 100).toFixed(1)}% (TP=${fullBest.tp} FP=${fullBest.fp} FN=${fullBest.fn}) | Clean=${(fullBest.cleanSpecificity * 100).toFixed(1)}% (${fullBest.cleanPass}/${fullBest.cleanTotal}, CleanFP=${fullBest.cleanFp})`,
);

// Calibration metrics
const allCalSamples = report.prResults.flatMap((p) => p.calibrationSamples || []);
const inlineSamples = report.prResults.flatMap((p) =>
  (p.candidates || []).map((c) => ({ prob: getCriticConf(c), label: c.isTruePositive ? 1 : 0 })),
);
const calAll = computeCalibration(allCalSamples);
const calInline = computeCalibration(inlineSamples);
console.log(
  `Critic Calibration (All L1, N=${calAll.n})    | AUROC=${calAll.auroc.toFixed(4)} | Brier=${calAll.brier.toFixed(4)} | ECE=${calAll.ece.toFixed(4)}`,
);
console.log(
  `Critic Calibration (Inline, N=${calInline.n}) | AUROC=${calInline.auroc.toFixed(4)} | Brier=${calInline.brier.toFixed(4)} | ECE=${calInline.ece.toFixed(4)}`,
);

// Write frozen spec
const frozenSpec = {
  ...DEFAULT_V4_HIGH_RECALL_SPEC,
  version: 'spec-v4-critic-evolved-frozen',
  rationale: `V4 self-evolved high-recall spec with Dev 5-Fold CV calibrated Critic thresholds (confirm=${fullBest.confirmTh.toFixed(2)}, warn=${fullBest.warningTh.toFixed(2)}, maxPerPr=${fullBest.maxPerPr}; OOF Core F1=${(oofF1 * 100).toFixed(1)}%, Clean=${(oofCleanSpec * 100).toFixed(1)}%).`,
  criticConfirmThreshold: fullBest.confirmTh,
  criticWarningThreshold: fullBest.warningTh,
  maxFindingsPerPr: fullBest.maxPerPr,
};

fs.mkdirSync(path.dirname(outSpecPath), { recursive: true });
fs.writeFileSync(outSpecPath, JSON.stringify(frozenSpec, null, 2) + '\n', 'utf8');
console.log(`\nSaved frozen spec -> ${path.relative(ROOT, outSpecPath)}`);
