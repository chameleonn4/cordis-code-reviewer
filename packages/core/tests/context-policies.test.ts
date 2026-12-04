import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { GitService } from '../src/plugins/services/git.js';
import { installHarness } from './helpers/harness.js';
import { renderContext, traceContext } from '../src/context/document.js';

describe('Replaceable context policies over local PRs', () => {
  let ctx: Context;
  let repo: string;
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  function write(path: string, content: string) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  async function setup() {
    repo = mkdtempSync(join(tmpdir(), 'context-policies-'));
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    git('config', 'user.email', 'context@example.invalid');
    git('config', 'user.name', 'Context Policy Test');
    write(
      'src/calc.ts',
      "import { limit } from './limit';\nexport function calc(value: number) {\n  return value + limit;\n}\n\nexport function unrelated() { return 42; }\n"
    );
    write('src/limit.ts', 'export const limit = 10;\n');
    write('src/文字.ts', '// 中文来源\n');
    write(
      'src/caller.ts',
      "import { calc as compute } from './calc';\nexport function caller() {\n  return compute(1);\n}\nexport function unused() { return 0; }\n"
    );
    write('src/calc.test.ts', "import { calc } from './calc';\nconsole.log(calc(1));\n");
    write(
      'src/routes/main.ts',
      "import { calc } from '../calc';\nexport const route = () => calc(2);\n"
    );
    write('tsconfig.json', '{"compilerOptions":{"strict":true}}\n');
    write('unrelated.test.ts', 'console.log(99);\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    write(
      'src/calc.ts',
      "import { limit } from './limit';\nexport function calc(value: number) {\n  return value - limit;\n}\n\nexport function unrelated() { return 42; }\n"
    );
    git('add', '.');
    git('commit', '-qm', 'head');
    const head = git('rev-parse', 'HEAD');
    ctx = new Context();
    ctx.plugin(GitService, { repoPath: repo });
    installHarness(ctx);
    await ctx.start();
    return ctx.git.getDiff(base, head);
  }
  afterEach(async () => {
    await ctx?.stop();
    if (repo) rmSync(repo, { recursive: true, force: true });
  });
  async function build(id: string, diff: Awaited<ReturnType<typeof setup>>, config = {}) {
    ctx.harnessRuntime.config.spec.context = { id, version: '1.0.0', config };
    const run = await ctx.contextProvider.bindReview();
    try {
      return await run.createFileContext(diff.files[0], diff);
    } finally {
      run.release();
    }
  }

  it('selects four distinct policies and rejects the removed configuration', async () => {
    const diff = await setup();
    expect(
      ctx.harnessRegistry
        .list()
        .map((item) => item.id)
        .sort()
    ).toEqual(['diff-only', 'evidence-first', 'file', 'related-file']);
    const file = await build('file', diff);
    expect(file.snippets).toHaveLength(1);
    expect(file.snippets[0]).toMatchObject({
      kind: 'file',
      source: { path: 'src/calc.ts', side: 'head', revision: diff.headCommit, startLine: 1 },
    });
    expect(file.snippets[0].content).toContain('unrelated');
    expect(file).not.toHaveProperty('content');
    expect(file).not.toHaveProperty('contextLevel');
    const previous = await build('file', diff, { previousVersion: true });
    expect(previous.snippets.map((item) => item.source.side)).toEqual(['head', 'base']);
    await expect(build('file', diff, { contextLevel: 'file' })).rejects.toThrow('contextLevel');
    await expect(build('git-context', diff)).rejects.toThrow('git-context');
  });

  it('preserves hunk coordinates and keeps previous code only when requested', async () => {
    const diff = await setup();
    const context = await build('diff-only', diff);
    expect(context.snippets.every((item) => item.kind === 'diff')).toBe(true);
    expect(context.snippets.map((item) => item.source.side)).toEqual(['head', 'base']);
    expect(context.snippets[0].content).toContain('return value - limit;');
    expect(context.snippets[1].content).toContain('return value + limit;');
    expect(renderContext(context)).toContain('3 |   return value - limit;');
  });

  it('selects dependencies, callers, tests, config and routes deterministically', async () => {
    const diff = await setup();
    const related = await build('related-file', diff);
    const paths = related.snippets.map((item) => item.source.path);
    expect(paths).toEqual([
      'src/calc.ts',
      'src/limit.ts',
      'src/caller.ts',
      'src/calc.test.ts',
      'tsconfig.json',
      'src/routes/main.ts',
    ]);
    const evidence = await build('evidence-first', diff);
    expect(evidence.snippets[0]).toMatchObject({
      kind: 'function',
      symbol: 'calc',
      source: { startLine: 2, endLine: 4 },
    });
    expect(evidence.snippets[0].content).not.toContain('unrelated');
    expect(evidence.snippets.find((item) => item.kind === 'caller')?.content).not.toContain(
      'unused'
    );
    expect(evidence).toEqual(await build('evidence-first', diff));
    const narrow = await build('evidence-first', diff, {
      tests: false,
      configs: false,
      routes: false,
    });
    expect(narrow.snippets.some((item) => ['test', 'config', 'route'].includes(item.kind))).toBe(
      false
    );
    expect(narrow.snippets.some((item) => item.source.path.endsWith('test.ts'))).toBe(false);
    expect(paths).not.toContain('unrelated.test.ts');
  });

  it('traces every selected segment back to the requested commit and content hash', async () => {
    const diff = await setup();
    write('src/limit.ts', 'export const limit = 999;\n');
    const context = await build('evidence-first', diff, { previousVersion: true });
    const batch = ctx.git.readRepositoryFiles(
      repo,
      ['src/calc.ts', 'src/limit.ts', 'missing.ts'],
      diff.headCommit
    );
    expect(batch.get('src/calc.ts')).toBe(diff.files[0].newContent);
    expect(batch.get('src/limit.ts')).toBe('export const limit = 10;\n');
    expect(batch.get('missing.ts')).toBeUndefined();
    const multiple = ctx.git.readRepositoryFiles(
      repo,
      [...Array.from({ length: 64 }, () => 'src/calc.ts'), 'src/文字.ts'],
      diff.headCommit
    );
    expect(multiple.get('src/文字.ts')).toBe('// 中文来源\n');
    expect(ctx.git.readRepositoryFiles(repo, [], diff.headCommit).size).toBe(0);
    expect(() => ctx.git.readRepositoryFiles(repo, ['../outside.ts'], diff.headCommit)).toThrow(
      '路径无效'
    );
    const trace = traceContext(context);
    expect(trace.snippets).toHaveLength(context.snippets.length);
    expect(trace.files).toContain('src/calc.ts');
    expect(trace.policy).toBe('evidence-first');
    for (const snippet of context.snippets) {
      const source = execFileSync(
        'git',
        ['show', `${snippet.source.revision}:${snippet.source.path}`],
        { cwd: repo, encoding: 'utf8' }
      );
      expect(
        source
          .split('\n')
          .slice(snippet.source.startLine - 1, snippet.source.endLine)
          .join('\n')
      ).toBe(snippet.content);
      expect(snippet.source.contentHash).toBe(
        createHash('sha256').update(snippet.content).digest('hex')
      );
      expect(snippet.reason.detail.length).toBeGreaterThan(0);
      expect(renderContext(context)).toContain(snippet.id);
    }
    expect(context.snippets.some((item) => item.content.includes('999'))).toBe(false);
  });

  it('reads working-tree evidence from the working tree and marks it without a commit', async () => {
    const diff = await setup();
    write('src/calc.ts', "import { limit } from './limit';\nexport const value = limit;\n");
    write('src/limit.ts', 'export const limit = 999;\n');
    const working = await ctx.git.getDiff(diff.headCommit!);
    const context = await build('related-file', working);
    expect(ctx.git.readRepositoryFiles(repo, ['src/limit.ts']).get('src/limit.ts')).toBe(
      'export const limit = 999;\n'
    );
    expect(context.snippets.find((item) => item.source.path === 'src/limit.ts')).toMatchObject({
      source: { side: 'worktree', revision: null },
      content: 'export const limit = 999;',
    });
  });

  it('selects class declarations and local callers without including unrelated functions', async () => {
    const diff = await setup();
    write(
      'src/calc.ts',
      'export class Calculator {\n  value = 2;\n}\nexport function calc() { return 1; }\nexport function localCaller() { return calc(); }\nexport function unused() { return 99; }\n'
    );
    git('add', '.');
    git('commit', '-qm', 'class base');
    const base = git('rev-parse', 'HEAD');
    write(
      'src/calc.ts',
      'export class Calculator {\n  value = 3;\n}\nexport function calc() { return 2; }\nexport function localCaller() { return calc(); }\nexport function unused() { return 99; }\n'
    );
    git('add', '.');
    git('commit', '-qm', 'class head');
    const local = await ctx.git.getDiff(base, git('rev-parse', 'HEAD'));
    const context = await build('evidence-first', local);
    expect(
      context.snippets.some((item) => item.kind === 'class' && item.symbol === 'Calculator')
    ).toBe(true);
    expect(
      context.snippets.some((item) => item.kind === 'caller' && item.symbol === 'localCaller')
    ).toBe(true);
    expect(
      context.snippets
        .filter((item) => item.source.path === 'src/calc.ts')
        .some((item) => item.content.includes('unused'))
    ).toBe(false);
    expect(diff.headCommit).toBeDefined();
  });

  it('keeps diff ranges narrow, including a deletion-only hunk and non-TS fallback', async () => {
    await setup();
    const before = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join('\n') + '\n';
    const after = before.replace('line 21\n', '');
    write('sample.py', before);
    git('add', '.');
    git('commit', '-qm', 'python base');
    const base = git('rev-parse', 'HEAD');
    write('sample.py', after);
    git('add', '.');
    git('commit', '-qm', 'python deletion');
    const diff = await ctx.git.getDiff(base, git('rev-parse', 'HEAD'));
    const narrow = await build('diff-only', diff);
    expect(narrow.snippets.map((item) => [item.source.startLine, item.source.endLine])).toEqual([
      [18, 23],
      [18, 24],
    ]);
    expect(narrow.snippets[0].content).not.toContain('line 1\n');
    expect(narrow.snippets[1].content).toContain('line 21');
    const evidence = await build('evidence-first', diff);
    expect(evidence.diagnostics.join('\n')).toContain('symbol-analysis-unavailable');
    expect(evidence.snippets[0].source.startLine).toBeGreaterThan(1);
    git('rm', 'sample.py');
    git('commit', '-qm', 'delete file');
    const deletion = await ctx.git.getDiff(diff.headCommit!, git('rev-parse', 'HEAD'));
    for (const id of ['file', 'diff-only', 'related-file', 'evidence-first']) {
      const context = await build(id, deletion);
      expect(
        context.snippets
          .filter((item) => item.source.path === 'sample.py')
          .every((item) => item.source.side === 'base')
      ).toBe(true);
      expect(context.snippets[0].content).toContain('line 1');
    }
  });
});
