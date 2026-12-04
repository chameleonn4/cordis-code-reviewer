/**
 * Build Dev-Only Counterfactual Incremental Utility Triage Dataset (Stage 2).
 *
 * Strictly enforces ZERO TEST LEAKAGE (`split === 'dev'` only).
 * Fixes all 3 legacy heuristic label bugs:
 *   1. Never mislabels missed Golden (FN) files as low-risk: any file referenced by a
 *      missed Golden comment (or hit by a TP) is tagged high incremental value (1.0).
 *   2. Never blindly labels Clean PR core code as skip (0.0): Clean PR non-trivial code
 *      with 0 FPs gets 0.35 (moderate/low), while pure-noise FP-only or trivial files get 0.0.
 *   3. Models counterfactual incremental value U(f, full-repo) vs diff-only (E2):
 *      - 1.0: V4-BASE found TP missed by E2, or file contains a missed Golden (FN), or TP >= FP.
 *      - 0.4: Diff-only (E2) already caught all TPs on this file, or clean non-trivial code file (TP=0, FP=0).
 *      - 0.0: Pure-noise file (TP=0, FP>=1) or trivial/non-code/test/config file with 0 TP.
 */

import fs from 'node:fs';
import path from 'node:path';

const SPLIT_PATH = 'datasets/martian-offline/split.json';
const V4_BASE_PATH = 'datasets/martian-offline/runs/dev-v4-dev33-hybrid-v4-base.json';
const BARE_REPO_PATH = 'datasets/martian-offline/runs/dev-v4-dev33-hybrid-bare-repo.json';
const E2_PATH = 'datasets/martian-offline/runs/dev-e2-full-cal.json';
const OUT_TRAIN = 'datasets/martian-offline/runs/dev-v4-counterfactual-triage-train.jsonl';
const OUT_VAL = 'datasets/martian-offline/runs/dev-v4-counterfactual-triage-val.jsonl';

const TRIVIAL_SKIP_RE =
  /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|go\.sum|poetry\.lock|Gemfile\.lock|Cargo\.lock|CHANGELOG\.md|README\.md)$|\.(?:md|mdx|txt|rst|json|ya?ml|toml|svg|png|jpg|lock|po|pot|locales?)$/i;
const TEST_FILE_RE = /(?:_test\.|\.test\.|\.spec\.|(?:^|\/)tests?\/|(?:^|\/)specs?\/)/i;

const OPTIONS = [
  {
    label: 'worth_review',
    description:
      'High incremental review value: likely contains a real functional, security, concurrency, data, or API defect worth deep full-repo inspection',
  },
  {
    label: 'low_value',
    description:
      'Low incremental review value: clean, routine, cosmetic, or unlikely to yield a real defect worth deep inspection',
  },
];

function inferLangFromPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.py') return 'py';
  if (ext === '.java') return 'java';
  if (ext === '.go') return 'go';
  if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.jsx') return 'js';
  if (ext === '.rb' || ext === '.erb') return 'rb';
  if (ext === '.css' || ext === '.scss') return 'css';
  return 'other';
}

function parseDiffFiles(diffText) {
  const files = [];
  const chunks = diffText.split(/^diff --git /m).slice(1);
  for (const chunk of chunks) {
    const lines = chunk.split('\n');
    const header = lines[0] || '';
    const m = /^a\/(.+?)\s+b\/(.+)$/.exec(header.trim());
    if (!m) continue;
    const filePath = m[2];
    let additions = 0;
    let deletions = 0;
    const bodyLines = [];
    for (let i = 1; i < lines.length; i++) {
      const ln = lines[i];
      if (ln.startsWith('+') && !ln.startsWith('+++')) additions++;
      else if (ln.startsWith('-') && !ln.startsWith('---')) deletions++;
      if (!ln.startsWith('index ') && !ln.startsWith('--- ') && !ln.startsWith('+++ ')) {
        bodyLines.push(ln);
      }
    }
    files.push({
      path: filePath,
      additions,
      deletions,
      diff: bodyLines.join('\n'),
    });
  }
  return files;
}

function assertDevReport(report, name) {
  if (!report || report.split !== 'dev') {
    throw new Error(`ZERO-LEAKAGE VIOLATION: ${name} has split=${report?.split}, expected 'dev'`);
  }
}

function main() {
  const splitData = JSON.parse(fs.readFileSync(SPLIT_PATH, 'utf8'));
  const devEntries = splitData.entries.filter((e) => e.split === 'dev');
  const devIdSet = new Set(devEntries.map((e) => e.id));

  const v4Base = JSON.parse(fs.readFileSync(V4_BASE_PATH, 'utf8'));
  const bareRepo = JSON.parse(fs.readFileSync(BARE_REPO_PATH, 'utf8'));
  const e2 = JSON.parse(fs.readFileSync(E2_PATH, 'utf8'));
  assertDevReport(v4Base, V4_BASE_PATH);
  assertDevReport(bareRepo, BARE_REPO_PATH);
  assertDevReport(e2, E2_PATH);

  const v4ById = new Map(v4Base.prResults.map((p) => [p.prId, p]));
  const bareById = new Map(bareRepo.prResults.map((p) => [p.prId, p]));
  const e2ById = new Map(e2.prResults.map((p) => [p.prId, p]));

  // Deterministic PR-level 80/20 split (seed=42)
  const sortedPrIds = devEntries.map((e) => e.id).sort();
  let rngState = 42;
  const nextRand = () => {
    rngState = (rngState * 1664525 + 1013904223) >>> 0;
    return rngState / 0xffffffff;
  };
  const shuffledIds = [...sortedPrIds].sort(() => nextRand() - 0.5);
  const valCount = Math.max(4, Math.round(shuffledIds.length * 0.2));
  const valPrSet = new Set(shuffledIds.slice(0, valCount));

  const trainRecords = [];
  const valRecords = [];
  const stats = { total: 0, t10: 0, t04: 0, t035: 0, t00: 0, fnRescued: 0 };

  for (const entry of devEntries) {
    if (!devIdSet.has(entry.id) || entry.split !== 'dev') {
      throw new Error(`ZERO-LEAKAGE VIOLATION on entry ${entry.id}`);
    }
    const diffPath = path.isAbsolute(entry.diffFile)
      ? entry.diffFile
      : path.resolve(entry.diffFile);
    if (!fs.existsSync(diffPath)) continue;
    const diffText = fs.readFileSync(diffPath, 'utf8');
    const files = parseDiffFiles(diffText);
    const prV4 = v4ById.get(entry.id);
    const prBare = bareById.get(entry.id);
    const prE2 = e2ById.get(entry.id);

    // Per-file TP/FP accounting
    const v4TpByFile = new Map();
    const v4FpByFile = new Map();
    const e2TpByFile = new Map();
    const bareTpByFile = new Map();

    for (const c of prV4?.candidates ?? []) {
      const f = c.finding.file;
      if (c.isTruePositive) v4TpByFile.set(f, (v4TpByFile.get(f) ?? 0) + 1);
      else if (!c.isMatchedExcluded && c.isGroupRepresentative) v4FpByFile.set(f, (v4FpByFile.get(f) ?? 0) + 1);
    }
    for (const c of prBare?.candidates ?? []) {
      const f = c.finding.file;
      if (c.isTruePositive) bareTpByFile.set(f, (bareTpByFile.get(f) ?? 0) + 1);
    }
    for (const c of prE2?.candidates ?? []) {
      const f = c.finding.file;
      if (c.isTruePositive) e2TpByFile.set(f, (e2TpByFile.get(f) ?? 0) + 1);
    }

    // Identify files referenced by missed Goldens (FN) so we NEVER mislabel FN files as low-risk
    const fnMatchedFiles = new Set();
    for (const mg of prV4?.missedGoldenComments ?? []) {
      const txt = (mg.comment ?? '').toLowerCase();
      for (const f of files) {
        const base = path.basename(f.path).toLowerCase();
        if (txt.includes(f.path.toLowerCase()) || (base.length >= 6 && txt.includes(base))) {
          fnMatchedFiles.add(f.path);
        }
      }
    }

    const prPrefix = `PR: ${entry.prTitle || entry.id}\nChanged files (${files.length}): ${files
      .slice(0, 12)
      .map((f) => f.path)
      .join(', ')}`;

    for (const f of files.slice(0, 24)) {
      const lang = inferLangFromPath(f.path);
      const v4Tp = v4TpByFile.get(f.path) ?? 0;
      const bareTp = bareTpByFile.get(f.path) ?? 0;
      const e2Tp = e2TpByFile.get(f.path) ?? 0;
      const v4Fp = v4FpByFile.get(f.path) ?? 0;
      const hasFn = fnMatchedFiles.has(f.path);
      const isTrivial = TRIVIAL_SKIP_RE.test(f.path);
      const isTest = TEST_FILE_RE.test(f.path);

      let softTarget;
      if (hasFn || v4Tp > e2Tp || v4Tp > bareTp || (v4Tp > 0 && v4Tp >= v4Fp)) {
        softTarget = 1.0;
        stats.t10++;
        if (hasFn && v4Tp === 0) stats.fnRescued++;
      } else if (v4Tp > 0 || e2Tp > 0) {
        softTarget = 0.4;
        stats.t04++;
      } else if (isTrivial || isTest || v4Fp > 0) {
        softTarget = 0.0;
        stats.t00++;
      } else {
        // Non-trivial code file with 0 TP and 0 FP: moderate prior, NEVER blindly labeled skip
        softTarget = 0.35;
        stats.t035++;
      }
      stats.total++;

      const preview = f.diff.slice(0, 1000);
      const rec = {
        pr_id: entry.id,
        task_type: 'triage_value',
        lang,
        prefix: prPrefix,
        prompt:
          `Assess the incremental code review value of inspecting this ${lang} file \`${f.path}\` (+${f.additions}/-${f.deletions}).\n` +
          `Diff:\n${preview}\n` +
          `Does this change likely contain a real defect or risky logic worth deep full-repo inspection?`,
        options: OPTIONS,
        soft_target: softTarget,
        label_index: softTarget >= 0.5 ? 0 : 1,
      };
      if (valPrSet.has(entry.id)) valRecords.push(rec);
      else trainRecords.push(rec);
    }
  }

  fs.writeFileSync(OUT_TRAIN, trainRecords.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  fs.writeFileSync(OUT_VAL, valRecords.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  console.log('Counterfactual Stage-2 Dev dataset built:', stats);
  console.log(`Train PRs=${sortedPrIds.length - valPrSet.size} (${trainRecords.length} samples) -> ${OUT_TRAIN}`);
  console.log(`Val   PRs=${valPrSet.size} (${valRecords.length} samples) -> ${OUT_VAL}`);
}

main();
