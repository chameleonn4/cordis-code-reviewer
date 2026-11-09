import { Context, Service } from 'cordis';
import { extname } from 'node:path';
import type { AgentContext, ContextLevel, RepositoryContext } from '../../types/agent.js';
import type { GitDiffInfo, GitFileChange } from './git.js';
import type {} from './git.js';

export interface ContextProviderConfig {
  /** 当前实验使用的上下文层级；默认保留完整文件和 diff。 */
  contextLevel?: ContextLevel;
  includeDiff?: boolean;
  includeOldContent?: boolean;
}

declare module 'cordis' {
  interface Context { contextProvider: ContextProvider; }
}

/**
 * 统一构造 PR 文件上下文。
 *
 * Agent、单模型基线和评测 harness 都应从这里取得输入，避免不同实验对象
 * 因为读取了不同的文件、提交或上下文范围而失去可比性。
 */
export class ContextProvider extends Service<ContextProviderConfig> {
  static [Service.provide] = 'contextProvider';
  static inject = ['git'];

  constructor(ctx: Context, config: ContextProviderConfig = {}) {
    super(ctx, {
      contextLevel: 'file',
      includeDiff: true,
      includeOldContent: true,
      ...config,
    });
    if (!['diff', 'file', 'repo'].includes(this.config.contextLevel ?? 'file')) {
      throw new Error(`不支持的上下文层级: ${this.config.contextLevel}`);
    }
  }

  async createFileContext(change: GitFileChange, diff: GitDiffInfo): Promise<AgentContext> {
    const contextLevel = this.config.contextLevel ?? 'file';
    const fileContent = change.newContent ?? change.oldContent ?? '';
    const content = contextLevel === 'diff' ? change.diff : fileContent;
    const relatedFiles = contextLevel === 'repo'
      ? this.ctx.git.getRelatedFiles(
          diff.repositoryPath,
          diff.headCommit ?? diff.baseCommit,
          change.path,
          fileContent,
        )
      : undefined;
    const repositoryContext: RepositoryContext = {
      repositoryPath: diff.repositoryPath,
      baseCommit: diff.baseCommit,
      headCommit: diff.headCommit,
      changedFiles: diff.files.map((file) => file.path),
      contextLevel,
      relatedFiles,
    };

    return {
      filePath: change.path,
      relativePath: change.path,
      content,
      oldContent: contextLevel === 'file' && this.config.includeOldContent ? change.oldContent : undefined,
      extension: extname(change.path),
      lines: fileContent.split('\n').length,
      size: Buffer.byteLength(content, 'utf8'),
      diff: contextLevel === 'diff' || this.config.includeDiff ? change.diff : undefined,
      changeType: change.type,
      changedLines: change.changedLines,
      additions: change.additions,
      deletions: change.deletions,
      contextLevel,
      repositoryContext,
      metadata: {
        source: 'local-git-diff',
        repositoryPath: diff.repositoryPath,
        baseCommit: diff.baseCommit,
        headCommit: diff.headCommit,
        contextLevel,
      },
    };
  }
}

export default ContextProvider;
