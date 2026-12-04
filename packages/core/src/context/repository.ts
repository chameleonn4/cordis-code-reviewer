import { posix } from 'node:path';
import type { GitDiffInfo, GitService } from '../plugins/services/git.js';
import { analyzeSource, type SourceAnalysis } from './symbols.js';
import type { SourceVersion } from './document.js';

/** Per-build cache: no mutable repository state is shared between concurrent PRs. */
export class ContextRepository {
  readonly version: SourceVersion;
  readonly diagnostics: string[] = [];
  private readonly content = new Map<string, string | undefined>();
  private readonly analyses = new Map<string, SourceAnalysis>();
  private paths?: string[];
  constructor(
    private git: GitService,
    private diff: GitDiffInfo
  ) {
    this.version = diff.headCommit
      ? { side: 'head', revision: diff.headCommit }
      : { side: 'worktree', revision: null };
  }
  files(): string[] {
    return (this.paths ??= this.git
      .listRepositoryFiles(this.diff.repositoryPath, this.diff.headCommit)
      .sort());
  }
  read(path: string): string | undefined {
    if (!this.content.has(path)) {
      const value = this.git.readRepositoryFile(
        this.diff.repositoryPath,
        path,
        this.diff.headCommit
      );
      this.content.set(path, value);
      if (value === undefined) this.diagnostics.push(`unreadable-file: ${path}`);
    }
    return this.content.get(path);
  }
  prepareSources(): void {
    const paths = this.files().filter(
      (path) => /\.[cm]?[jt]sx?$/.test(path) && !this.content.has(path)
    );
    for (const [path, content] of this.git.readRepositoryFiles(
      this.diff.repositoryPath,
      paths,
      this.diff.headCommit
    )) {
      this.content.set(path, content);
      if (content === undefined) this.diagnostics.push(`unreadable-file: ${path}`);
    }
  }
  analyze(path: string, content: string): SourceAnalysis {
    let result = this.analyses.get(path);
    if (!result) {
      result = analyzeSource(path, content);
      this.analyses.set(path, result);
    }
    return result;
  }
  resolveImport(from: string, specifier: string): string | undefined {
    if (!specifier.startsWith('.')) return undefined;
    const base = posix.normalize(posix.join(posix.dirname(from), specifier));
    if (base.startsWith('../')) return undefined;
    const stems = [base, base.replace(/\.[cm]?jsx?$/, '')];
    const extensions = [
      '',
      '.ts',
      '.tsx',
      '.mts',
      '.cts',
      '.js',
      '.jsx',
      '.mjs',
      '.cjs',
      '/index.ts',
      '/index.tsx',
      '/index.js',
    ];
    return stems
      .flatMap((stem) => extensions.map((ext) => stem + ext))
      .find((path) => this.files().includes(path));
  }
}
