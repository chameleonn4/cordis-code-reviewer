/**
 * Summarize W11 C1 Interleaved Frozen Test Comparison (`C1-E0` vs `C1-KARPO`):
 * - Computes 2,000-resample PR-level paired Bootstrap 95% CIs for Core/Strict F1, Precision, Recall,
 *   Brain Token savings %, and Net Duration savings %.
 * - Extracts representative concrete PR cases (successful low-value file skipping, Clean PR zero-FP,
 *   and boundary failure / missed-golden cases) for the W11 C1 group meeting report.
 *
 * Usage:
 *   node scripts/summarize-w11-c1.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNS_DIR = path.join(ROOT, 'datasets', 'martian-offline', 'runs');

function metricsFromCounts(tp, fp, fn) {
  const p = tp + fp > 0 ? tp / (tp + fp) : 0;
  const r = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = p + r > 0 ? (2 * p * r) / (p + r) : 0;
  const f05 = p + r > 0 ? (1.25 * p * r) / (0.25 * p + r) : 0;
  return { tp, fp, fn, p, r, f1, f05 };
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

function pairedBootstrapDeltaMetric(basePrs, candPrs, profile = 'core', metric = 'f1', iterations = 2000, seed = 42) {
  const baseMap = new Map(basePrs.filter((p) => !p.isClean).map((p) => [p.prId, p]));
  const pairs = candPrs.filter((p) => !p.isClean && baseMap.has(p.prId)).map((c) => [baseMap.get(c.prId), c]);
  let s = seed >>> 0;
  const rand = () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const deltas = [];
  const n = pairs.length;
  for (let b = 0; b < iterations; b++) {
    let bTp = 0, bFp = 0, bFn = 0;
    let cTp = 0, cFp = 0, cFn = 0;
    for (let i = 0; i < n; i++) {
      const [bp, cp] = pairs[Math.floor(rand() * n)];
      const bs = bp.profileScores[profile];
      const cs = cp.profileScores[profile];
      bTp += bs.tp; bFp += bs.fp; bFn += bs.fn;
      cTp += cs.tp; cFp += cs.fp; cFn += cs.fn;
    }
    deltas.push(metricsFromCounts(cTp, cFp, cFn)[metric] - metricsFromCounts(bTp, bFp, bFn)[metric]);
  }
  deltas.sort((a, b) => a - b);
  return {
    lo: deltas[Math.floor(0.025 * iterations)],
    hi: deltas[Math.floor(0.975 * iterations)],
  };
}

function pairedBootstrapPctChange(basePrs, candPrs, field, iterations = 2000, seed = 1337) {
  const baseMap = new Map(basePrs.map((p) => [p.prId, p]));
  const pairs = candPrs.filter((p) => baseMap.has(p.prId)).map((c) => [baseMap.get(c.prId), c]);
  let s = seed >>> 0;
  const rand = () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const pcts = [];
  const n = pairs.length;
  for (let b = 0; b < iterations; b++) {
    let bSum = 0, cSum = 0;
    for (let i = 0; i < n; i++) {
      const [bp, cp] = pairs[Math.floor(rand() * n)];
      bSum += bp[field] ?? 0;
      cSum += cp[field] ?? 0;
    }
    pcts.push(bSum > 0 ? ((cSum - bSum) / bSum) * 100 : 0);
  }
  pcts.sort((a, b) => a - b);
  return {
    lo: pcts[Math.floor(0.025 * iterations)],
    hi: pcts[Math.floor(0.975 * iterations)],
  };
}

function summarizeReport(rep) {
  const prs = rep.prResults;
  const defectPrs = prs.filter((p) => !p.isClean);
  const cleanPrs = prs.filter((p) => p.isClean);
  const sumProfile = (prof) => {
    let tp = 0, fp = 0, fn = 0;
    for (const p of defectPrs) {
      tp += p.profileScores[prof].tp;
      fp += p.profileScores[prof].fp;
      fn += p.profileScores[prof].fn;
    }
    return metricsFromCounts(tp, fp, fn);
  };
  const totalFiles = prs.reduce((s, p) => s + (p.totalFiles ?? 0), 0);
  const skippedFiles = prs.reduce((s, p) => s + (p.triageSkippedFiles ?? 0), 0);
  const avgTokens = prs.reduce((s, p) => s + (p.brainTokens ?? 0), 0) / prs.length;
  const avgCalls = prs.reduce((s, p) => s + (p.brainCalls ?? 0), 0) / prs.length;
  const avgNetS = prs.reduce((s, p) => s + (p.durationMs ?? 0), 0) / prs.length / 1000;
  const p50NetS = median(prs.map((p) => (p.durationMs ?? 0) / 1000));
  const avgLocalMs = prs.reduce((s, p) => s + (p.localComputeMs ?? 0), 0) / prs.length;
  const cleanZero = cleanPrs.filter((p) => p.cleanPassed).length;
  const cleanFps = cleanPrs.reduce((s, p) => s + (p.dedupGroupCount ?? 0), 0);
  return {
    prCount: prs.length,
    strict: sumProfile('strict'),
    core: sumProfile('core'),
    all: sumProfile('all'),
    totalFiles,
    skippedFiles,
    skipRate: totalFiles > 0 ? skippedFiles / totalFiles : 0,
    avgTokens,
    avgCalls,
    avgNetS,
    p50NetS,
    avgLocalMs,
    cleanZero,
    cleanTotal: cleanPrs.length,
    cleanFps,
  };
}

function main() {
  const e0Path = path.join(RUNS_DIR, 'test-v3-c1-e0.json');
  const kpPath = path.join(RUNS_DIR, 'test-v3-c1-karpo.json');
  const e0 = JSON.parse(fs.readFileSync(e0Path, 'utf8'));
  const kp = JSON.parse(fs.readFileSync(kpPath, 'utf8'));

  const sE0 = summarizeReport(e0);
  const sKp = summarizeReport(kp);

  const ciCoreF1 = pairedBootstrapDeltaMetric(e0.prResults, kp.prResults, 'core', 'f1');
  const ciCoreR = pairedBootstrapDeltaMetric(e0.prResults, kp.prResults, 'core', 'r');
  const ciCoreP = pairedBootstrapDeltaMetric(e0.prResults, kp.prResults, 'core', 'p');
  const ciStrictF1 = pairedBootstrapDeltaMetric(e0.prResults, kp.prResults, 'strict', 'f1');
  const ciTok = pairedBootstrapPctChange(e0.prResults, kp.prResults, 'brainTokens');
  const ciNet = pairedBootstrapPctChange(e0.prResults, kp.prResults, 'durationMs');

  console.log('=== SUMMARY ===');
  console.log('C1-E0   :', JSON.stringify(sE0, null, 2));
  console.log('C1-KARPO:', JSON.stringify(sKp, null, 2));
  console.log('=== PAIRED BOOTSTRAP (2000x) ===');
  console.log({
    dCoreF1_pp: [+(ciCoreF1.lo * 100).toFixed(1), +(ciCoreF1.hi * 100).toFixed(1)],
    dCoreR_pp: [+(ciCoreR.lo * 100).toFixed(1), +(ciCoreR.hi * 100).toFixed(1)],
    dCoreP_pp: [+(ciCoreP.lo * 100).toFixed(1), +(ciCoreP.hi * 100).toFixed(1)],
    dStrictF1_pp: [+(ciStrictF1.lo * 100).toFixed(1), +(ciStrictF1.hi * 100).toFixed(1)],
    dTokens_pct: [+ciTok.lo.toFixed(1), +ciTok.hi.toFixed(1)],
    dNetTime_pct: [+ciNet.lo.toFixed(1), +ciNet.hi.toFixed(1)],
  });

  // Extract concrete PR cases
  const e0Map = new Map(e0.prResults.map((p) => [p.prId, p]));
  console.log('\n=== TOP TOKEN-SAVING / FP-REDUCING PR CASES ===');
  const diffs = kp.prResults.map((p) => {
    const b = e0Map.get(p.prId);
    return {
      prId: p.prId,
      isClean: p.isClean,
      totalFiles: p.totalFiles,
      e0Skip: b.triageSkippedFiles,
      kpSkip: p.triageSkippedFiles,
      e0Tok: b.brainTokens,
      kpTok: p.brainTokens,
      tokSavedPct: b.brainTokens > 0 ? +(((b.brainTokens - p.brainTokens) / b.brainTokens) * 100).toFixed(1) : 0,
      e0Core: b.profileScores.core,
      kpCore: p.profileScores.core,
      skippedFiles: (p.triageDecisions ?? []).filter((d) => d.skipped).map((d) => `${d.filePath}(pSkip=${(1 - d.reviewProbability).toFixed(2)})`),
      missedGoldens: p.missedGoldenComments ?? [],
    };
  });
  diffs.sort((a, b) => b.tokSavedPct - a.tokSavedPct);
  for (const row of diffs.slice(0, 8)) {
    console.log(JSON.stringify(row));
  }

  console.log('\n=== ANY PR WHERE KARPO LOST A TP VS E0 ===');
  for (const row of diffs.filter((x) => !x.isClean && x.kpCore.tp < x.e0Core.tp)) {
    console.log(JSON.stringify(row));
  }

  console.log('\n=== ANY PR WHERE KARPO GAINED A TP OR REDUCED FP VS E0 ===');
  for (const row of diffs.filter((x) => x.kpCore.tp > x.e0Core.tp || x.kpCore.fp < x.e0Core.fp)) {
    console.log(JSON.stringify(row));
  }
}

main();
