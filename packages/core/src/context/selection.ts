import { extname, posix } from 'node:path';
import type { AgentContext } from '../types/agent.js';
import type { ContextPolicyRef, ContextSnippet, SnippetKind } from '../types/context.js';
import type { GitDiffInfo, GitFileChange } from '../plugins/services/git.js';
import { snippet, sourceLines, type SourceVersion } from './document.js';
import { analyzeSource, enclosingSymbols } from './symbols.js';

export interface LineRange {
  startLine: number;
  endLine: number;
}
export function hunkRanges(diff: string, side: 'base' | 'head'): LineRange[] {
  const ranges: LineRange[] = [];
  for (const match of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? [+](\d+)(?:,(\d+))? @@/gm)) {
    const offset = side === 'base' ? 1 : 3;
    const count = Number(match[offset + 1] ?? 1);
    if (count)
      ranges.push({ startLine: Number(match[offset]), endLine: Number(match[offset]) + count - 1 });
  }
  return ranges;
}

export class ContextSelection {
  readonly snippets: ContextSnippet[] = [];
  add(item: ContextSnippet | undefined): void {
    if (!item) return;
    if (
      this.snippets.some(
        (old) =>
          old.source.path === item.source.path &&
          old.source.side === item.source.side &&
          old.source.startLine === item.source.startLine &&
          old.source.endLine === item.source.endLine
      )
    )
      return;
    this.snippets.push(item);
  }
  file(
    path: string,
    content: string,
    version: SourceVersion,
    kind: SnippetKind,
    code: string,
    detail: string
  ): void {
    this.add(snippet(path, content, version, kind, { code, detail }));
  }
}

export function targetVersion(diff: GitDiffInfo): SourceVersion {
  return diff.headCommit
    ? { side: 'head', revision: diff.headCommit }
    : { side: 'worktree', revision: null };
}

export function addFile(
  selection: ContextSelection,
  change: GitFileChange,
  diff: GitDiffInfo,
  previousVersion: boolean
): void {
  if (change.newContent !== undefined)
    selection.file(
      change.path,
      change.newContent,
      targetVersion(diff),
      'file',
      'review-target',
      'Current version of the review target'
    );
  if ((previousVersion || change.type === 'deleted') && change.oldContent !== undefined) {
    selection.file(
      change.path,
      change.oldContent,
      { side: 'base', revision: diff.baseCommit },
      'file',
      'previous-version',
      'Base version selected by policy or required for a deleted file'
    );
  }
}

export function addDiff(
  selection: ContextSelection,
  change: GitFileChange,
  diff: GitDiffInfo,
  previousVersion: boolean
): void {
  const sides: Array<'head' | 'base'> =
    previousVersion || change.type === 'deleted' ? ['head', 'base'] : ['head'];
  for (const side of sides) {
    const content = side === 'base' ? change.oldContent : change.newContent;
    if (content === undefined) continue;
    const ranges = hunkRanges(change.diff, side);
    if (!ranges.length) ranges.push({ startLine: 1, endLine: sourceLines(content).length });
    for (const range of ranges)
      selection.add(
        snippet(
          change.path,
          content,
          side === 'base' ? { side, revision: diff.baseCommit } : targetVersion(diff),
          'diff',
          { code: 'diff-hunk', detail: `Original source lines represented by a ${side} diff hunk` },
          range.startLine,
          range.endLine
        )
      );
  }
}

export function addEvidence(
  selection: ContextSelection,
  path: string,
  content: string,
  version: SourceVersion,
  lines: number[],
  code: string,
  detail: string,
  overrideKind?: SnippetKind
): void {
  const symbols = enclosingSymbols(analyzeSource(path, content), lines);
  for (const symbol of symbols)
    selection.add(
      snippet(
        path,
        content,
        version,
        overrideKind ?? symbol.kind,
        { code, detail },
        symbol.startLine,
        symbol.endLine,
        symbol.name
      )
    );
  const uncovered = lines.filter(
    (line) => !symbols.some((symbol) => symbol.startLine <= line && line <= symbol.endLine)
  );
  const windows: LineRange[] = [];
  for (const line of [...uncovered].sort((a, b) => a - b)) {
    const range = {
      startLine: Math.max(1, line - 3),
      endLine: Math.min(sourceLines(content).length, line + 3),
    };
    const last = windows.at(-1);
    if (last && last.endLine + 1 >= range.startLine)
      last.endLine = Math.max(last.endLine, range.endLine);
    else windows.push(range);
  }
  for (const range of windows)
    selection.add(
      snippet(
        path,
        content,
        version,
        overrideKind ?? 'diff',
        { code, detail },
        range.startLine,
        range.endLine
      )
    );
}

export function contextDocument(
  change: GitFileChange,
  diff: GitDiffInfo,
  policy: ContextPolicyRef,
  selection: ContextSelection,
  diagnostics: string[] = []
): AgentContext {
  return {
    filePath: change.path,
    relativePath: change.path,
    extension: extname(change.path),
    policy: { id: policy.id, version: policy.version },
    snippets: selection.snippets,
    diagnostics,
    changeType: change.type,
    changedLines: change.changedLines,
    additions: change.additions,
    deletions: change.deletions,
    repository: {
      repositoryPath: diff.repositoryPath,
      baseCommit: diff.baseCommit,
      headCommit: diff.headCommit,
      changedFiles: diff.files.map((file) => file.path),
    },
  };
}

export function fileRole(path: string): 'test' | 'config' | 'route' | 'source' {
  if (/(^|\/)(__tests__|tests?)(\/|$)|[.-](test|spec)\.[cm]?[jt]sx?$/.test(path)) return 'test';
  if (/(^|\/)(routes?|routers?)(\/|[.-])|[.-](routes?|routers?)\.[cm]?[jt]sx?$/.test(path))
    return 'route';
  if (
    /^(package\.json|tsconfig[^/]*\.json)$/.test(posix.basename(path)) ||
    /\.config\.[cm]?[jt]s$/.test(path)
  )
    return 'config';
  return 'source';
}
