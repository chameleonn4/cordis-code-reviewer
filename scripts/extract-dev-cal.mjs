/**
 * Zero-Leakage Dev-Only Calibration & Co-Evolution Hard-Example Extractor.
 *
 * Strictly enforces `assert all(pr_id in dev_pr_ids)` — refuses any Test split PR.
 * Generates V3 local-hunk Gate samples + balanced 3-way Triage samples directly from
 * a completed Dev AggregateMartianReport JSON (checkpoint-resume safe!).
 *
 * Usage:
 *   node scripts/extract-dev-cal.mjs --report datasets/martian-offline/runs/dev-v3-r0.json --out datasets/martian-offline/runs/dev-cal-v3-r0.jsonl
 *   node scripts/extract-dev-cal.mjs --report datasets/martian-offline/runs/dev-v3-rsi-r1.json --baseline datasets/martian-offline/runs/dev-v3-r0.json --hard-only --weight 2.0 --out datasets/martian-offline/runs/dev-cal-v3-hard-r1.jsonl
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SPLIT_PATH = path.join(ROOT, 'datasets', 'martian-offline', 'split.json');

const TRIVIAL_SKIP_RE = /\.(?:md|mdx|txt|rst|json|ya?ml|toml|css|scss|less|svg|po|pot|locales?|lock|html|xml)$/i;
const TEST_FILE_RE = /(?:_test\.|\.test\.|\.spec\.|\/tests?\/|\/specs?\/)/i;

function parseArg(flag, fallback = undefined) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

function hasFlag(flag) {
  return process.argv.includes(flag);
}

function parseUnifiedDiff(diffText) {
  const files = [];
  const rawChunks = diffText.split(/^diff --git /m).slice(1);
  for (const chunk of rawChunks) {
    const lines = chunk.split('\n');
    const header = lines[0] ?? '';
    const m = header.match(/^a\/(.+?) b\/(.+)$/);
    const filePath = (m ? m[2] : 'unknown').trim();
    const isDeleted = lines.some((l) => l.startsWith('+++ /dev/null'));
    const isAdded = lines.some((l) => l.startsWith('--- /dev/null'));
    const isBinary = lines.some((l) => l.startsWith('Binary files '));
    if (isBinary) continue;
    let additions = 0;
    let deletions = 0;
    for (const line of lines) {
      if (line.startsWith('+') && !line.startsWith('+++')) additions++;
      else if (line.startsWith('-') && !line.startsWith('---')) deletions++;
    }
    files.push({
      path: filePath,
      type: isDeleted ? 'deleted' : isAdded ? 'added' : 'modified',
      diff: `diff --git ${chunk}`,
      additions,
      deletions,
    });
  }
  return files;
}

function extractLocalDiffHunk(fileChange, targetLine, maxChars = 650) {
  const diff = fileChange?.diff;
  if (!diff) return '';
  const lines = diff.split('\n');
  const hunks = [];
  let current = null;
  let curNewLine = 0;
  for (const raw of lines) {
    const m = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (m) {
      if (current) hunks.push(current);
      curNewLine = Number.parseInt(fileChange.type === 'deleted' ? m[1] : m[2], 10);
      current = { header: raw, startLine: curNewLine, endLine: curNewLine, entries: [] };
      continue;
    }
    if (!current) continue;
    if (raw.startsWith('+++') || raw.startsWith('---') || raw.startsWith('diff --git')) continue;
    if (fileChange.type === 'deleted') {
      if (raw.startsWith('-') || raw.startsWith(' ')) {
        current.entries.push({ lineNo: curNewLine, text: raw });
        current.endLine = curNewLine;
        curNewLine++;
      }
    } else {
      if (raw.startsWith('+') || raw.startsWith(' ')) {
        current.entries.push({ lineNo: curNewLine, text: raw });
        current.endLine = curNewLine;
        curNewLine++;
      } else if (raw.startsWith('-')) {
        current.entries.push({ lineNo: curNewLine, text: raw });
      }
    }
  }
  if (current) hunks.push(current);
  if (hunks.length === 0) return diff.slice(0, maxChars);

  let best = hunks[0];
  let bestDist = Infinity;
  for (const h of hunks) {
    const dist =
      targetLine >= h.startLine && targetLine <= h.endLine
        ? 0
        : Math.min(Math.abs(targetLine - h.startLine), Math.abs(targetLine - h.endLine));
    if (dist < bestDist) {
      bestDist = dist;
      best = h;
    }
  }
  const windowed = best.entries.filter((e) => Math.abs(e.lineNo - targetLine) <= 12);
  const chosen = windowed.length > 0 ? windowed : best.entries.slice(0, 22);
  const body = [best.header, ...chosen.map((e) => e.text)].join('\n');
  return body.length <= maxChars ? body : body.slice(0, maxChars) + '\n...';
}

function buildPrTriagePrefix(prTitle, files) {
  const header = [
    `Pull Request: ${prTitle}`,
    `Modified files (${files.length}): ${files.slice(0, 12).map((f) => `${f.path} (+${f.additions}/-${f.deletions})`).join(', ')}`,
  ];
  let budget = 5500;
  for (const f of files) {
    if (budget <= 0) break;
    const snip = `\n--- File: ${f.path} (+${f.additions}/-${f.deletions}) ---\n${(f.diff ?? '').slice(0, Math.min(1200, budget))}`;
    header.push(snip);
    budget -= snip.length;
  }
  return header.join('\n');
}

function buildPrGatePrefix(prTitle, files, candidatePaths) {
  const uniquePaths = [...new Set(candidatePaths)].sort((a, b) => a.localeCompare(b));
  const candFiles = uniquePaths.map((p) => files.find((f) => f.path === p)).filter(Boolean);
  if (candFiles.length === 1) {
    const f = candFiles[0];
    return [
      `Pull Request: ${prTitle}`,
      `Modified files (${files.length}): ${files.slice(0, 12).map((x) => `${x.path} (+${x.additions}/-${x.deletions})`).join(', ')}`,
      `\n--- Focus File: ${f.path} (${f.type}, +${f.additions}/-${f.deletions}) ---`,
      (f.diff ?? '').slice(0, 5000),
    ].join('\n');
  }
  const header = [
    `Pull Request: ${prTitle}`,
    `Modified files (${files.length}): ${files.slice(0, 20).map((f) => `${f.path} (+${f.additions}/-${f.deletions})`).join(', ')}`,
    `Candidate files under evaluation (${candFiles.length}): ${candFiles.map((f) => f.path).join(', ')}`,
  ];
  const sharedBudget = 1600;
  const perFileCap = candFiles.length > 0 ? Math.max(220, Math.floor(sharedBudget / candFiles.length)) : 0;
  let remaining = sharedBudget;
  for (const f of candFiles) {
    if (remaining <= 0) break;
    const body = (f.diff ?? '').slice(0, Math.min(perFileCap, remaining));
    const block = `\n--- File Summary: ${f.path} (${f.type}, +${f.additions}/-${f.deletions}) ---\n${body}`;
    header.push(block);
    remaining -= block.length;
  }
  return header.join('\n');
}

function main() {
  const reportPath = parseArg('--report');
  const outPath = parseArg('--out');
  const baselinePath = parseArg('--baseline');
  const hardOnly = hasFlag('--hard-only');
  const weight = Number.parseFloat(parseArg('--weight', hardOnly ? '2.0' : '1.0'));

  if (!reportPath || !outPath) {
    console.error('Usage: node scripts/extract-dev-cal.mjs --report <dev-report.json> --out <out.jsonl> [--baseline <prev.json> --hard-only --weight 2.0]');
    process.exit(1);
  }

  const splitData = JSON.parse(fs.readFileSync(SPLIT_PATH, 'utf8'));
  const devEntriesById = new Map(
    splitData.entries.filter((e) => e.split === 'dev').map((e) => [e.id, e]),
  );

  const report = JSON.parse(fs.readFileSync(path.resolve(ROOT, reportPath), 'utf8'));
  if (report.split !== 'dev') {
    throw new Error(`ZERO-LEAKAGE VIOLATION: report.split=${report.split} is NOT 'dev'!`);
  }
  for (const pr of report.prResults) {
    if (pr.split !== 'dev' || !devEntriesById.has(pr.prId)) {
      throw new Error(`ZERO-LEAKAGE VIOLATION: non-dev PR ${pr.prId} (split=${pr.split}) detected!`);
    }
  }

  const baselineMatchedGoldensByPr = new Map();
  if (baselinePath && fs.existsSync(path.resolve(ROOT, baselinePath))) {
    const base = JSON.parse(fs.readFileSync(path.resolve(ROOT, baselinePath), 'utf8'));
    if (base.split !== 'dev') throw new Error('ZERO-LEAKAGE VIOLATION: baseline is not dev!');
    for (const pr of base.prResults) {
      baselineMatchedGoldensByPr.set(pr.prId, new Set(pr.matchedGoldenIds ?? []));
    }
  }

  const lines = [];
  const counts = { triage0: 0, triage1: 0, triage2: 0, gate0: 0, gate1: 0 };

  for (const pr of report.prResults) {
    const entry = devEntriesById.get(pr.prId);
    const diffAbs = path.join(ROOT, entry.diffFile);
    const diffText = fs.readFileSync(diffAbs, 'utf8');
    const files = parseUnifiedDiff(diffText);
    const fileByPath = new Map(files.map((f) => [f.path, f]));

    const tpFiles = new Set(
      (pr.candidates ?? []).filter((c) => c.isTruePositive).map((c) => c.finding.file),
    );
    const l1Files = new Set((pr.candidates ?? []).map((c) => c.finding.file));

    // 1. Balanced 3-way Triage samples (skip in --hard-only mode unless file changed risk tier)
    if (!hardOnly) {
      const prPrefix = buildPrTriagePrefix(entry.prTitle, files);
      for (const f of files.slice(0, 18)) {
        const isTrivial = TRIVIAL_SKIP_RE.test(f.path);
        const isTest = TEST_FILE_RE.test(f.path);
        const isSubstantiveCode = !isTrivial && !isTest && (f.additions + f.deletions >= 15);
        let labelIdx;
        if (tpFiles.has(f.path) || (!entry.isClean && isSubstantiveCode && l1Files.has(f.path))) {
          labelIdx = 0; // high -> full-repo
        } else if (isTrivial || (entry.isClean && (isTest || f.additions + f.deletions <= 15))) {
          labelIdx = 2; // skip
        } else {
          labelIdx = 1; // low -> diff-only
        }
        counts[`triage${labelIdx}`]++;
        const preview = (f.diff ?? '').slice(0, 600).replace(/\n+/g, '\n');
        lines.push(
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
            sample_weight: weight,
          }),
        );
      }
    }

    // 2. V3 Local-Hunk Gate samples (matches gatePrFindings prompt format 1:1)
    const gateCandidates = (pr.candidates ?? []).filter((c) => !c.isMatchedExcluded);
    if (gateCandidates.length === 0) continue;
    const gatePrefix = buildPrGatePrefix(
      entry.prTitle,
      files,
      gateCandidates.map((c) => c.finding.file),
    );
    const prevMatched = baselineMatchedGoldensByPr.get(pr.prId) ?? new Set();

    for (const cand of gateCandidates) {
      const f = cand.finding;
      const pBug = cand.sys1Probability ?? 0.5;
      const isTp = Boolean(cand.isTruePositive);
      if (hardOnly) {
        // Hard examples under evolved Spec:
        // (a) Newly caught TPs not matched in baseline, OR borderline TPs (p < 0.65)
        // (b) Stubborn FPs / Clean-PR FPs that bypassed gating (p >= 0.40)
        const isNewTp = isTp && (cand.matchedGoldenIds ?? []).some((gid) => !prevMatched.has(gid));
        const isBorderlineTp = isTp && pBug < 0.65;
        const isStubbornFp = !isTp && pBug >= 0.40;
        if (!isNewTp && !isBorderlineTp && !isStubbornFp) continue;
      }

      const targetLine = f.line ?? f.startLine ?? 1;
      const localHunk = extractLocalDiffHunk(fileByPath.get(f.file), targetLine, 650);
      const prompt =
        `Candidate review comment on \`${f.file}\` line ${targetLine} [${f.severity}/${f.type}]:\n` +
        `Summary: ${f.message}\n` +
        (f.description ? `Details: ${f.description.slice(0, 380)}\n` : '') +
        (f.code ? `Cited code: \`${f.code.slice(0, 200)}\`\n` : '') +
        (localHunk ? `Local diff around line ${targetLine}:\n${localHunk}\n` : '') +
        `Is this a genuine, concrete defect introduced or exposed by this PR (not a stylistic nitpick, speculative guess, or false positive)?`;

      const labelIdx = isTp ? 0 : 1;
      counts[`gate${labelIdx}`]++;
      lines.push(
        JSON.stringify({
          pr_id: entry.id,
          task_type: 'gate',
          prefix: gatePrefix,
          prompt,
          options: [
            { label: 'real_bug', description: 'Yes — genuine, concrete bug, security, concurrency, data integrity, or API defect' },
            { label: 'false_positive', description: 'No — false positive, speculative concern, stylistic nitpick, or already handled' },
          ],
          label_index: labelIdx,
          sample_weight: weight,
        }),
      );
    }
  }

  const absOut = path.resolve(ROOT, outPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, lines.join('\n') + (lines.length ? '\n' : ''), 'utf8');
  console.log(
    `[extract-dev-cal] Exported ${lines.length} Dev-only samples (non-dev: 0) -> ${absOut} | counts=${JSON.stringify(counts)}`,
  );
}

main();
