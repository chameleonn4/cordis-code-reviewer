import { Context, Service } from 'cordis';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { extname, dirname, join, resolve, posix } from 'node:path';

export interface GitFileChange {
  path: string;
  type: 'added' | 'modified' | 'deleted';
  oldContent?: string;
  newContent?: string;
  diff: string;
  additions: number;
  deletions: number;
  changedLines: number[];
}

export interface GitDiffInfo {
  repositoryPath: string;
  files: GitFileChange[];
  totalAdditions: number;
  totalDeletions: number;
  baseCommit: string;
  headCommit?: string;
}

export interface GitServiceConfig {
  repoPath?: string;
  maxFileSize?: number;
  extensions?: string[];
  offline?: boolean;
}

export interface RelatedRepositoryFile {
  path: string;
  content: string;
}

declare module 'cordis' {
  interface Context { git: GitService; }
}

const DEFAULT_EXTENSIONS = new Set([
  '.js', '.ts', '.jsx', '.tsx', '.mjs', '.cjs', '.vue', '.py', '.java',
  '.go', '.rs', '.c', '.cpp', '.h', '.hpp', '.php', '.cs',
]);

/** 本地 Git 仓库数据源。所有 Git 参数通过 argv 传递，不拼接 shell 命令。 */
export class GitService extends Service<GitServiceConfig> {
  static [Service.provide] = 'git';

  private readonly repoPath: string;
  private readonly maxFileSize: number;
  private readonly extensions: Set<string>;
  private readonly offline: boolean;

  constructor(ctx: Context, config: GitServiceConfig = {}) {
    super(ctx, config);
    this.repoPath = resolve(config.repoPath ?? process.env.CORDIS_REVIEW_REPO ?? process.cwd());
    this.maxFileSize = config.maxFileSize ?? 1024 * 1024;
    this.offline = config.offline ?? process.env.CORDIS_GIT_OFFLINE === '1';
    this.extensions = new Set((config.extensions ?? [...DEFAULT_EXTENSIONS]).map((extension) =>
      extension.startsWith('.') ? extension.toLowerCase() : `.${extension.toLowerCase()}`
    ));
    ctx.logger('git').info('Git服务已初始化', {
      repoPath: this.repoPath,
      maxFileSize: `${(this.maxFileSize / 1024).toFixed(0)}KB`,
    });
    if (!this.isGitRepo()) ctx.logger('git').warn('当前目录不是 Git 仓库');
  }

  get repositoryPath(): string { return this.repoPath; }

  isSupportedFile(filePath: string): boolean {
    return this.extensions.has(extname(filePath).toLowerCase());
  }

  isGitRepo(repositoryPath = this.repoPath): boolean {
    try { this.runGitAt(repositoryPath, ['rev-parse', '--git-dir']); return true; } catch { return false; }
  }

  /** 获取 base 与 head；repositoryPath 允许同一 Service 顺序审查多个仓库。 */
  async getDiff(base: string, head?: string, repositoryPath = this.repoPath): Promise<GitDiffInfo> {
    const repoPath = resolve(repositoryPath);
    this.assertRevision(base, 'base');
    if (head) this.assertRevision(head, 'head');
    if (!this.isGitRepo(repoPath)) throw new Error(`不是 Git 仓库: ${repoPath}`);

    const rangeArgs = head ? [base, head] : [base];
    const numstat = this.runGitAt(repoPath, ['diff', '--no-renames', '--numstat', '-z', ...rangeArgs, '--']);
    const entries = this.parseNumstat(numstat);
    const files: GitFileChange[] = [];
    for (const entry of entries) {
      if (entry.additions === null || entry.deletions === null) continue;
      if (!this.isSupportedFile(entry.path)) continue;
      const change = this.readChange(repoPath, entry.path, entry.additions, entry.deletions, base, head);
      if (change) files.push(change);
    }

    const result: GitDiffInfo = {
      repositoryPath: repoPath,
      files,
      totalAdditions: files.reduce((sum, file) => sum + file.additions, 0),
      totalDeletions: files.reduce((sum, file) => sum + file.deletions, 0),
      baseCommit: base,
      headCommit: head,
    };
    this.ctx.logger('git').info('Git diff 解析完成', {
      fileCount: files.length,
      additions: result.totalAdditions,
      deletions: result.totalDeletions,
      base,
      head: head ?? '工作区',
    });
    return result;
  }

  /** Resolve bounded, directly imported source files at the requested commit. */
  getRelatedFiles(
    repositoryPath: string,
    commit: string,
    changedPath: string,
    content: string,
    options: { maxFiles?: number; maxTotalBytes?: number } = {},
  ): RelatedRepositoryFile[] {
    const repoPath = resolve(repositoryPath);
    const isBare = this.runGitAt(repoPath, ['rev-parse', '--is-bare-repository']).trim() === 'true';
    const root = isBare ? repoPath : this.runGitAt(repoPath, ['rev-parse', '--show-toplevel']).trim();
    const normalizedPath = posix.normalize(changedPath.replace(/\\/g, '/'));
    if (normalizedPath.startsWith('../') || normalizedPath === '..' || normalizedPath.startsWith('/')) {
      throw new Error(`仓库内文件路径无效: ${changedPath}`);
    }
    this.runGitAt(root, ['cat-file', '-e', `${commit}^{commit}`]);
    const paths = this.resolveImportPaths(normalizedPath, content).filter((path) => {
      try {
        this.runGitAt(root, ['cat-file', '-e', `${commit}:${path}`]);
        return true;
      } catch {
        return false;
      }
    });
    const maxFiles = options.maxFiles ?? 8;
    const maxTotalBytes = options.maxTotalBytes ?? 64 * 1024;
    const related: RelatedRepositoryFile[] = [];
    let totalBytes = 0;
    for (const path of [...new Set(paths)].sort()) {
      if (related.length >= maxFiles) break;
      try {
        const value = this.runGitAt(root, ['show', `${commit}:${path}`]);
        const size = Buffer.byteLength(value, 'utf8');
        if (size > maxTotalBytes || totalBytes + size > maxTotalBytes) continue;
        related.push({ path, content: value });
        totalBytes += size;
      } catch {
        // Ignore binary, missing, or unreadable referenced files.
      }
    }
    return related;
  }

  private parseNumstat(output: string): Array<{ additions: number | null; deletions: number | null; path: string }> {
    const tokens = output.split('\0').filter(Boolean);
    const entries: Array<{ additions: number | null; deletions: number | null; path: string }> = [];
    for (const token of tokens) {
      const [additions, deletions, path] = token.split('\t');
      if (!path) continue;
      entries.push({
        additions: additions === '-' ? null : Number.parseInt(additions, 10),
        deletions: deletions === '-' ? null : Number.parseInt(deletions, 10),
        path,
      });
    }
    return entries;
  }

  private readChange(repositoryPath: string, path: string, additions: number, deletions: number, base: string, head?: string): GitFileChange | null {
    const type = this.getChangeType(repositoryPath, path, base, head);
    const diff = this.runGitAt(repositoryPath, ['diff', '--no-renames', ...(head ? [base, head] : [base]), '--', path]);
    const oldContent = type === 'added' ? undefined : this.getFileContent(repositoryPath, path, base);
    const newContent = type === 'deleted' ? undefined : this.getFileContent(repositoryPath, path, head);
    const content = newContent ?? oldContent ?? '';
    if (Buffer.byteLength(content, 'utf8') > this.maxFileSize) {
      this.ctx.logger('git').warn('文件过大，跳过', { path, size: Buffer.byteLength(content, 'utf8') });
      return null;
    }
    return { path, type, oldContent, newContent, diff, additions, deletions, changedLines: this.parseChangedLines(diff) };
  }

  private getChangeType(repositoryPath: string, path: string, base: string, head?: string): GitFileChange['type'] {
    const baseExists = this.fileExistsAtCommit(repositoryPath, path, base);
    const headExists = head ? this.fileExistsAtCommit(repositoryPath, path, head) : existsSync(join(repositoryPath, path));
    if (!baseExists && headExists) return 'added';
    if (baseExists && !headExists) return 'deleted';
    return 'modified';
  }

  private fileExistsAtCommit(repositoryPath: string, path: string, commit: string): boolean {
    try { this.runGitAt(repositoryPath, ['cat-file', '-e', `${commit}:${path}`]); return true; } catch { return false; }
  }

  private getFileContent(repositoryPath: string, path: string, commit?: string): string | undefined {
    try {
      if (!commit) {
        const fullPath = join(repositoryPath, path);
        return existsSync(fullPath) ? readFileSync(fullPath, 'utf8') : undefined;
      }
      return this.runGitAt(repositoryPath, ['show', `${commit}:${path}`]);
    } catch { return undefined; }
  }

  private parseChangedLines(diff: string): number[] {
    const changed = new Set<number>();
    let newLine = 0;
    for (const line of diff.split('\n')) {
      const header = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
      if (header) { newLine = Number.parseInt(header[1], 10); continue; }
      if (line.startsWith('+++')) continue;
      if (line.startsWith('+')) changed.add(newLine++);
      else if (!line.startsWith('-') && newLine > 0) newLine++;
    }
    return [...changed];
  }

  getCurrentBranch(): string {
    try { return this.runGit(['rev-parse', '--abbrev-ref', 'HEAD']).trim(); } catch { return 'unknown'; }
  }

  getLastCommit(): { hash: string; message: string; author: string } | null {
    try {
      return {
        hash: this.runGit(['rev-parse', 'HEAD']).trim(),
        message: this.runGit(['log', '-1', '--pretty=%B']).trim(),
        author: this.runGit(['log', '-1', '--pretty=%an']).trim(),
      };
    } catch { return null; }
  }

  private assertRevision(revision: string, label: string): void {
    if (!revision || revision.startsWith('-') || /[\0\r\n]/.test(revision)) throw new Error(`${label} 提交引用无效`);
  }

  private runGit(args: string[]): string {
    return execFileSync('git', args, {
      cwd: this.repoPath,
      encoding: 'utf8',
      maxBuffer: this.maxFileSize * 4,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: this.offline ? { ...process.env, GIT_NO_LAZY_FETCH: '1' } : process.env,
    });
  }

  private runGitAt(repositoryPath: string, args: string[]): string {
    return execFileSync('git', args, {
      cwd: repositoryPath,
      encoding: 'utf8',
      maxBuffer: this.maxFileSize * 16,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: this.offline ? { ...process.env, GIT_NO_LAZY_FETCH: '1' } : process.env,
    });
  }

  private resolveImportPaths(changedPath: string, content: string): string[] {
    const references = new Set<string>();
    const extension = extname(changedPath).toLowerCase();
    const patterns = [
      /(?:from\s*|import\s*\(|require\s*\()\s*['"]([^'"]+)['"]/g,
      /#include\s*["<]([^">]+)[">]/g,
    ];
    for (const pattern of patterns) {
      for (const match of content.matchAll(pattern)) references.add(match[1]);
    }
    if (extension === '.java') {
      for (const match of content.matchAll(/^\s*import\s+(?:static\s+)?([\w.]+);/gm)) {
        references.add(`${match[1].replace(/\./g, '/')}.java`);
      }
    }
    const results: string[] = [];
    const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.java', '.go', '.rs', '.h', '.hpp', '.c', '.cpp', '.cs', '.php'];
    for (const reference of references) {
      if (reference.startsWith('.') || reference.startsWith('/')) {
        const base = posix.normalize(posix.join(dirname(changedPath), reference));
        if (base.startsWith('../') || base === '..' || base.startsWith('/')) continue;
        results.push(base);
        if (!extname(base)) {
          results.push(...extensions.map((extensionName) => `${base}${extensionName}`));
          results.push(...extensions.map((extensionName) => posix.join(base, `index${extensionName}`)));
        }
      } else if (reference.includes('/') && !reference.startsWith('http')) {
        results.push(posix.normalize(reference));
      }
    }
    return results;
  }
}

export default GitService;
