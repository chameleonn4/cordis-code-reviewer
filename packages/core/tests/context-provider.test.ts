import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GitDiffInfo, GitFileChange } from '../src/plugins/services/git.js';
import { ContextProvider } from '../src/plugins/services/context-provider.js';
import { GitService } from '../src/plugins/services/git.js';

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
}

describe('ContextProvider', () => {
  let repo: string | undefined;
  let otherRepo: string | undefined;
  let ctx: Context | undefined;

  afterEach(async () => {
    await ctx?.stop();
    if (repo) rmSync(repo, { recursive: true, force: true });
    if (otherRepo) rmSync(otherRepo, { recursive: true, force: true });
    ctx = undefined;
    repo = undefined;
    otherRepo = undefined;
  });

  it('builds the same PR and file context contract from a Git diff', async () => {
    const change: GitFileChange = {
      path: 'src/example.ts',
      type: 'modified',
      oldContent: 'const value = 1;\n',
      newContent: 'const value = 2;\n',
      diff: '@@ -1 +1 @@\n-const value = 1;\n+const value = 2;\n',
      additions: 1,
      deletions: 1,
      changedLines: [1],
    };
    const diff: GitDiffInfo = {
      repositoryPath: '/repo',
      baseCommit: 'base-sha',
      headCommit: 'head-sha',
      totalAdditions: 1,
      totalDeletions: 1,
      files: [change],
    };

    ctx = new Context();
    ctx.plugin(GitService, { repoPath: process.cwd() });
    ctx.plugin(ContextProvider);
    await ctx.start();
    const context = await ctx.contextProvider.createFileContext(change, diff);
    expect(context).toMatchObject({
      filePath: 'src/example.ts',
      content: 'const value = 2;\n',
      oldContent: 'const value = 1;\n',
      diff: change.diff,
      changedLines: [1],
      contextLevel: 'file',
      repositoryContext: {
        repositoryPath: '/repo',
        baseCommit: 'base-sha',
        headCommit: 'head-sha',
        changedFiles: ['src/example.ts'],
      },
    });
  });

  it('keeps diff-only context narrow and resolves repo context at the target commit', async () => {
    repo = mkdtempSync(join(tmpdir(), 'cordis-context-'));
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Context Test');
    writeFileSync(join(repo, 'src.ts'), "import { value } from './helper';\nconsole.log(value);\n");
    writeFileSync(join(repo, 'helper.ts'), 'export const value = 1;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    const base = git(repo, 'rev-parse', 'HEAD').trim();
    writeFileSync(join(repo, 'src.ts'), "import { value } from './helper';\nconsole.log(value + 1);\n");
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'head');
    const head = git(repo, 'rev-parse', 'HEAD').trim();

    ctx = new Context();
    ctx.plugin(GitService, { repoPath: repo });
    ctx.plugin(ContextProvider, { contextLevel: 'diff' });
    await ctx.start();
    const diff = await ctx.git.getDiff(base, head);
    const diffContext = await ctx.contextProvider.createFileContext(diff.files[0], diff);
    expect(diffContext.contextLevel).toBe('diff');
    expect(diffContext.content).toContain('+console.log(value + 1);');
    expect(diffContext.content).toBe(diff.files[0].diff);
    expect(diffContext.content).not.toBe("import { value } from './helper';\nconsole.log(value + 1);\n");
    expect(diffContext.oldContent).toBeUndefined();

    await ctx.stop();
    ctx = new Context();
    ctx.plugin(GitService, { repoPath: repo });
    ctx.plugin(ContextProvider, { contextLevel: 'repo' });
    await ctx.start();
    const repoContext = await ctx.contextProvider.createFileContext(diff.files[0], diff);
    expect(repoContext.content).toContain("import { value }");
    expect(repoContext.repositoryContext?.relatedFiles).toEqual([
      { path: 'helper.ts', content: 'export const value = 1;\n' },
    ]);

    otherRepo = mkdtempSync(join(tmpdir(), 'cordis-context-other-'));
    git(otherRepo, 'init', '-q');
    git(otherRepo, 'config', 'user.email', 'test@example.com');
    git(otherRepo, 'config', 'user.name', 'Context Test');
    writeFileSync(join(otherRepo, 'helper.ts'), 'export const value = 9;\n');
    git(otherRepo, 'add', '.');
    git(otherRepo, 'commit', '-qm', 'other repo');
    const otherHead = git(otherRepo, 'rev-parse', 'HEAD').trim();
    writeFileSync(join(otherRepo, 'src.ts'), "import { value } from './helper';\nconsole.log(value + 2);\n");
    git(otherRepo, 'add', '.');
    git(otherRepo, 'commit', '-qm', 'other repo source');
    const otherTarget = git(otherRepo, 'rev-parse', 'HEAD').trim();
    const otherDiff = await ctx.git.getDiff(otherHead, otherTarget, otherRepo);
    const otherContext = await ctx.contextProvider.createFileContext(otherDiff.files[0], otherDiff);
    expect(otherContext.repositoryContext?.repositoryPath).toBe(otherRepo);
    expect(otherContext.repositoryContext?.relatedFiles).toEqual([
      { path: 'helper.ts', content: 'export const value = 9;\n' },
    ]);
    expect(ctx.git.getRelatedFiles(otherRepo, otherTarget, 'src.ts', "import { value } from './helper';"))
      .toEqual([{ path: 'helper.ts', content: 'export const value = 9;\n' }]);
  });
});
