/**
 * Full-Repo Cross-File Symbol & Call-Chain Retriever (Cordis Service).
 *
 * Operates directly on bare partial-clone Git repositories (`--git-dir <bareDir>`)
 * without checkout locking, supporting concurrent PR reviews across:
 *   TypeScript / JavaScript, Python, Go, Ruby, Java.
 *
 * For a modified file at `prHeadRef`, retrieves within a strict token budget:
 *   1. Full modified file at PR head (or smart ±45-line windows + imports for huge files)
 *   2. Cross-file Callee / Imported Definitions (`kind: 'dependency'`)
 *   3. Bounded same-module Cross-File Callers (`kind: 'caller'`)
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { basename, dirname, extname, posix } from 'node:path';
import { Context, Service } from 'cordis';
import { snippet, sourceLines } from '../../context/document.js';
import type { ContextSnippet, SnippetKind } from '../../types/context.js';
import type { ReviewFinding } from '../../types/index.js';
import type { GitDiffInfo, GitFileChange } from './git.js';

const execFileAsync = promisify(execFile);

const STOPWORDS = new Set([
  'if', 'else', 'for', 'while', 'switch', 'case', 'break', 'continue', 'return', 'yield', 'await', 'async',
  'const', 'let', 'var', 'function', 'class', 'interface', 'type', 'enum', 'struct', 'trait', 'impl',
  'import', 'export', 'from', 'default', 'module', 'package', 'require', 'include', 'extend', 'using',
  'public', 'private', 'protected', 'static', 'final', 'abstract', 'override', 'readonly', 'virtual',
  'true', 'false', 'null', 'nil', 'none', 'undefined', 'void', 'bool', 'boolean', 'string', 'number',
  'int', 'int64', 'uint', 'float', 'float64', 'byte', 'rune', 'char', 'object', 'array', 'list', 'dict',
  'this', 'self', 'super', 'new', 'delete', 'typeof', 'instanceof', 'throw', 'try', 'catch', 'finally',
  'raise', 'except', 'with', 'pass', 'lambda', 'def', 'end', 'then', 'elsif', 'unless', 'begin', 'rescue',
  'func', 'defer', 'chan', 'select', 'range', 'make', 'append', 'len', 'cap', 'error', 'err', 'ctx',
  'fmt', 'log', 'logger', 'console', 'print', 'println', 'printf', 'sprintf', 'panic', 'assert', 'expect',
  'length', 'size', 'push', 'pop', 'shift', 'slice', 'splice', 'join', 'split', 'trim', 'replace', 'match',
  'filter', 'map', 'reduce', 'forEach', 'some', 'every', 'find', 'includes', 'indexOf', 'keys', 'values',
  'entries', 'toString', 'valueOf', 'equals', 'hashCode', 'get', 'set', 'has', 'add', 'remove', 'clear',
  'data', 'item', 'items', 'value', 'values', 'result', 'results', 'response', 'request', 'req', 'res',
  'options', 'opts', 'config', 'params', 'args', 'props', 'state', 'context', 'index', 'count', 'name',
  'test', 'describe', 'beforeEach', 'afterEach', 'mock', 'stub', 'spy', 'todo', 'fixme', 'note',
]);

const SKIP_SEARCH_FILE_RE = /(?:lock\.json|yarn\.lock|pnpm-lock|\.min\.|\.bundle\.|\.snap$|\.svg$|\.png$|\.jpg$|\.pdf$|\.map$|vendor\/|node_modules\/|dist\/|build\/)/i;

const EXT_FAMILIES: Record<string, string[]> = {
  '.ts': ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx'],
  '.tsx': ['.tsx', '.ts', '.jsx', '.js'],
  '.js': ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx'],
  '.jsx': ['.jsx', '.js', '.tsx', '.ts'],
  '.py': ['.py'],
  '.go': ['.go'],
  '.rb': ['.rb'],
  '.java': ['.java'],
};

export interface RepoContextRetrieveParams {
  repoBarePath: string;
  prHeadRef: string;
  fileChange: GitFileChange;
  maxHeadFileChars?: number;
  maxCrossFileSnippets?: number;
  maxCrossFileChars?: number;
}

export interface RepoContextRetrieveResult {
  snippets: ContextSnippet[];
  symbolsExtracted: string[];
  headFileIncluded: boolean;
  crossFileCount: number;
  retrievalMs: number;
  diagnostics: string[];
}

export interface CrossFileCandidate {
  id: string;
  path: string;
  kind: SnippetKind;
  symbol?: string;
  startLine: number;
  endLine: number;
  reasonCode: string;
  reasonDetail: string;
  /** Compact <=256-char summary for Stage-2 Sys1 `find_relevant` reranking. */
  summary: string;
  /** Full snippet content (ready to emit if selected by Stage-2). */
  content?: string;
  bm25Score: number;
}

export interface RepoCandidatePoolResult {
  headSnippets: ContextSnippet[];
  candidates: CrossFileCandidate[];
  symbolsExtracted: string[];
  headFileIncluded: boolean;
  rawCandidateCount: number;
  retrievalMs: number;
  diagnostics: string[];
}

export interface SymbolEvidenceItem {
  symbol: string;
  filePath: string;
  startLine: number;
  endLine: number;
  kind: 'same-pr' | 'dependency' | 'caller';
  excerpt: string;
}

/**
 * Split source code into lowercased identifier tokens, decomposing both
 * `camelCase` / `PascalCase` and `snake_case` while retaining full identifiers.
 */
export function splitCodeIdentifiers(text: string): string[] {
  const rawTokens = text.match(/[A-Za-z_][A-Za-z0-9_]{1,63}/g) ?? [];
  const out: string[] = [];
  for (const tok of rawTokens) {
    const lower = tok.toLowerCase();
    if (lower.length >= 2 && !STOPWORDS.has(lower)) {
      out.push(lower);
    }
    // Split camelCase and snake_case sub-tokens
    const subParts = tok
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
      .split('_');
    if (subParts.length > 1) {
      for (const p of subParts) {
        const pl = p.toLowerCase();
        if (pl.length >= 2 && pl !== lower && !STOPWORDS.has(pl)) {
          out.push(pl);
        }
      }
    }
  }
  return out;
}

/**
 * Zero-dependency in-memory Okapi BM25 coarse ranker (k1=1.2, b=0.75) for code snippets.
 * Compresses 40–100 candidate cross-file hits into Top-K in <2ms using rare-symbol IDF.
 */
export function rankCandidatesBM25<T>(
  queryText: string,
  candidates: ReadonlyArray<{ item: T; text: string }>,
  topK = 16,
  k1 = 1.2,
  b = 0.75,
): Array<{ item: T; score: number }> {
  const n = candidates.length;
  if (n === 0) return [];
  const queryTerms = [...new Set(splitCodeIdentifiers(queryText))];
  if (queryTerms.length === 0) {
    return candidates.slice(0, topK).map((c) => ({ item: c.item, score: 0 }));
  }

  const docTermFreqs: Array<Map<string, number>> = new Array(n);
  const docLens: number[] = new Array(n);
  const df = new Map<string, number>();
  let totalLen = 0;

  for (let i = 0; i < n; i++) {
    const tokens = splitCodeIdentifiers(candidates[i].text);
    const tf = new Map<string, number>();
    for (const tok of tokens) {
      tf.set(tok, (tf.get(tok) ?? 0) + 1);
    }
    docTermFreqs[i] = tf;
    docLens[i] = tokens.length;
    totalLen += tokens.length;
    for (const term of tf.keys()) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
  }

  const avgdl = Math.max(1, totalLen / n);
  const scored: Array<{ item: T; score: number; idx: number }> = [];

  for (let i = 0; i < n; i++) {
    const tf = docTermFreqs[i];
    const dl = docLens[i];
    let score = 0;
    for (const q of queryTerms) {
      const f = tf.get(q) ?? 0;
      if (f === 0) continue;
      const docFreq = df.get(q) ?? 0;
      const idf = Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (dl / avgdl))));
    }
    scored.push({ item: candidates[i].item, score, idx: i });
  }

  scored.sort((a, bItem) => bItem.score - a.score || a.idx - bItem.idx);
  return scored.slice(0, topK).map(({ item, score }) => ({ item, score }));
}

/**
 * Build a compact PR-wide Cross-File Change Map injected into every active file review
 * so single-file reviewers see sibling signature, type, and field modifications.
 */
export function buildPrChangeMap(
  diff: GitDiffInfo,
  targetFilePath?: string,
  maxChars = 2400,
): string {
  const nonTrivial = diff.files.filter(
    (f) => !SKIP_SEARCH_FILE_RE.test(f.path) && (f.additions > 0 || f.deletions > 0),
  );
  if (nonTrivial.length <= 1) return '';

  const sigRe = /^\+\s*(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|enum|def|func|const\s+[A-Za-z_][A-Za-z0-9_]*\s*=|public|private|protected)\b/;
  const lines: string[] = [
    `PR Cross-File Change Map (${nonTrivial.length} changed files — use to verify cross-file signatures/contracts):`,
  ];
  let used = lines[0].length;

  // Put sibling files first, keep target file annotated briefly
  const ordered = [
    ...nonTrivial.filter((f) => f.path !== targetFilePath),
    ...nonTrivial.filter((f) => f.path === targetFilePath),
  ];

  for (const f of ordered.slice(0, 24)) {
    const syms = extractDiffSymbols(f, 4);
    const sigLines = (f.diff ?? '')
      .split('\n')
      .filter((l) => sigRe.test(l) && !l.startsWith('+++'))
      .map((l) => l.slice(1).trim().replace(/\s+/g, ' ').slice(0, 90))
      .slice(0, 2);
    const marker = f.path === targetFilePath ? ' [TARGET]' : '';
    const symPart = syms.length ? ` symbols=[${syms.join(', ')}]` : '';
    const sigPart = sigLines.length ? ` | ${sigLines.join(' ; ')}` : '';
    const entry = `- ${f.path}${marker} (${f.type}, +${f.additions}/-${f.deletions})${symPart}${sigPart}`;
    if (used + entry.length + 1 > maxChars) break;
    lines.push(entry);
    used += entry.length + 1;
  }

  return lines.length > 1 ? lines.join('\n') : '';
}

/**
 * Extract up to `maxSymbols` high-signal external symbol names from a candidate finding
 * for deterministic 1-Hop gray-zone verification.
 */
export function extractFindingSymbols(
  finding: Pick<ReviewFinding, 'message' | 'description' | 'code'>,
  maxSymbols = 4,
): string[] {
  const candidates = new Map<string, number>();
  const addSym = (raw: string, weight: number) => {
    const sym = raw.trim();
    if (sym.length < 4 || sym.length > 60) return;
    if (STOPWORDS.has(sym) || STOPWORDS.has(sym.toLowerCase())) return;
    if (/^[0-9_]+$/.test(sym)) return;
    const bonus = (sym.includes('_') || /[a-z][A-Z]/.test(sym) ? 20 : 0) + Math.min(15, sym.length);
    const score = weight + bonus;
    if ((candidates.get(sym) ?? -1) < score) {
      candidates.set(sym, score);
    }
  };

  // Priority 1: backtick-quoted identifiers in message/description
  const prose = `${finding.message ?? ''}\n${finding.description ?? ''}`;
  for (const m of prose.matchAll(/`([A-Za-z_][A-Za-z0-9_.]{2,60})`/g)) {
    const parts = m[1].split('.');
    for (const p of parts) {
      if (/^[A-Za-z_][A-Za-z0-9_]{3,}$/.test(p)) addSym(p, 100);
    }
  }

  // Priority 2: function calls and CamelCase/snake_case symbols in cited code
  const code = finding.code ?? '';
  for (const m of code.matchAll(/(?:^|[^A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_]{3,})\s*\(/g)) {
    addSym(m[1], 80);
  }
  for (const m of code.matchAll(/\b([A-Z][a-z0-9]+[A-Z][A-Za-z0-9_]{2,}|[a-z]+_[a-z0-9_]{2,})\b/g)) {
    addSym(m[1], 65);
  }
  // Priority 3: CamelCase / snake_case identifiers mentioned in prose
  for (const m of prose.matchAll(/\b([A-Z][a-z0-9]+[A-Z][A-Za-z0-9_]{2,}|[a-z]+_[a-z0-9_]{2,})\b/g)) {
    addSym(m[1], 50);
  }

  return [...candidates.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxSymbols)
    .map(([s]) => s);
}

/**
 * Extract high-signal defined & called symbols from a file's unified diff (multi-language).
 */
export function extractDiffSymbols(fileChange: GitFileChange, maxSymbols = 8): string[] {
  const diff = fileChange.diff ?? '';
  const defined = new Set<string>();
  const called = new Set<string>();

  const defPatterns = [
    /(?:^|\s)(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]{3,})/,
    /(?:^|\s)(?:export\s+)?(?:abstract\s+)?(?:class|interface|type|enum)\s+([A-Za-z_][A-Za-z0-9_]{3,})/,
    /(?:^|\s)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]{3,})\s*\(/,
    /(?:^|\s)func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]{3,})\s*\(/,
    /(?:^|\s)(?:public|private|protected|static|final|\s)+[A-Za-z0-9_<>,\[\]]+\s+([A-Za-z_][A-Za-z0-9_]{3,})\s*\(/,
    /(?:^|\s)(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]{3,})\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_][A-Za-z0-9_]*)\s*=>/,
  ];

  const isUseful = (sym: string): boolean => {
    if (sym.length < 4 || sym.length > 64) return false;
    if (STOPWORDS.has(sym) || STOPWORDS.has(sym.toLowerCase())) return false;
    if (/^[0-9_]+$/.test(sym)) return false;
    return true;
  };

  for (const rawLine of diff.split('\n')) {
    // Capture hunk header enclosing function name (@@ ... @@ def foo / func bar)
    const hunkCtx = rawLine.match(/^@@ [^@]+ @@\s*(.+)$/);
    if (hunkCtx) {
      for (const re of defPatterns) {
        const m = hunkCtx[1].match(re);
        if (m && isUseful(m[1])) defined.add(m[1]);
      }
      continue;
    }

    if (rawLine.startsWith('+++') || rawLine.startsWith('---') || rawLine.startsWith('diff ')) {
      continue;
    }
    const isChanged = rawLine.startsWith('+') || rawLine.startsWith('-');
    if (!isChanged) continue;
    const code = rawLine.slice(1);

    for (const re of defPatterns) {
      const m = code.match(re);
      if (m && isUseful(m[1])) defined.add(m[1]);
    }

    // Extract call targets: fooBar( or obj.fooBar(
    for (const m of code.matchAll(/(?:^|[^A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_]{3,})\s*\(/g)) {
      if (isUseful(m[1])) called.add(m[1]);
    }
    // Extract CamelCase class/type references (e.g. BookingService, AuthPolicy)
    for (const m of code.matchAll(/\b([A-Z][a-z0-9]+[A-Z][A-Za-z0-9_]{2,})\b/g)) {
      if (isUseful(m[1])) called.add(m[1]);
    }
  }

  const scoreSymbol = (s: string, isDef: boolean): number => {
    let score = isDef ? 100 : 50;
    if (s.includes('_') || /[a-z][A-Z]/.test(s)) score += 20;
    score += Math.min(20, s.length);
    return score;
  };

  const ranked = new Map<string, number>();
  for (const s of defined) ranked.set(s, scoreSymbol(s, true));
  for (const s of called) {
    if (!ranked.has(s)) ranked.set(s, scoreSymbol(s, false));
  }

  return [...ranked.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxSymbols)
    .map(([sym]) => sym);
}

/**
 * Parse raw import / include / require specifiers from a source file across TS/JS, Python, Go, Ruby, Java.
 */
export function extractImportSpecifiers(filePath: string, content: string): string[] {
  const ext = extname(filePath).toLowerCase();
  const specs = new Set<string>();
  const head = content.split('\n').slice(0, 140).join('\n');

  if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
    for (const m of head.matchAll(/(?:import|export)\s+(?:[\s\S]{1,200}?\s+from\s+)?['"]([^'"]+)['"]/g)) {
      specs.add(m[1]);
    }
    for (const m of head.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      specs.add(m[1]);
    }
  } else if (ext === '.py') {
    for (const m of head.matchAll(/^\s*from\s+([A-Za-z0-9_.]+)\s+import\s+/gm)) {
      specs.add(m[1]);
    }
    for (const m of head.matchAll(/^\s*import\s+([A-Za-z0-9_.]+)/gm)) {
      specs.add(m[1]);
    }
  } else if (ext === '.go') {
    for (const m of head.matchAll(/"([^"\s]+\/[^"\s]+)"/g)) {
      specs.add(m[1]);
    }
  } else if (ext === '.rb') {
    for (const m of head.matchAll(/^\s*require(?:_relative)?\s+['"]([^'"]+)['"]/gm)) {
      specs.add(m[1]);
    }
    for (const m of head.matchAll(/^\s*(?:include|extend|prepend)\s+([A-Z][A-Za-z0-9_:]+)/gm)) {
      specs.add(m[1]);
    }
  } else if (ext === '.java') {
    for (const m of head.matchAll(/^\s*import\s+(?:static\s+)?([A-Za-z0-9_.]+)\s*;/gm)) {
      specs.add(m[1]);
    }
  }

  return [...specs].slice(0, 24);
}

function camelToSnake(name: string): string {
  return name
    .replace(/::/g, '/')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
}

/**
 * Resolve extracted import specifiers against a repository's file list from `git ls-tree`.
 */
export function resolveImportedFiles(
  filePath: string,
  specifiers: string[],
  treeFiles: readonly string[],
  treeSet: ReadonlySet<string>,
  maxFiles = 4,
): string[] {
  const ext = extname(filePath).toLowerCase();
  const dir = dirname(filePath).replace(/\\/g, '/');
  const candidateExts = EXT_FAMILIES[ext] ?? [ext];
  const resolved: string[] = [];
  const seen = new Set<string>([filePath]);

  const tryAdd = (candidate: string): boolean => {
    const normalized = posix.normalize(candidate).replace(/^\.\//, '');
    if (seen.has(normalized) || SKIP_SEARCH_FILE_RE.test(normalized)) return false;
    if (treeSet.has(normalized)) {
      seen.add(normalized);
      resolved.push(normalized);
      return true;
    }
    return false;
  };

  for (const spec of specifiers) {
    if (resolved.length >= maxFiles) break;

    // 1. Relative JS/TS/Ruby paths
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const base = posix.normalize(posix.join(dir, spec));
      let matched = tryAdd(base);
      if (!matched) {
        for (const e of candidateExts) {
          if (tryAdd(`${base}${e}`) || tryAdd(`${base}/index${e}`)) {
            matched = true;
            break;
          }
        }
      }
      if (matched) continue;
    }

    // 2. Python dotted module -> path
    if (ext === '.py') {
      const stripped = spec.replace(/^\.+/, '');
      const relPath = stripped.replace(/\./g, '/');
      if (relPath.length >= 3) {
        const suffixA = `${relPath}.py`;
        const suffixB = `${relPath}/__init__.py`;
        const hit = treeFiles.find(
          (f) => !seen.has(f) && (f === suffixA || f.endsWith(`/${suffixA}`) || f === suffixB || f.endsWith(`/${suffixB}`)),
        );
        if (hit && tryAdd(hit)) continue;
      }
    }

    // 3. Java fully qualified class -> .../ClassName.java
    if (ext === '.java') {
      const clean = spec.replace(/\.\*$/, '');
      const javaRel = `${clean.replace(/\./g, '/')}.java`;
      const hit = treeFiles.find((f) => !seen.has(f) && (f === javaRel || f.endsWith(`/${javaRel}`)));
      if (hit && tryAdd(hit)) continue;
    }

    // 4. Ruby CamelCase module/class or require path
    if (ext === '.rb') {
      const snake = `${camelToSnake(spec).replace(/\.rb$/, '')}.rb`;
      const hit = treeFiles.find((f) => !seen.has(f) && (f === snake || f.endsWith(`/${snake}`)));
      if (hit && tryAdd(hit)) continue;
    }

    // 5. Monorepo TS/JS or Go package suffix match
    if (['.ts', '.tsx', '.js', '.jsx', '.go'].includes(ext)) {
      const cleaned = spec.replace(/^@[^/]+\//, '').replace(/^~\//, '');
      const parts = cleaned.split('/').filter(Boolean);
      if (parts.length >= 2) {
        const tail = parts.slice(-2).join('/');
        if (ext === '.go') {
          const hit = treeFiles.find(
            (f) => !seen.has(f) && f.endsWith('.go') && !f.endsWith('_test.go') && f.includes(`/${tail}/`),
          );
          if (hit && tryAdd(hit)) continue;
        } else {
          const hit = treeFiles.find(
            (f) =>
              !seen.has(f) &&
              candidateExts.some((e) => f.endsWith(`/${tail}${e}`) || f.endsWith(`/${tail}/index${e}`)),
          );
          if (hit && tryAdd(hit)) continue;
        }
      }
    }
  }

  return resolved;
}

/**
 * Merge nearby line ranges into compact windows with padding.
 */
function buildLineWindows(
  targetLines: number[],
  totalLines: number,
  radius: number,
  maxChars: number,
  lines: string[],
): Array<[number, number]> {
  if (totalLines <= 0) return [];
  const rawRanges: Array<[number, number]> = [];
  // Always include top-of-file imports/declarations if file is large
  rawRanges.push([1, Math.min(totalLines, 40)]);
  for (const ln of targetLines) {
    if (ln >= 1 && ln <= totalLines) {
      rawRanges.push([Math.max(1, ln - radius), Math.min(totalLines, ln + radius)]);
    }
  }
  rawRanges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of rawRanges) {
    const prev = merged.at(-1);
    if (prev && s <= prev[1] + 5) {
      prev[1] = Math.max(prev[1], e);
    } else {
      merged.push([s, e]);
    }
  }

  const budgeted: Array<[number, number]> = [];
  let usedChars = 0;
  for (const [s, e] of merged) {
    const sliceText = lines.slice(s - 1, e).join('\n');
    if (usedChars + sliceText.length <= maxChars) {
      budgeted.push([s, e]);
      usedChars += sliceText.length;
    } else if (budgeted.length === 0) {
      // Fit at least partial first window
      let end = s;
      let acc = 0;
      while (end <= e && acc + (lines[end - 1]?.length ?? 0) + 1 <= maxChars) {
        acc += (lines[end - 1]?.length ?? 0) + 1;
        end++;
      }
      if (end > s) budgeted.push([s, end - 1]);
      break;
    }
  }
  return budgeted;
}

/**
 * Find the best line window in a cross-file source for any of the target symbols.
 */
function findSymbolWindow(
  content: string,
  symbols: readonly string[],
  radius = 16,
): { symbol: string; startLine: number; endLine: number } | undefined {
  const lines = sourceLines(content);
  if (lines.length === 0) return undefined;

  const defRegexFor = (sym: string) =>
    new RegExp(`(?:function|class|interface|type|enum|def|func|const|let|var|export)\\b[^\\n]{0,40}\\b${sym}\\b`);

  // Priority 1: explicit definition line
  for (const sym of symbols) {
    const defRe = defRegexFor(sym);
    for (let i = 0; i < lines.length; i++) {
      if (defRe.test(lines[i])) {
        const lineNo = i + 1;
        return {
          symbol: sym,
          startLine: Math.max(1, lineNo - Math.floor(radius / 2)),
          endLine: Math.min(lines.length, lineNo + radius),
        };
      }
    }
  }

  // Priority 2: any mention of symbol
  for (const sym of symbols) {
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes(sym)) {
        const lineNo = i + 1;
        return {
          symbol: sym,
          startLine: Math.max(1, lineNo - Math.floor(radius / 2)),
          endLine: Math.min(lines.length, lineNo + radius),
        };
      }
    }
  }

  return undefined;
}

/**
 * Pick bounded sibling/package files from `ls-tree` for fast, safe `git grep` on partial clones.
 */
function selectBoundedSiblingFiles(
  filePath: string,
  treeFiles: readonly string[],
  excludePaths: ReadonlySet<string>,
  maxFiles = 35,
): string[] {
  const ext = extname(filePath).toLowerCase();
  const allowedExts = new Set(EXT_FAMILIES[ext] ?? [ext]);
  const dir = dirname(filePath).replace(/\\/g, '/');
  const parentDir = dirname(dir).replace(/\\/g, '/');
  const baseNoExt = basename(filePath, ext).toLowerCase();

  const scored: Array<{ path: string; score: number }> = [];
  for (const f of treeFiles) {
    if (excludePaths.has(f) || SKIP_SEARCH_FILE_RE.test(f)) continue;
    if (!allowedExts.has(extname(f).toLowerCase())) continue;

    const fDir = dirname(f).replace(/\\/g, '/');
    const isTest = /(?:_test\.|\.test\.|\.spec\.|\/tests?\/|\/specs?\/)/i.test(f);
    let score = 0;
    if (fDir === dir) score += 100;
    else if (parentDir !== '.' && parentDir !== '' && fDir.startsWith(`${parentDir}/`)) score += 50;
    else if (fDir.startsWith(`${dir}/`)) score += 70;
    else continue;

    if (!isTest) score += 25;
    if (basename(f).toLowerCase().includes(baseNoExt) && baseNoExt.length >= 4) score += 15;
    scored.push({ path: f, score });
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, maxFiles)
    .map((s) => s.path);
}

declare module 'cordis' {
  interface Context {
    repoContextRetriever?: RepoContextRetrieverService;
  }
}

export class RepoContextRetrieverService extends Service {
  static [Service.provide] = 'repoContextRetriever';

  private treeCache = new Map<string, Promise<{ files: string[]; set: Set<string> }>>();
  private blobCache = new Map<string, Promise<string | null>>();

  constructor(ctx: Context) {
    super(ctx, {});
  }

  private async runGit(bareDir: string, args: string[], timeoutMs = 12_000): Promise<string> {
    const { stdout } = await execFileAsync('git', ['--git-dir', bareDir, ...args], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: timeoutMs,
    });
    return stdout;
  }

  async listTreeFiles(bareDir: string, prHeadRef: string): Promise<{ files: string[]; set: Set<string> }> {
    const key = `${bareDir}::${prHeadRef}`;
    let pending = this.treeCache.get(key);
    if (!pending) {
      pending = this.runGit(bareDir, ['ls-tree', '-r', '--name-only', prHeadRef], 15_000)
        .then((out) => {
          const files = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          return { files, set: new Set(files) };
        })
        .catch(() => ({ files: [], set: new Set<string>() }));
      this.treeCache.set(key, pending);
    }
    return pending;
  }

  async readBlob(bareDir: string, prHeadRef: string, filePath: string): Promise<string | null> {
    const key = `${bareDir}::${prHeadRef}::${filePath}`;
    let pending = this.blobCache.get(key);
    if (!pending) {
      // Keep cache bounded across long benchmarks
      if (this.blobCache.size > 1500) {
        const firstKey = this.blobCache.keys().next().value;
        if (firstKey) this.blobCache.delete(firstKey);
      }
      pending = this.runGit(bareDir, ['show', `${prHeadRef}:${filePath}`], 12_000)
        .then((content) => content.replace(/\r\n/g, '\n'))
        .catch(() => null);
      this.blobCache.set(key, pending);
    }
    return pending;
  }

  async retrieveForFile(params: RepoContextRetrieveParams): Promise<RepoContextRetrieveResult> {
    const startedAt = Date.now();
    const {
      repoBarePath,
      prHeadRef,
      fileChange,
      maxHeadFileChars = 12_000,
      maxCrossFileSnippets = 4,
      maxCrossFileChars = 8_000,
    } = params;

    const snippets: ContextSnippet[] = [];
    const diagnostics: string[] = [];
    const symbolsExtracted = extractDiffSymbols(fileChange, 8);
    let headFileIncluded = false;
    let crossFileCount = 0;

    // 1. Full modified head file (or bounded windows around hunks)
    let headContent: string | null = null;
    if (fileChange.type !== 'deleted') {
      headContent = await this.readBlob(repoBarePath, prHeadRef, fileChange.path);
      if (headContent) {
        const lines = sourceLines(headContent);
        if (lines.length <= 320 && headContent.length <= maxHeadFileChars) {
          const fullSnip = snippet(
            fileChange.path,
            headContent,
            { side: 'head', revision: prHeadRef },
            'file',
            { code: 'full-head-file', detail: `Full PR head file (${lines.length} lines) for surrounding context` },
            1,
            lines.length,
          );
          if (fullSnip) {
            snippets.push(fullSnip);
            headFileIncluded = true;
          }
        } else {
          const windows = buildLineWindows(
            fileChange.changedLines,
            lines.length,
            45,
            maxHeadFileChars,
            lines,
          );
          for (const [startLine, endLine] of windows) {
            const winSnip = snippet(
              fileChange.path,
              headContent,
              { side: 'head', revision: prHeadRef },
              'file',
              {
                code: 'head-context-window',
                detail: `PR head surrounding context lines ${startLine}-${endLine} of ${lines.length}`,
              },
              startLine,
              endLine,
            );
            if (winSnip) {
              snippets.push(winSnip);
              headFileIncluded = true;
            }
          }
        }
      } else {
        diagnostics.push(`head blob unavailable for ${fileChange.path} @ ${prHeadRef}`);
      }
    }

    const { files: treeFiles, set: treeSet } = await this.listTreeFiles(repoBarePath, prHeadRef);
    if (treeFiles.length === 0) {
      return {
        snippets,
        symbolsExtracted,
        headFileIncluded,
        crossFileCount,
        retrievalMs: Date.now() - startedAt,
        diagnostics,
      };
    }

    let usedCrossChars = 0;
    const includedCrossFiles = new Set<string>([fileChange.path]);

    // 2. Imported Callee / Dependency definitions
    if (headContent && crossFileCount < maxCrossFileSnippets) {
      const importSpecs = extractImportSpecifiers(fileChange.path, headContent);
      const depFiles = resolveImportedFiles(fileChange.path, importSpecs, treeFiles, treeSet, 4);

      for (const depPath of depFiles) {
        if (crossFileCount >= Math.min(2, maxCrossFileSnippets) || usedCrossChars >= maxCrossFileChars) break;
        const depContent = await this.readBlob(repoBarePath, prHeadRef, depPath);
        if (!depContent) continue;
        const win = findSymbolWindow(depContent, symbolsExtracted, 18);
        const depLines = sourceLines(depContent);
        const startLine = win?.startLine ?? 1;
        const endLine = win?.endLine ?? Math.min(depLines.length, 45);
        const depSnip = snippet(
          depPath,
          depContent,
          { side: 'head', revision: prHeadRef },
          'dependency',
          {
            code: 'imported-callee',
            detail: win
              ? `Imported dependency defining/referencing \`${win.symbol}\``
              : `Imported dependency header of \`${fileChange.path}\``,
          },
          startLine,
          endLine,
          win?.symbol,
        );
        if (depSnip && usedCrossChars + depSnip.content.length <= maxCrossFileChars) {
          snippets.push(depSnip);
          includedCrossFiles.add(depPath);
          usedCrossChars += depSnip.content.length;
          crossFileCount++;
        }
      }
    }

    // 3. Bounded same-module Cross-File Callers via scoped `git grep`
    if (symbolsExtracted.length > 0 && crossFileCount < maxCrossFileSnippets && usedCrossChars < maxCrossFileChars) {
      const siblingFiles = selectBoundedSiblingFiles(fileChange.path, treeFiles, includedCrossFiles, 30);
      const querySymbols = symbolsExtracted.slice(0, 5);
      if (siblingFiles.length > 0 && querySymbols.length > 0) {
        const grepArgs = ['grep', '-n', '-I', '-F'];
        for (const sym of querySymbols) {
          grepArgs.push('-e', sym);
        }
        grepArgs.push(prHeadRef, '--', ...siblingFiles);

        let grepOut = '';
        try {
          grepOut = await this.runGit(repoBarePath, grepArgs, 10_000);
        } catch {
          // git grep exits with code 1 when no matches are found (or timeout)
          grepOut = '';
        }

        const hitsByFile = new Map<string, { line: number; symbol: string }>();
        for (const raw of grepOut.split(/\r?\n/)) {
          if (!raw) continue;
          // Format: <ref>:<path>:<line>:<text>
          const prefix = `${prHeadRef}:`;
          const rest = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
          const m = rest.match(/^([^:]+):(\d+):(.*)$/);
          if (!m) continue;
          const hitPath = m[1];
          const hitLine = Number.parseInt(m[2], 10);
          const hitText = m[3];
          if (includedCrossFiles.has(hitPath) || hitsByFile.has(hitPath)) continue;
          const matchedSym = querySymbols.find((s) => hitText.includes(s)) ?? querySymbols[0];
          hitsByFile.set(hitPath, { line: hitLine, symbol: matchedSym });
          if (hitsByFile.size >= maxCrossFileSnippets - crossFileCount + 2) break;
        }

        for (const [callerPath, hit] of hitsByFile.entries()) {
          if (crossFileCount >= maxCrossFileSnippets || usedCrossChars >= maxCrossFileChars) break;
          const callerContent = await this.readBlob(repoBarePath, prHeadRef, callerPath);
          if (!callerContent) continue;
          const callerLines = sourceLines(callerContent);
          const startLine = Math.max(1, hit.line - 10);
          const endLine = Math.min(callerLines.length, hit.line + 12);
          const callerSnip = snippet(
            callerPath,
            callerContent,
            { side: 'head', revision: prHeadRef },
            'caller',
            {
              code: 'cross-file-caller',
              detail: `Same-module caller/reference of \`${hit.symbol}\` at line ${hit.line}`,
            },
            startLine,
            endLine,
            hit.symbol,
          );
          if (callerSnip && usedCrossChars + callerSnip.content.length <= maxCrossFileChars) {
            snippets.push(callerSnip);
            includedCrossFiles.add(callerPath);
            usedCrossChars += callerSnip.content.length;
            crossFileCount++;
          }
        }
      }
    }

    return {
      snippets,
      symbolsExtracted,
      headFileIncluded,
      crossFileCount,
      retrievalMs: Date.now() - startedAt,
      diagnostics,
    };
  }

  /**
   * V3 Stage-1 Retrieval (Two-Stage Cross-File Pipeline):
   * 1. Retrieves full PR head file (or ±45-line hunk windows)
   * 2. Gathers 40–100 raw cross-file candidates from:
   *    - Same-PR modified sibling files
   *    - Imported callee/dependency files
   *    - Scoped same-module `git grep` callers/references (without alphabetical early cutoff)
   * 3. Compresses raw candidates to Top-K (default 16) via in-memory Okapi BM25 (<2ms)
   *    ready for Stage-2 `karpo-4B` `find_relevant` semantic reranking.
   */
  async retrieveCandidatePoolForFile(params: {
    repoBarePath: string;
    prHeadRef: string;
    fileChange: GitFileChange;
    diff?: GitDiffInfo;
    maxHeadFileChars?: number;
    bm25TopK?: number;
  }): Promise<RepoCandidatePoolResult> {
    const startedAt = Date.now();
    const {
      repoBarePath,
      prHeadRef,
      fileChange,
      diff,
      maxHeadFileChars = 12_000,
      bm25TopK = 12,
    } = params;

    const headSnippets: ContextSnippet[] = [];
    const diagnostics: string[] = [];
    const symbolsExtracted = extractDiffSymbols(fileChange, 10);
    let headFileIncluded = false;

    // 1. Head file (same bounded strategy as retrieveForFile)
    let headContent: string | null = null;
    if (fileChange.type !== 'deleted') {
      headContent = await this.readBlob(repoBarePath, prHeadRef, fileChange.path);
      if (headContent) {
        const lines = sourceLines(headContent);
        if (lines.length <= 320 && headContent.length <= maxHeadFileChars) {
          const fullSnip = snippet(
            fileChange.path,
            headContent,
            { side: 'head', revision: prHeadRef },
            'file',
            { code: 'full-head-file', detail: `Full PR head file (${lines.length} lines) for surrounding context` },
            1,
            lines.length,
          );
          if (fullSnip) {
            headSnippets.push(fullSnip);
            headFileIncluded = true;
          }
        } else {
          const windows = buildLineWindows(
            fileChange.changedLines,
            lines.length,
            45,
            maxHeadFileChars,
            lines,
          );
          for (const [startLine, endLine] of windows) {
            const winSnip = snippet(
              fileChange.path,
              headContent,
              { side: 'head', revision: prHeadRef },
              'file',
              {
                code: 'head-context-window',
                detail: `PR head surrounding context lines ${startLine}-${endLine} of ${lines.length}`,
              },
              startLine,
              endLine,
            );
            if (winSnip) {
              headSnippets.push(winSnip);
              headFileIncluded = true;
            }
          }
        }
      } else {
        diagnostics.push(`head blob unavailable for ${fileChange.path} @ ${prHeadRef}`);
      }
    }

    const rawPool: Array<{ item: Omit<CrossFileCandidate, 'bm25Score'>; text: string }> = [];
    const seenKeys = new Set<string>();
    const pushCandidate = (
      cand: Omit<CrossFileCandidate, 'bm25Score'>,
      bm25Text: string,
    ) => {
      const key = `${cand.path}:${cand.startLine}-${cand.endLine}`;
      if (seenKeys.has(key) || cand.path === fileChange.path) return;
      seenKeys.add(key);
      rawPool.push({ item: cand, text: `${cand.path} ${cand.symbol ?? ''} ${bm25Text}` });
    };

    // 2A. Same-PR modified sibling files (high cross-file contract relevance!)
    if (diff) {
      const siblingPrFiles = diff.files
        .filter(
          (f) =>
            f.path !== fileChange.path &&
            f.type !== 'deleted' &&
            !SKIP_SEARCH_FILE_RE.test(f.path) &&
            (f.additions > 0 || f.deletions > 0),
        )
        .slice(0, 20);
      for (let i = 0; i < siblingPrFiles.length; i++) {
        const sib = siblingPrFiles[i];
        const diffPreview = (sib.diff ?? '')
          .split('\n')
          .filter((l) => (l.startsWith('+') || l.startsWith(' ')) && !l.startsWith('+++'))
          .map((l) => l.slice(1))
          .join('\n');
        if (!diffPreview.trim()) continue;
        const startLine = sib.changedLines[0] ?? 1;
        const endLine = Math.max(startLine, sib.changedLines.at(-1) ?? startLine + 12);
        const sibSyms = extractDiffSymbols(sib, 4);
        pushCandidate(
          {
            id: `pr-sib:${i}:${sib.path}`,
            path: sib.path,
            kind: 'dependency',
            symbol: sibSyms[0],
            startLine,
            endLine,
            reasonCode: 'same-pr-sibling',
            reasonDetail: `Sibling file modified in the same PR (+${sib.additions}/-${sib.deletions})`,
            summary: diffPreview.slice(0, 256).replace(/\s+/g, ' ').trim(),
            content: diffPreview.slice(0, 1800),
          },
          `${sibSyms.join(' ')} ${diffPreview.slice(0, 1200)}`,
        );
      }
    }

    const { files: treeFiles, set: treeSet } = await this.listTreeFiles(repoBarePath, prHeadRef);
    const excludeForGrep = new Set<string>([fileChange.path]);

    // 2B. Imported callee / dependency files (up to 8 resolved imports)
    if (headContent && treeFiles.length > 0) {
      const importSpecs = extractImportSpecifiers(fileChange.path, headContent);
      const depFiles = resolveImportedFiles(fileChange.path, importSpecs, treeFiles, treeSet, 8);
      for (let i = 0; i < depFiles.length; i++) {
        const depPath = depFiles[i];
        const depContent = await this.readBlob(repoBarePath, prHeadRef, depPath);
        if (!depContent) continue;
        const depLines = sourceLines(depContent);
        const win = findSymbolWindow(depContent, symbolsExtracted, 18);
        const startLine = win?.startLine ?? 1;
        const endLine = win?.endLine ?? Math.min(depLines.length, 40);
        const sliceText = depLines.slice(startLine - 1, endLine).join('\n');
        excludeForGrep.add(depPath);
        pushCandidate(
          {
            id: `dep:${i}:${depPath}`,
            path: depPath,
            kind: 'dependency',
            symbol: win?.symbol,
            startLine,
            endLine,
            reasonCode: 'imported-callee',
            reasonDetail: win
              ? `Imported dependency defining/referencing \`${win.symbol}\``
              : `Imported dependency of \`${fileChange.path}\``,
            summary: sliceText.slice(0, 256).replace(/\s+/g, ' ').trim(),
            content: sliceText,
          },
          sliceText.slice(0, 1500),
        );
      }
    }

    // 2C. Scoped same-module `git grep` callers/references (collect up to 64 raw hits for BM25 ranking)
    if (symbolsExtracted.length > 0 && treeFiles.length > 0) {
      const siblingFiles = selectBoundedSiblingFiles(fileChange.path, treeFiles, excludeForGrep, 55);
      const querySymbols = symbolsExtracted.slice(0, 7);
      if (siblingFiles.length > 0 && querySymbols.length > 0) {
        const grepArgs = ['grep', '-n', '-I', '-F', '-C', '1'];
        for (const sym of querySymbols) {
          grepArgs.push('-e', sym);
        }
        grepArgs.push(prHeadRef, '--', ...siblingFiles);

        let grepOut = '';
        try {
          grepOut = await this.runGit(repoBarePath, grepArgs, 10_000);
        } catch {
          grepOut = '';
        }

        const prefix = `${prHeadRef}:`;
        const hitsPerFile = new Map<string, number>();
        let grepCount = 0;
        for (const raw of grepOut.split(/\r?\n/)) {
          if (!raw || raw === '--') continue;
          const rest = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
          const m = rest.match(/^([^:]+):(\d+):(.*)$/);
          if (!m) continue;
          const hitPath = m[1];
          const hitLine = Number.parseInt(m[2], 10);
          const hitText = m[3].trim();
          if (hitPath === fileChange.path) continue;
          const prevCount = hitsPerFile.get(hitPath) ?? 0;
          if (prevCount >= 3) continue; // cap 3 hits per file for diversity
          const matchedSym = querySymbols.find((s) => hitText.includes(s)) ?? querySymbols[0];
          hitsPerFile.set(hitPath, prevCount + 1);
          grepCount++;
          pushCandidate(
            {
              id: `caller:${grepCount}:${hitPath}:${hitLine}`,
              path: hitPath,
              kind: 'caller',
              symbol: matchedSym,
              startLine: Math.max(1, hitLine - 10),
              endLine: hitLine + 12,
              reasonCode: 'cross-file-caller',
              reasonDetail: `Same-module caller/reference of \`${matchedSym}\` at line ${hitLine}`,
              summary: `${hitPath}:${hitLine} | ${hitText}`.slice(0, 256),
            },
            `${hitPath} ${matchedSym} ${hitText}`,
          );
          if (rawPool.length >= 96) break;
        }
      }
    }

    // 3. In-memory BM25 coarse ranking (40–96 raw hits -> Top-16 in <2ms)
    const queryText = [
      fileChange.path,
      ...symbolsExtracted,
      ...(fileChange.diff ?? '')
        .split('\n')
        .filter((l) => (l.startsWith('+') || l.startsWith('-')) && !l.startsWith('+++') && !l.startsWith('---'))
        .slice(0, 40),
    ].join('\n');

    const ranked = rankCandidatesBM25(queryText, rawPool, bm25TopK);
    const candidates: CrossFileCandidate[] = ranked.map(({ item, score }) => ({
      ...item,
      bm25Score: score,
    }));

    return {
      headSnippets,
      candidates,
      symbolsExtracted,
      headFileIncluded,
      rawCandidateCount: rawPool.length,
      retrievalMs: Date.now() - startedAt,
      diagnostics,
    };
  }

  /**
   * Materialize Stage-2 selected `CrossFileCandidate` items into bounded `ContextSnippet` objects.
   */
  async materializeCandidates(params: {
    repoBarePath: string;
    prHeadRef: string;
    selected: readonly CrossFileCandidate[];
    maxCrossFileSnippets?: number;
    maxCrossFileChars?: number;
  }): Promise<ContextSnippet[]> {
    const {
      repoBarePath,
      prHeadRef,
      selected,
      maxCrossFileSnippets = 6,
      maxCrossFileChars = 9_000,
    } = params;

    const snippets: ContextSnippet[] = [];
    let usedChars = 0;

    for (const cand of selected) {
      if (snippets.length >= maxCrossFileSnippets || usedChars >= maxCrossFileChars) break;
      let built: ContextSnippet | undefined;
      if (cand.content && cand.reasonCode === 'same-pr-sibling') {
        const blob = await this.readBlob(repoBarePath, prHeadRef, cand.path);
        if (blob) {
          const lines = sourceLines(blob);
          const s = Math.max(1, Math.min(lines.length, cand.startLine - 6));
          const e = Math.min(lines.length, Math.max(s, cand.endLine + 6));
          built = snippet(
            cand.path,
            blob,
            { side: 'head', revision: prHeadRef },
            cand.kind,
            { code: cand.reasonCode, detail: cand.reasonDetail },
            s,
            e,
            cand.symbol,
          );
        }
      } else {
        const blob = await this.readBlob(repoBarePath, prHeadRef, cand.path);
        if (blob) {
          const lines = sourceLines(blob);
          const s = Math.max(1, Math.min(lines.length, cand.startLine));
          const e = Math.min(lines.length, Math.max(s, cand.endLine));
          built = snippet(
            cand.path,
            blob,
            { side: 'head', revision: prHeadRef },
            cand.kind,
            { code: cand.reasonCode, detail: cand.reasonDetail },
            s,
            e,
            cand.symbol,
          );
        }
      }
      if (built && usedChars + built.content.length <= maxCrossFileChars) {
        snippets.push(built);
        usedChars += built.content.length;
      }
    }
    return snippets;
  }

  /**
   * V3 Gray-Zone 1-Hop Deterministic Verification Tool (<150ms, 0 LLM tokens):
   * Given a gray-zone candidate finding, extracts referenced external symbols and fetches
   * up to `maxItems` (default 2) verbatim cross-file definitions/callers via local git.
   */
  async lookupSymbolEvidence(params: {
    finding: ReviewFinding;
    diff: GitDiffInfo;
    repoBarePath?: string;
    prHeadRef?: string;
    maxItems?: number;
  }): Promise<SymbolEvidenceItem[]> {
    const { finding, diff, repoBarePath, prHeadRef, maxItems = 2 } = params;
    const NON_CODE_OR_MIGRATION_RE =
      /\.(?:sql|md|mdx|txt|rst|json|ya?ml|toml|css|scss|less|svg|po|pot|html|xml|prisma|lock)$/i;
    if (NON_CODE_OR_MIGRATION_RE.test(finding.file) || /(?:^|\/)migrations?\//i.test(finding.file)) {
      return [];
    }

    const symbols = extractFindingSymbols(finding, 4);
    if (symbols.length === 0) return [];

    const results: SymbolEvidenceItem[] = [];
    const seenFiles = new Set<string>([finding.file]);
    const symRegexes = symbols.map((sym) => ({
      sym,
      re: new RegExp(`\\b${sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`),
    }));

    // 1. Instant check across same-PR sibling code files (word-boundary match + tight ±8-line window)
    for (const sib of diff.files) {
      if (results.length >= maxItems) break;
      if (
        seenFiles.has(sib.path) ||
        !sib.diff ||
        NON_CODE_OR_MIGRATION_RE.test(sib.path) ||
        /(?:^|\/)migrations?\//i.test(sib.path)
      ) {
        continue;
      }
      const diffLines = sib.diff
        .split('\n')
        .filter((l) => !l.startsWith('diff --git') && !l.startsWith('index '));
      let hitIdx = -1;
      let matchedSym = '';
      for (let i = 0; i < diffLines.length; i++) {
        const l = diffLines[i];
        if (l.startsWith('+++') || l.startsWith('---')) continue;
        const found = symRegexes.find((sr) => sr.re.test(l));
        if (found) {
          hitIdx = i;
          matchedSym = found.sym;
          break;
        }
      }
      if (hitIdx < 0) continue;
      const winStart = Math.max(0, hitIdx - 6);
      const winEnd = Math.min(diffLines.length, hitIdx + 10);
      const excerpt = diffLines.slice(winStart, winEnd).join('\n').slice(0, 520);
      if (excerpt.trim()) {
        seenFiles.add(sib.path);
        results.push({
          symbol: matchedSym,
          filePath: sib.path,
          startLine: sib.changedLines[0] ?? 1,
          endLine: sib.changedLines.at(-1) ?? 20,
          kind: 'same-pr',
          excerpt,
        });
      }
    }

    if (results.length >= maxItems || !repoBarePath || !prHeadRef) {
      return results;
    }

    // 2. Bounded bare-repo lookup: imports first, then scoped sibling git grep
    const { files: treeFiles, set: treeSet } = await this.listTreeFiles(repoBarePath, prHeadRef);
    if (treeFiles.length === 0) return results;

    const headContent = await this.readBlob(repoBarePath, prHeadRef, finding.file);
    if (headContent) {
      const importSpecs = extractImportSpecifiers(finding.file, headContent);
      const depFiles = resolveImportedFiles(finding.file, importSpecs, treeFiles, treeSet, 4);
      for (const depPath of depFiles) {
        if (results.length >= maxItems) break;
        if (seenFiles.has(depPath)) continue;
        const depContent = await this.readBlob(repoBarePath, prHeadRef, depPath);
        if (!depContent) continue;
        const win = findSymbolWindow(depContent, symbols, 12);
        if (!win) continue;
        const depLines = sourceLines(depContent);
        const excerpt = depLines.slice(win.startLine - 1, win.endLine).join('\n').slice(0, 600);
        if (excerpt.trim()) {
          seenFiles.add(depPath);
          results.push({
            symbol: win.symbol,
            filePath: depPath,
            startLine: win.startLine,
            endLine: win.endLine,
            kind: 'dependency',
            excerpt,
          });
        }
      }
    }

    if (results.length >= maxItems) return results;

    const siblingFiles = selectBoundedSiblingFiles(finding.file, treeFiles, seenFiles, 30);
    if (siblingFiles.length > 0) {
      const grepArgs = ['grep', '-n', '-I', '-F'];
      for (const sym of symbols.slice(0, 3)) {
        grepArgs.push('-e', sym);
      }
      grepArgs.push(prHeadRef, '--', ...siblingFiles);
      let grepOut = '';
      try {
        grepOut = await this.runGit(repoBarePath, grepArgs, 6_000);
      } catch {
        grepOut = '';
      }
      const prefix = `${prHeadRef}:`;
      for (const raw of grepOut.split(/\r?\n/)) {
        if (results.length >= maxItems) break;
        if (!raw) continue;
        const rest = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
        const m = rest.match(/^([^:]+):(\d+):(.*)$/);
        if (!m) continue;
        const hitPath = m[1];
        const hitLine = Number.parseInt(m[2], 10);
        if (seenFiles.has(hitPath)) continue;
        const hitContent = await this.readBlob(repoBarePath, prHeadRef, hitPath);
        if (!hitContent) continue;
        const hitLines = sourceLines(hitContent);
        const startLine = Math.max(1, hitLine - 6);
        const endLine = Math.min(hitLines.length, hitLine + 10);
        const excerpt = hitLines.slice(startLine - 1, endLine).join('\n').slice(0, 600);
        const matchedSym = symbols.find((s) => m[3].includes(s)) ?? symbols[0];
        if (excerpt.trim()) {
          seenFiles.add(hitPath);
          results.push({
            symbol: matchedSym,
            filePath: hitPath,
            startLine,
            endLine,
            kind: 'caller',
            excerpt,
          });
        }
      }
    }

    return results;
  }
}

export default RepoContextRetrieverService;
