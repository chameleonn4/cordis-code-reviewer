/**
 * Summarize V2 (M0..M4-LLM) or V1 (E0..E5) ablation reports on the frozen Test split,
 * highlighting Net Latency Reduction % & Brain Token Savings % vs. full-repo baseline (M1),
 * alongside Precision / Recall / F1 / F0.5 / Clean Specificity / Un-truncated Calibration
 * (ECE, Brier, AUROC) and 2,000-resample PR-level paired Bootstrap 95% CIs.
 *
 * Usage:
 *   node scripts/summarize-ablation.mjs --prefix test-v2 --mode v2 --out reports/martian-v2-ablation-report.md
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNS_DIR = path.join(ROOT, 'datasets', 'martian-offline', 'runs');

function parseArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

function pct(v) {
  return `${(v * 100).toFixed(1)}%`;
}

function signedPctChange(cur, ref) {
  if (!ref || ref <= 0) return '—';
  const delta = ((cur - ref) / ref) * 100;
  return `${delta >= 0 ? '+' : ''}${delta.toFixed(1)}%`;
}

function f1FromCounts(tp, fp, fn) {
  const p = tp + fp > 0 ? tp / (tp + fp) : 0;
  const r = tp + fn > 0 ? tp / (tp + fn) : 0;
  return p + r > 0 ? (2 * p * r) / (p + r) : 0;
}

function pairedBootstrapDeltaF1(basePrs, candPrs, profile = 'core', iterations = 2000, seed = 42) {
  const baseMap = new Map(basePrs.filter((p) => !p.isClean).map((p) => [p.prId, p]));
  const pairs = candPrs
    .filter((p) => !p.isClean && baseMap.has(p.prId))
    .map((c) => [baseMap.get(c.prId), c]);
  if (pairs.length < 2) return null;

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
    deltas.push(f1FromCounts(cTp, cFp, cFn) - f1FromCounts(bTp, bFp, bFn));
  }
  deltas.sort((a, b) => a - b);
  const lo = deltas[Math.floor(0.025 * iterations)];
  const hi = deltas[Math.floor(0.975 * iterations)];
  const mean = deltas.reduce((acc, v) => acc + v, 0) / iterations;
  return { mean, lo, hi, n };
}

function pairedBootstrapEfficiencyRatio(basePrs, candPrs, field, iterations = 2000, seed = 1337) {
  const baseMap = new Map(basePrs.map((p) => [p.prId, p]));
  const pairs = candPrs.filter((p) => baseMap.has(p.prId)).map((c) => [baseMap.get(c.prId), c]);
  if (pairs.length < 2) return null;

  let s = seed >>> 0;
  const rand = () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 4294967296;
  };

  const ratios = [];
  const n = pairs.length;
  for (let b = 0; b < iterations; b++) {
    let bSum = 0;
    let cSum = 0;
    for (let i = 0; i < n; i++) {
      const [bp, cp] = pairs[Math.floor(rand() * n)];
      bSum += bp[field] ?? 0;
      cSum += cp[field] ?? 0;
    }
    if (bSum > 0) ratios.push((cSum - bSum) / bSum);
  }
  ratios.sort((a, b) => a - b);
  return {
    mean: ratios.reduce((acc, v) => acc + v, 0) / ratios.length,
    lo: ratios[Math.floor(0.025 * ratios.length)],
    hi: ratios[Math.floor(0.975 * ratios.length)],
  };
}

function main() {
  const prefix = parseArg('--prefix', 'test-v2');
  const mode = parseArg('--mode', 'v2');
  const outRel = parseArg('--out', 'reports/martian-v2-ablation-report.md');
  const arms =
    mode === 'v2'
      ? ['m0', 'm1', 'm2', 'm3', 'm4', 'm4-llm']
      : ['e0', 'e1', 'e2', 'e3', 'e4', 'e5'];

  const reports = [];
  for (const arm of arms) {
    const file = path.join(RUNS_DIR, `${prefix}-${arm}.json`);
    if (fs.existsSync(file)) {
      reports.push(JSON.parse(fs.readFileSync(file, 'utf8')));
    }
  }
  if (reports.length === 0) {
    console.error(`No run files found matching ${RUNS_DIR}/${prefix}-*.json`);
    process.exit(1);
  }

  const effBase = reports.find((r) => r.armId === 'M1') ?? reports[0];
  const f1Base = reports.find((r) => r.armId === 'M0' || r.armId === 'E0') ?? reports[0];

  const lines = [
    '# Cordis × Agnes V2 双系统自演化代码审查 — Frozen Test 消融实验报告',
    '',
    `> 生成时间：${new Date().toISOString()}`,
    `> 评测基准：Martian Offline Frozen Test (${effBase.martianPrCount} PRs, 5 语言, 0% 泄露) + Clean PR 客观负样本 (${effBase.cleanPrCount} PRs)`,
    '> 审查大脑 (System 2)：`bcilite` (MiniMax 3.1 Flash, 并发 10) | 异构独立裁判：`bcilab-pro` (DeepSeek 4.1 Flash, TCP AIMD 并发 4)',
    '> 本地小脑 (System 1)：原生双向判别式决策模型 `MachinePulseAI/karpo-decision-4B` (BF16 on RTX 5070 Ti) vs. `Qwen3-4B` Decision-LoRA 对照',
    '',
    `## 1. 核心效率收益对比（以全仓库纯大脑 **${effBase.armId}** 为基线，净耗时已扣除 429 与网络退避等待）`,
    '',
    `| 实验组 | 配置说明 | 单 PR 平均净耗时 | **净耗时降幅 vs ${effBase.armId} (95% CI)** | 单 PR 平均 Brain Tokens | **Token 节省率 vs ${effBase.armId} (95% CI)** | Triage 跳过率 | TTT 平均耗时 / 回退 |`,
    '| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |',
  ];

  for (const r of reports) {
    const eff = r.efficiency;
    const netMs = eff.avgNetDurationMsPerPr ?? eff.avgDurationMsPerPr;
    const netS = `${(netMs / 1000).toFixed(1)}s`;
    const baseNetMs = effBase.efficiency.avgNetDurationMsPerPr ?? effBase.efficiency.avgDurationMsPerPr;
    let latDeltaStr = r.armId === effBase.armId ? '基线 (0.0%)' : signedPctChange(netMs, baseNetMs);
    if (r.armId !== effBase.armId) {
      const ci = pairedBootstrapEfficiencyRatio(effBase.prResults, r.prResults, 'durationMs', 2000);
      if (ci) {
        const fmt = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
        latDeltaStr = `**${signedPctChange(netMs, baseNetMs)}** [${fmt(ci.lo)}, ${fmt(ci.hi)}]`;
      }
    }

    let tokDeltaStr =
      r.armId === effBase.armId
        ? '基线 (0.0%)'
        : signedPctChange(eff.avgBrainTokensPerPr, effBase.efficiency.avgBrainTokensPerPr);
    if (r.armId !== effBase.armId) {
      const ci = pairedBootstrapEfficiencyRatio(effBase.prResults, r.prResults, 'brainTokens', 2000);
      if (ci) {
        const fmt = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
        tokDeltaStr = `**${signedPctChange(eff.avgBrainTokensPerPr, effBase.efficiency.avgBrainTokensPerPr)}** [${fmt(ci.lo)}, ${fmt(ci.hi)}]`;
      }
    }

    const tttStr =
      eff.tttRunCount > 0
        ? `${(eff.avgTttDurationMs / 1000).toFixed(2)}s (${eff.tttFallbackCount}/${eff.tttRunCount})`
        : '—';

    lines.push(
      `| **${r.armId}** | ${r.armLabel} | ${netS} | ${latDeltaStr} | ${Math.round(eff.avgBrainTokensPerPr).toLocaleString()} | ${tokDeltaStr} | ${pct(eff.triageSkipRate)} | ${tttStr} |`,
    );
  }

  lines.push(
    '',
    `## 2. 缺陷检出质量与无截断校准对比（含 2,000 次 PR 级配对 Bootstrap 95% CI vs ${f1Base.armId}）`,
    '',
    `| 实验组 | Core P | Core R | **Core F1** | Core F0.5 | ΔCore F1 vs ${f1Base.armId} (95% CI) | Strict F1 | Clean 零误报率 | 校准样本 N (全量 L1) | ECE ↓ | Brier ↓ | AUROC ↑ |`,
    '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
  );

  for (const r of reports) {
    const c = r.profiles.core;
    const s = r.profiles.strict;
    const cal = r.calibration;
    let deltaStr = '基线';
    if (r.armId !== f1Base.armId) {
      const ci = pairedBootstrapDeltaF1(f1Base.prResults, r.prResults, 'core', 2000);
      if (ci) {
        const sign = (x) => (x >= 0 ? '+' : '') + (x * 100).toFixed(1) + 'pp';
        deltaStr = `${sign(ci.mean)} [${sign(ci.lo)}, ${sign(ci.hi)}]`;
      }
    }
    lines.push(
      `| **${r.armId}** | ${pct(c.precision)} | ${pct(c.recall)} | **${pct(c.f1)}** | ${pct(c.f05)} | ${deltaStr} | ${pct(s.f1)} | ${pct(r.cleanMetrics.specificity)} (${r.cleanMetrics.zeroFpPrCount}/${r.cleanMetrics.cleanPrCount}) | ${cal.sampleCount} | ${cal.sampleCount ? cal.ece.toFixed(4) : '—'} | ${cal.sampleCount ? cal.brierScore.toFixed(4) : '—'} | ${cal.auroc != null ? cal.auroc.toFixed(4) : '—'} |`,
    );
  }

  const outPath = path.join(ROOT, outRel);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, lines.join('\n') + '\n', 'utf8');
  console.log(`Wrote ablation report -> ${outPath}`);
}

main();
