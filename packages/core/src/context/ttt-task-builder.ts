/**
 * Zero-leakage deterministic Per-PR auxiliary multiple-choice task builder for
 * Agnes-style RMSNorm Test-Time Training (TTT).
 *
 * All ground-truth answers are derived strictly from the current PR's unified diff
 * and local syntax patterns (never from golden comments or evaluation labels).
 * Language-agnostic across Python, Go, TypeScript, Ruby, and Java.
 */

import type { GitDiffInfo, GitFileChange } from '../plugins/services/git.js';
import type { TTTAuxTask } from '../types/dual-system.js';

interface DiffLineSample {
  file: string;
  polarity: 'added' | 'removed' | 'context';
  text: string;
}

const GUARD_PATTERN = /\b(if\s*\(|if\s+.+:|is\s+None|!=\s*nil|==\s*nil|!=\s*null|==\s*null|\?\.|rescue\b|catch\s*\(|except\b|return\s+nil|return\s+null|return\s+None)\b/;

function cleanCodeLine(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').slice(0, 120);
}

function isInformativeCodeLine(text: string): boolean {
  if (text.length < 14) return false;
  if (/^(\/\/|#|\/\*|\*|\{|\}|\)|\]|import\b|from\b|package\b|require\b)/.test(text)) return false;
  return /[a-zA-Z_][a-zA-Z0-9_]*/.test(text);
}

function extractDiffLines(files: GitFileChange[]): DiffLineSample[] {
  const samples: DiffLineSample[] = [];
  for (const f of files) {
    if (!f.diff) continue;
    for (const line of f.diff.split('\n')) {
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@') || line.startsWith('diff --git')) {
        continue;
      }
      if (line.startsWith('+')) {
        const text = cleanCodeLine(line.slice(1));
        if (isInformativeCodeLine(text)) samples.push({ file: f.path, polarity: 'added', text });
      } else if (line.startsWith('-')) {
        const text = cleanCodeLine(line.slice(1));
        if (isInformativeCodeLine(text)) samples.push({ file: f.path, polarity: 'removed', text });
      } else if (line.startsWith(' ')) {
        const text = cleanCodeLine(line.slice(1));
        if (isInformativeCodeLine(text)) samples.push({ file: f.path, polarity: 'context', text });
      }
    }
  }
  return samples;
}

function deterministicPick<T>(arr: T[], count: number, strideSeed: number): T[] {
  if (arr.length <= count) return [...arr];
  const out: T[] = [];
  const step = Math.max(1, Math.floor(arr.length / count));
  for (let i = 0; i < count; i++) {
    out.push(arr[(i * step + strideSeed) % arr.length]);
  }
  return out;
}

/**
 * Build up to `maxTasks` (default 8) zero-leakage verifiable auxiliary tasks from a PR diff.
 */
export function buildPrTTTAuxTasks(diff: GitDiffInfo, maxTasks = 8): TTTAuxTask[] {
  const tasks: TTTAuxTask[] = [];
  const allSamples = extractDiffLines(diff.files);
  const added = allSamples.filter((s) => s.polarity === 'added');
  const removed = allSamples.filter((s) => s.polarity === 'removed');
  const context = allSamples.filter((s) => s.polarity === 'context');

  // 1. Polarity tasks: Added vs Removed vs Unchanged Context (works even for single-file PRs)
  const polarityPool = [
    ...deterministicPick(added, 2, 0),
    ...deterministicPick(removed, 2, 1),
    ...deterministicPick(context, 1, 2),
  ];
  for (const sample of polarityPool) {
    if (tasks.length >= maxTasks) break;
    const correctIndex = sample.polarity === 'added' ? 0 : sample.polarity === 'removed' ? 1 : 2;
    tasks.push({
      kind: 'polarity',
      prompt: `In file \`${sample.file}\`, what is the diff status of this exact line?\n\`${sample.text}\``,
      options: [
        { label: 'added', description: 'Added (+) in this PR' },
        { label: 'removed', description: 'Removed (-) in this PR' },
        { label: 'context', description: 'Unchanged surrounding context line' },
      ],
      correct_index: correctIndex,
    });
  }

  // 2. Changed-line identification tasks: pick the 1 real added line among 2-3 context/removed distractors
  if (added.length >= 1 && context.length >= 2 && tasks.length < maxTasks) {
    const pickedAdded = deterministicPick(added, 2, 3);
    for (let i = 0; i < pickedAdded.length && tasks.length < maxTasks; i++) {
      const target = pickedAdded[i];
      const distractors = context.filter((c) => c.text !== target.text).slice(i * 2, i * 2 + 2);
      if (distractors.length < 2) continue;
      const items = [
        { label: 'opt0', description: `\`${target.text}\``, isCorrect: true },
        { label: 'opt1', description: `\`${distractors[0].text}\``, isCorrect: false },
        { label: 'opt2', description: `\`${distractors[1].text}\``, isCorrect: false },
      ];
      // Deterministically rotate based on i so correct answer is not always index 0
      const rot = (i + 1) % items.length;
      const rotated = [...items.slice(rot), ...items.slice(0, rot)];
      const correctIdx = rotated.findIndex((x) => x.isCorrect);
      tasks.push({
        kind: 'changed_line',
        prompt: `Which line was newly ADDED (+) in \`${target.file}\` in this PR?`,
        options: rotated.map((x, idx) => ({ label: `line_${idx}`, description: x.description })),
        correct_index: correctIdx,
      });
    }
  }

  // 3. File attribution tasks (multi-file PRs)
  const filePaths = [...new Set(diff.files.map((f) => f.path))];
  if (filePaths.length >= 3 && added.length >= 2 && tasks.length < maxTasks) {
    const picked = deterministicPick(added, 2, 5);
    for (let i = 0; i < picked.length && tasks.length < maxTasks; i++) {
      const sample = picked[i];
      const otherFiles = filePaths.filter((p) => p !== sample.file).slice(0, 2);
      if (otherFiles.length < 2) continue;
      const candidates = [sample.file, ...otherFiles];
      const rot = (i + 2) % candidates.length;
      const rotated = [...candidates.slice(rot), ...candidates.slice(0, rot)];
      tasks.push({
        kind: 'file_attribution',
        prompt: `Which modified file in this PR contains the added code:\n\`${sample.text}\`?`,
        options: rotated.map((p, idx) => ({ label: `file_${idx}`, description: p })),
        correct_index: rotated.indexOf(sample.file),
      });
    }
  }

  // 4. Deterministic defensive-guard presence fact on modified hunks
  for (const f of diff.files.slice(0, 3)) {
    if (tasks.length >= maxTasks) break;
    const addedText = (f.diff ?? '')
      .split('\n')
      .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
      .map((l) => l.slice(1))
      .join('\n');
    if (addedText.trim().length < 20) continue;
    const hasGuard = GUARD_PATTERN.test(addedText);
    tasks.push({
      kind: 'guard_fact',
      prompt: `Do the added lines in \`${f.path}\` include any conditional/null/error guard statement (e.g., if/nil/null/None/catch/except/rescue)?`,
      options: [
        { label: 'yes', description: 'Yes, at least one explicit conditional or error guard is present in added lines' },
        { label: 'no', description: 'No conditional or error guard appears in the added lines' },
      ],
      correct_index: hasGuard ? 0 : 1,
    });
  }

  return tasks.slice(0, maxTasks);
}

/** Build a compact, bounded PR prefix string suitable for Sys1 (<= ~2000 tokens). */
export function buildPrSys1Prefix(prTitle: string, diff: GitDiffInfo, focusFile?: GitFileChange): string {
  const header = [
    `Pull Request: ${prTitle}`,
    `Modified files (${diff.files.length}): ${diff.files.slice(0, 12).map((f) => `${f.path} (+${f.additions}/-${f.deletions})`).join(', ')}`,
  ];
  if (focusFile) {
    header.push(`\n--- Focus File: ${focusFile.path} (${focusFile.type}, +${focusFile.additions}/-${focusFile.deletions}) ---`);
    header.push((focusFile.diff ?? '').slice(0, 5000));
  } else {
    let budget = 5500;
    for (const f of diff.files) {
      if (budget <= 0) break;
      const snippet = `\n--- File: ${f.path} (+${f.additions}/-${f.deletions}) ---\n${(f.diff ?? '').slice(0, Math.min(1200, budget))}`;
      header.push(snippet);
      budget -= snippet.length;
    }
  }
  return header.join('\n');
}
