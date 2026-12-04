import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { GitService } from '../src/plugins/services/git.js';

function git(repo: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
}

describe('GitService - 本地 base/head diff', () => {
  let repo: string | undefined;
  let ctx: Context | undefined;

  afterEach(async () => {
    await ctx?.stop();
    if (repo) rmSync(repo, { recursive: true, force: true });
    repo = undefined;
    ctx = undefined;
  });

  it('读取修改文件、内容和新文件变更行号', async () => {
    repo = mkdtempSync(join(tmpdir(), 'cordis-git-'));
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Cordis Test']);
    writeFileSync(join(repo, 'example.ts'), 'const value = 1;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-qm', 'base']);
    const base = git(repo, ['rev-parse', 'HEAD']).trim();

    writeFileSync(join(repo, 'example.ts'), 'const value = 2;\nconsole.log(value);\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-qm', 'head']);
    const head = git(repo, ['rev-parse', 'HEAD']).trim();

    ctx = new Context();
    ctx.plugin(GitService, { repoPath: repo });
    await ctx.start();

    const diff = await ctx.git.getDiff(base, head);
    const symbolic = await ctx.git.getDiff('HEAD~1', 'HEAD');
    expect(symbolic.baseCommit).toBe(base);
    expect(symbolic.headCommit).toBe(head);
    expect(diff.repositoryPath).toBe(repo);
    expect(diff.files).toHaveLength(1);
    expect(diff.totalAdditions).toBe(2);
    expect(diff.totalDeletions).toBe(1);
    expect(diff.files[0].type).toBe('modified');
    expect(diff.files[0].oldContent).toBe('const value = 1;\n');
    expect(diff.files[0].newContent).toBe('const value = 2;\nconsole.log(value);\n');
    expect(diff.files[0].changedLines).toEqual([1, 2]);
  });
});
