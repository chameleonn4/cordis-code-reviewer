import { Context, Service } from 'cordis';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { extname, join, resolve, relative, isAbsolute } from 'node:path';

export interface GitFileChange {
  path: string;
  type: 'added' | 'modified' | 'deleted';
  oldContent?: string;
  newContent?: string;
  diff: string;
  additions: number;
  deletions: number;
  changedLines: number[];
  /** Head-side line numbers immediately anchored to `-` deletions (supports catching deleted-guard defects). */
  deletionAnchorLines?: number[];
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
  // Git subprocesses are synchronous; keep this async API so failures reject the returned promise.
  // eslint-disable-next-line @typescript-eslint/require-await
  async getDiff(base: string, head?: string, repositoryPath = this.repoPath): Promise<GitDiffInfo> {
    const repoPath = resolve(repositoryPath);
    this.assertRevision(base, 'base');
    if (head) this.assertRevision(head, 'head');
    if (!this.isGitRepo(repoPath)) throw new Error(`不是 Git 仓库: ${repoPath}`);

    base = this.resolveCommit(repoPath, base);
    if (head) head = this.resolveCommit(repoPath, head);

    const files = this.readDiffFiles(repoPath, base, head);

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

  private readDiffFiles(repoPath: string, base: string, head?: string): GitFileChange[] {
    const rangeArgs = head ? [base, head] : [base];
    const entries = this.parseNumstat(this.runGitAt(repoPath, ['diff', '--no-renames', '--numstat', '-z', ...rangeArgs, '--']));
    const files: GitFileChange[] = [];
    for (const entry of entries) {
      if (entry.additions === null || entry.deletions === null || !this.isSupportedFile(entry.path)) continue;
      const change = this.readChange(repoPath, entry.path, entry.additions, entry.deletions, base, head);
      if (change) files.push(change);
    }
    return files;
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

  /** Read exactly the requested snapshot, never fall back from head to base. */
  readRepositoryFile(repositoryPath: string, path: string, commit?: string): string | undefined {
    const normalized = this.normalizeRepositoryPath(path);
    if (commit) { this.assertRevision(commit, 'commit'); return this.getFileContent(repositoryPath, normalized, commit); }
    const fullPath = resolve(repositoryPath, normalized);
    if (!existsSync(fullPath)) return undefined;
    const within = relative(realpathSync(repositoryPath), realpathSync(fullPath));
    if (within.startsWith('..') || isAbsolute(within)) throw new Error(`文件位于仓库之外: ${path}`);
    return readFileSync(fullPath, 'utf8');
  }

  /** Batch object reads avoid one Git process per file during reverse-import discovery. */
  readRepositoryFiles(repositoryPath: string, paths: string[], commit?: string): Map<string, string | undefined> {
    const normalized = paths.map((path) => this.normalizeRepositoryPath(path));
    if (!commit) return new Map(normalized.map((path) => [path, this.readRepositoryFile(repositoryPath, path)]));
    this.assertRevision(commit, 'commit');
    const result = new Map<string, string | undefined>();
    for (let offset = 0; offset < normalized.length; offset += 64) {
      const group = normalized.slice(offset, offset + 64);
      const output = execFileSync('git', ['cat-file', '--batch'], {
        cwd: repositoryPath, input: group.map((path) => commit + ':' + path).join('\n') + '\n',
        maxBuffer: 512 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
        env: this.offline ? { ...process.env, GIT_NO_LAZY_FETCH: '1' } : process.env,
      });
      this.decodeObjectBatch(group, output, result);
    }
    return result;
  }

  private decodeObjectBatch(paths: string[], output: Buffer, result: Map<string, string | undefined>): void {
    let offset = 0;
    for (const path of paths) {
      const end = output.indexOf(10, offset);
      const header = output.subarray(offset, end).toString('utf8');
      offset = end + 1;
      if (header.endsWith(' missing')) { result.set(path, undefined); continue; }
      const size = Number(header.split(' ').at(-1));
      result.set(path, output.subarray(offset, offset + size).toString('utf8'));
      offset += size + 1;
    }
  }

  private normalizeRepositoryPath(path: string): string {
    const normalized = path.replace(/\\/g, '/');
    if (isAbsolute(path) || normalized.split('/').some((part) => part === '..') || /[:\0\r\n]/.test(normalized)) {
      throw new Error(`仓库内文件路径无效: ${path}`);
    }
    return normalized;
  }

  listRepositoryFiles(repositoryPath: string, commit?: string): string[] {
    if (commit) this.assertRevision(commit, 'commit');
    const args = commit ? ['ls-tree', '-r', '-z', '--name-only', commit] : ['ls-files', '-c', '-o', '--exclude-standard', '-z'];
    return [...new Set(this.runGitAt(repositoryPath, args).split('\0').filter(Boolean))];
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

  private resolveCommit(repositoryPath: string, revision: string): string {
    try { return this.runGitAt(repositoryPath, ['rev-parse', '--verify', `${revision}^{commit}`]).trim(); }
    catch { throw new Error(`Git 提交引用无效: ${revision}`); }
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

}

export default GitService;
