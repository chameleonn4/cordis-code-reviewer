import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import type { AgentContext } from '../types/agent.js';
import type { ContextSnippet, ContextSource, ContextTrace, SnippetKind } from '../types/context.js';

export type SourceVersion =
  { side: 'base' | 'head'; revision: string } | { side: 'worktree'; revision: null };
export function sourceLines(content: string): string[] {
  if (!content) return [];
  const lines = content.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export function snippet(
  path: string,
  content: string,
  version: SourceVersion,
  kind: SnippetKind,
  reason: ContextSnippet['reason'],
  startLine = 1,
  endLine = sourceLines(content).length,
  symbol?: string
): ContextSnippet | undefined {
  if (startLine < 1 || endLine < startLine) return undefined;
  const selected = sourceLines(content)
    .slice(startLine - 1, endLine)
    .join('\n');
  const contentHash = createHash('sha256').update(selected).digest('hex');
  const source: ContextSource = { path, startLine, endLine, contentHash, ...version };
  return {
    id: `${kind}:${path}:${source.side}:${startLine}-${endLine}:${contentHash.slice(0, 12)}`,
    kind,
    source,
    content: selected,
    reason,
    ...(symbol ? { symbol } : {}),
  };
}

export function renderContext(context: AgentContext): string {
  const parts = context.snippets.map((item, index) => {
    const lines = item.content
      .split('\n')
      .map((line, offset) => `${item.source.startLine + offset} | ${line}`)
      .join('\n');
    return `[${index + 1}] ${item.id}\nFile: ${item.source.path}\nSource: ${item.source.side} @ ${item.source.revision ?? 'working-tree'}\nLines: ${item.source.startLine}-${item.source.endLine}\nKind: ${item.kind}${item.symbol ? ` (${item.symbol})` : ''}\nReason: ${item.reason.code} — ${item.reason.detail}\nSHA256: ${item.source.contentHash}\n<source>\n${lines}\n</source>`;
  });
  return `File: ${context.relativePath}\nPolicy: ${context.policy.id}@${context.policy.version}\nChange type: ${context.changeType ?? 'unknown'}\nChanged lines: ${context.changedLines?.join(', ') || 'none'}\n${context.diagnostics.length ? `Diagnostics: ${context.diagnostics.join('; ')}\n` : ''}\n${parts.join('\n\n')}`;
}

export function traceContext(context: AgentContext): ContextTrace {
  return {
    policy: context.policy.id,
    version: context.policy.version,
    documentHash: createHash('sha256').update(renderContext(context)).digest('hex'),
    files: [...new Set(context.snippets.map((item) => item.source.path))],
    snippets: context.snippets.map(({ content, ...item }, order) => ({
      ...structuredClone(item),
      order,
      bytes: Buffer.byteLength(content, 'utf8'),
    })),
    diagnostics: [...context.diagnostics],
  };
}

export function targetSnippets(context: AgentContext): ContextSnippet[] {
  return context.snippets.filter(
    (item) =>
      item.source.path === context.relativePath &&
      item.reason.code !== 'file-outline' &&
      (context.changeType === 'deleted' ? item.source.side === 'base' : item.source.side !== 'base')
  );
}

export function targetCode(context: AgentContext): string {
  return targetSnippets(context)
    .map((item) => item.content)
    .join('\n');
}

export function hasTargetEvidence(
  context: AgentContext,
  evidence: string,
  line: number,
  endLine = line,
  lineTolerance = 0,
  minEvidenceChars = 5,
  anywhereInTarget = false,
): boolean {
  const normalized = evidence.replace(/\s+/g, ' ').trim();
  if (normalized.length < minEvidenceChars) return false;
  if (anywhereInTarget) {
    const fullNormalized = targetSnippets(context)
      .map((item) => item.content)
      .join('\n')
      .replace(/\s+/g, ' ');
    return fullNormalized.includes(normalized);
  }
  const tol = Math.max(0, Math.floor(lineTolerance));
  return targetSnippets(context).some((item) => {
    if (line < item.source.startLine || endLine > item.source.endLine) return false;
    const itemLines = item.content.split('\n');
    const winStart = Math.max(item.source.startLine, line - tol) - item.source.startLine;
    const winEnd = Math.min(item.source.endLine, endLine + tol) - item.source.startLine + 1;
    return itemLines.slice(winStart, winEnd).join('\n').replace(/\s+/g, ' ').includes(normalized);
  });
}

/** Explicit source document for direct Agent calls without Git/Harness orchestration. */
export function createSourceDocument(path: string, content: string): AgentContext {
  const item = snippet(path, content, { side: 'worktree', revision: null }, 'file', {
    code: 'provided-source',
    detail: 'Source supplied directly by the caller',
  });
  return {
    filePath: path,
    relativePath: path,
    extension: extname(path),
    policy: { id: 'file', version: '1.0.0' },
    snippets: item ? [item] : [],
    diagnostics: [],
  };
}
