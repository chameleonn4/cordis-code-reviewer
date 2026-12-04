/** Lines are 1-based and inclusive; every range belongs to an explicit Git side. */
export type ContextSource = {
  path: string;
  startLine: number;
  endLine: number;
  contentHash: string;
} & ({ side: 'base' | 'head'; revision: string } | { side: 'worktree'; revision: null });

export type SnippetKind =
  'diff' | 'file' | 'function' | 'class' | 'caller' | 'dependency' | 'test' | 'config' | 'route';

export interface ContextSnippet {
  id: string;
  kind: SnippetKind;
  source: ContextSource;
  content: string;
  symbol?: string;
  reason: { code: string; detail: string };
}

export interface ContextPolicyRef {
  id: string;
  version: string;
}

export interface ReviewRepository {
  repositoryPath: string;
  baseCommit: string;
  headCommit?: string;
  changedFiles: string[];
}

/** Persisted with each attempt, including failures, without duplicating code. */
export interface ContextTrace {
  policy: string;
  version: string;
  documentHash: string;
  files: string[];
  snippets: Array<Omit<ContextSnippet, 'content'> & { order: number; bytes: number }>;
  diagnostics: string[];
}
