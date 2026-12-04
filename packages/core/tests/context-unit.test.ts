import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { GitService, type GitDiffInfo } from '../src/plugins/services/git.js';
import { installHarness } from './helpers/harness.js';
import {
  createSourceDocument,
  hasTargetEvidence,
  renderContext,
  snippet,
  targetCode,
  traceContext,
} from '../src/context/document.js';
import { analyzeSource, enclosingSymbols } from '../src/context/symbols.js';
import { ContextRepository } from '../src/context/repository.js';

describe('Source selection contracts', () => {
  let ctx: Context;
  let files: Record<string, string>;
  let diff: GitDiffInfo;
  beforeEach(async () => {
    ctx = new Context();
    ctx.plugin(GitService);
    installHarness(ctx);
    await ctx.start();
    files = {
      'src/calc.ts':
        "import { limit } from './limit.js';\nexport function calc() {\n  return limit;\n}\nexport function other() { return 7; }",
      'src/limit.ts': 'export const limit = 2;',
      'src/user.ts': "import { calc } from './calc';\nexport function user() { return calc(); }",
      'src/calc.test.ts': "import './calc';\nconsole.log(2);",
      'src/routes/main.ts': "import './calc';",
      'package.json': '{}',
    };
    vi.spyOn(ctx.git, 'listRepositoryFiles').mockImplementation(() => Object.keys(files));
    vi.spyOn(ctx.git, 'readRepositoryFile').mockImplementation((_repo, path) => files[path]);
    vi.spyOn(ctx.git, 'readRepositoryFiles').mockImplementation(
      (repo, paths, commit) =>
        new Map(paths.map((path) => [path, ctx.git.readRepositoryFile(repo, path, commit)]))
    );
    diff = {
      repositoryPath: '/repo',
      baseCommit: 'base',
      headCommit: 'head',
      totalAdditions: 1,
      totalDeletions: 1,
      files: [
        {
          path: 'src/calc.ts',
          type: 'modified',
          newContent: files['src/calc.ts'],
          oldContent: files['src/calc.ts'].replace('return limit;', 'return 0;'),
          diff: '@@ -3 +3 @@\n-return 0;\n+return limit;',
          changedLines: [3],
          additions: 1,
          deletions: 1,
        },
      ],
    };
  });
  afterEach(async () => {
    await ctx.stop();
    vi.restoreAllMocks();
  });
  async function build(id: string, config: Record<string, unknown> = {}) {
    ctx.harnessRuntime.config.spec.context = { id, version: '1.0.0', config };
    const run = await ctx.contextProvider.bindReview();
    try {
      return await run.createFileContext(diff.files[0], diff);
    } finally {
      run.release();
    }
  }

  it('honors each independent inclusion option and keeps selection reasons in the rendered prompt', async () => {
    files['src/routes/main.ts'] =
      "import { calc } from '../calc';\nexport const route = () => calc();";
    const complete = await build('evidence-first', { previousVersion: true });
    expect(complete.snippets.map((item) => item.source.path)).toEqual([
      'src/calc.ts',
      'src/calc.ts',
      'src/limit.ts',
      'src/user.ts',
      'src/calc.test.ts',
      'package.json',
      'src/routes/main.ts',
    ]);
    for (const [option, path] of Object.entries({
      dependencies: 'src/limit.ts',
      callers: 'src/user.ts',
      tests: 'src/calc.test.ts',
      configs: 'package.json',
      routes: 'src/routes/main.ts',
    })) {
      const narrow = await build('evidence-first', { [option]: false });
      expect(narrow.snippets.some((item) => item.source.path === path)).toBe(false);
    }
    const body = renderContext(complete);
    expect(body).toContain('Policy: evidence-first@1.0.0');
    expect(body).toContain('directly imports ./limit.js');
    expect(body).toContain('Base-side evidence');
    expect(Object.isFrozen(complete.snippets[0].source)).toBe(true);
    expect(complete.policy).toEqual({ id: 'evidence-first', version: '1.0.0' });
    expect(complete.diagnostics.some((item) => item.startsWith('unreadable-file:'))).toBe(false);
  });

  it('keeps already-read source stable when preparing the remaining repository files', () => {
    const repository = new ContextRepository(ctx.git, diff);
    const first = repository.read('src/limit.ts');
    expect(repository.diagnostics).toEqual([]);
    files['src/limit.ts'] = 'export const limit = 999;';
    repository.prepareSources();
    expect(repository.read('src/limit.ts')).toBe(first);
    expect(repository.diagnostics).toEqual([]);
  });

  it('resolves namespace and default callers, but excludes calls to unrelated imported symbols', async () => {
    files['src/user.ts'] =
      "import * as api from './calc';\nexport function user() { return api.calc(); }\nexport function skip() { return api.other(); }";
    files['src/default.ts'] =
      "import compute from './calc';\nexport function useDefault() { return compute(); }";
    files['src/unrelated.ts'] =
      "import { other } from './calc';\nexport function ignore() { return other(); }";
    const context = await build('evidence-first');
    expect(context.snippets.find((item) => item.source.path === 'src/user.ts')?.content).toBe(
      'export function user() { return api.calc(); }'
    );
    expect(context.snippets.some((item) => item.source.path === 'src/default.ts')).toBe(true);
    expect(context.snippets.some((item) => item.source.path === 'src/unrelated.ts')).toBe(false);
  });

  it('does not leak disabled supporting roles through imports or reverse callers', async () => {
    files['src/calc.ts'] =
      "import './calc.test';\nimport './routes/main';\nimport '../package.json';\nexport function calc() { return 2; }";
    Object.assign(diff.files[0], {
      newContent: files['src/calc.ts'],
      changedLines: [4],
      diff: '@@ -4 +4 @@\n-old\n+new',
    });
    const context = await build('related-file', {
      tests: false,
      routes: false,
      configs: false,
      callers: false,
    });
    expect(context.snippets.map((item) => item.source.path)).toEqual(['src/calc.ts']);
    const dependencies = await build('related-file', { callers: false });
    expect(dependencies.snippets.some((item) => item.kind === 'test')).toBe(true);
    expect(dependencies.snippets.some((item) => item.kind === 'route')).toBe(true);
    expect(dependencies.snippets.some((item) => item.kind === 'config')).toBe(true);
  });

  it('handles index imports, missing or out-of-repository imports, scoped config, and matching test names', async () => {
    files['src/calc.ts'] =
      "import './helpers';\nimport './missing';\nimport '../../../outside';\nimport 'external';\nimport './calc';\nexport function calc() { return 2; }";
    files['src/helpers/index.ts'] = 'export const value = 1;';
    files['src/calc.spec.ts'] = 'console.log(2);';
    files['src/__tests__/calc.test.ts'] = 'console.log(3);';
    files['other/calc.spec.ts'] = 'console.log(4);';
    files['src/tsconfig.json'] = '{}';
    files['other/tsconfig.json'] = '{}';
    files['image.png'] = 'binary';
    Object.assign(diff.files[0], { newContent: files['src/calc.ts'], changedLines: [6] });
    const context = await build('related-file');
    const paths = context.snippets.map((item) => item.source.path);
    expect(paths).toContain('src/helpers/index.ts');
    expect(paths).toContain('src/calc.spec.ts');
    expect(paths).toContain('src/__tests__/calc.test.ts');
    expect(paths).toContain('src/tsconfig.json');
    expect(paths).not.toContain('other/tsconfig.json');
    expect(paths).not.toContain('other/calc.spec.ts');
    expect(paths).not.toContain('image.png');
    expect(context.snippets.filter((item) => item.source.path === 'src/calc.ts')).toHaveLength(1);
  });

  it('labels unreadable files and preserves deleted-file source evidence at base', async () => {
    vi.spyOn(ctx.git, 'readRepositoryFile').mockImplementation((_repo, path) =>
      path === 'src/limit.ts' ? undefined : files[path]
    );
    const context = await build('evidence-first');
    expect(context.diagnostics).toContain('unreadable-file: src/limit.ts');
    Object.assign(diff.files[0], {
      type: 'deleted',
      newContent: undefined,
      changedLines: [],
      diff: '@@ -1,5 +0,0 @@',
    });
    for (const id of ['file', 'diff-only', 'evidence-first']) {
      const deleted = await build(id);
      expect(targetCode(deleted)).toContain('return 0;');
      expect(hasTargetEvidence(deleted, 'return 0;', 3)).toBe(true);
      expect(
        deleted.snippets
          .filter((item) => item.source.path === 'src/calc.ts')
          .every((item) => item.source.side === 'base')
      ).toBe(true);
    }
  });

  it('keeps empty source empty and preserves precise provenance for manually supplied ranges', () => {
    const empty = createSourceDocument('empty.ts', '');
    expect(empty.snippets).toEqual([]);
    expect(targetCode(empty)).toBe('');
    const context = createSourceDocument('sample.ts', 'alpha\nbeta\n');
    expect(context.snippets[0].source.endLine).toBe(2);
    expect(context.snippets[0].content).toBe('alpha\nbeta');
    expect(renderContext(context)).toContain('Source: worktree @ working-tree');
    expect(hasTargetEvidence(context, 'alpha', 1)).toBe(true);
    expect(hasTargetEvidence(context, 'alpha', 0)).toBe(false);
    expect(hasTargetEvidence(context, 'beta', 2)).toBe(false);
    const selected = snippet(
      'sample.ts',
      'alpha\nbeta\ngamma',
      { side: 'head', revision: 'sha' },
      'function',
      { code: 'test-source', detail: 'Explicit caller range' },
      2,
      3,
      'example'
    );
    context.snippets = [selected!];
    expect(hasTargetEvidence(context, 'gamma', 3)).toBe(true);
    expect(traceContext(context).snippets[0]).toMatchObject({
      order: 0,
      bytes: 10,
      symbol: 'example',
      source: { startLine: 2, endLine: 3 },
    });
    expect(
      snippet(
        'sample.ts',
        'alpha',
        { side: 'worktree', revision: null },
        'file',
        { code: 'none', detail: 'Invalid source range' },
        0,
        1
      )
    ).toBeUndefined();
  });

  it('recognizes TS/JS declaration and import syntax and selects innermost declarations', () => {
    const content =
      "import Default, { foo as bar, baz } from './api';\nimport * as api from './api';\nimport './side';\nexport { foo } from './api';\nexport class Example {\n  method() { return bar(); }\n}\nconst arrow = () => api.foo();\nconst expression = function() { return Default(); };\nexport function outer() {\n  function inner() { return baz(); }\n  return inner();\n}";
    const result = analyzeSource('sample.ts', content);
    expect(result.imports).toEqual([
      {
        specifier: './api',
        bindings: [
          { local: 'Default', imported: 'default' },
          { local: 'bar', imported: 'foo' },
          { local: 'baz', imported: 'baz' },
        ],
      },
      { specifier: './api', bindings: [{ local: 'api', imported: '*' }] },
      { specifier: './side', bindings: [] },
      { specifier: './api', bindings: [] },
    ]);
    expect(result.symbols.map((item) => item.name)).toEqual([
      'Example',
      'method',
      'arrow',
      'expression',
      'outer',
      'inner',
    ]);
    expect(
      enclosingSymbols(result, [5, 6, 8, 11, 11]).map((item) => [
        item.name,
        item.startLine,
        item.endLine,
      ])
    ).toEqual([
      ['Example', 5, 7],
      ['method', 6, 6],
      ['arrow', 8, 8],
      ['inner', 11, 11],
    ]);
    expect(result.calls).toContainEqual({ receiver: 'api', name: 'foo', line: 8 });
    expect(analyzeSource('sample.py', 'def call(): pass').supported).toBe(false);
    expect(analyzeSource('sample.ts', "import { '' as empty } from './api';").imports).toEqual([
      { specifier: './api', bindings: [{ local: 'empty', imported: '' }] },
    ]);
  });

  it('uses policy defaults and exact hunk coordinates on both versions', async () => {
    const head = Array.from({ length: 20 }, (_, i) => 'new line ' + (i + 1)).join('\n');
    const base = head.replaceAll('new', 'old');
    Object.assign(diff.files[0], {
      newContent: head,
      oldContent: base,
      diff: '@@ -2,2 +5,3 @@\n@@ -9 +12 @@',
      changedLines: [5, 6, 7, 12],
    });
    expect((await build('file')).snippets.map((item) => item.source.side)).toEqual(['head']);
    const selected = await build('diff-only');
    expect(
      selected.snippets.map((item) => [
        item.source.side,
        item.source.startLine,
        item.source.endLine,
        item.content,
      ])
    ).toEqual([
      ['head', 5, 7, 'new line 5\nnew line 6\nnew line 7'],
      ['head', 12, 12, 'new line 12'],
      ['base', 2, 3, 'old line 2\nold line 3'],
      ['base', 9, 9, 'old line 9'],
    ]);
    expect(
      (await build('diff-only', { previousVersion: false })).snippets.map(
        (item) => item.source.side
      )
    ).toEqual(['head', 'head']);
    Object.assign(diff.files[0], { diff: '' });
    expect(
      (await build('diff-only')).snippets.map((item) => [
        item.source.startLine,
        item.source.endLine,
      ])
    ).toEqual([
      [1, 20],
      [1, 20],
    ]);
  });

  it('merges adjacent fallback windows, keeps separated windows, and reports unsupported syntax', async () => {
    files = {};
    Object.assign(diff.files[0], {
      path: 'notes.txt',
      newContent: Array.from({ length: 24 }, (_, i) => 'line ' + (i + 1)).join('\n'),
      changedLines: [21, 10, 3],
      oldContent: undefined,
    });
    const selected = await build('evidence-first');
    expect(selected.snippets.map((item) => [item.source.startLine, item.source.endLine])).toEqual([
      [1, 13],
      [18, 24],
    ]);
    expect(selected.snippets[0].content).toBe(
      Array.from({ length: 13 }, (_, i) => 'line ' + (i + 1)).join('\n')
    );
    expect(selected.diagnostics.join(' ')).toContain('symbol-analysis-unavailable: notes.txt');
    Object.assign(diff.files[0], { changedLines: [24] });
    expect((await build('evidence-first')).snippets[0].source).toMatchObject({
      startLine: 21,
      endLine: 24,
    });
    Object.assign(diff.files[0], {
      changedLines: [],
      diff: '',
      oldContent: 'old line 1\nold line 2\nold line 3\nold line 4\nold line 5',
    });
    const fallback = await build('evidence-first', { previousVersion: true });
    expect(
      fallback.snippets
        .filter((item) => item.source.path === 'notes.txt')
        .map((item) => [item.source.side, item.source.startLine, item.source.endLine])
    ).toEqual([
      ['head', 1, 24],
      ['base', 1, 4],
    ]);
  });

  it('deduplicates identical source ranges without losing distinct ranges sharing an endpoint', async () => {
    Object.assign(diff.files[0], {
      newContent: 'line 1\nline 2\nline 3',
      oldContent: undefined,
      changedLines: [1, 2, 3],
      diff: '@@ -0,0 +1,2 @@\n@@ -0,0 +1,2 @@\n@@ -0,0 +1,3 @@\n@@ -0,0 +2,2 @@',
    });
    const selected = await build('diff-only');
    expect(selected.snippets.map((item) => [item.source.startLine, item.source.endLine])).toEqual([
      [1, 2],
      [1, 3],
      [2, 3],
    ]);
  });

  it('retains source windows outside declarations and merges only the most recent window', async () => {
    files = {};
    const lines = Array.from({ length: 35 }, (_, i) => 'const value' + (i + 1) + ' = 1;');
    lines[0] = 'function changed() { return 1; }';
    Object.assign(diff.files[0], {
      newContent: lines.join('\n'),
      changedLines: [1, 10, 20, 30, 34],
      oldContent: undefined,
    });
    const selected = await build('evidence-first');
    expect(selected.snippets.map((item) => [item.source.startLine, item.source.endLine])).toEqual([
      [1, 1],
      [7, 13],
      [17, 23],
      [27, 35],
    ]);
  });

  it('maps every base hunk line to its declaration, including both endpoints', async () => {
    Object.assign(diff.files[0], {
      newContent: 'export const current = 1;',
      oldContent:
        'function first() { return 1; }\nfunction middle() { return 2; }\nfunction last() { return 3; }',
      diff: '@@ -1,3 +1 @@',
      changedLines: [1],
    });
    const selected = await build('evidence-first', { previousVersion: true });
    expect(
      selected.snippets
        .filter((item) => item.source.side === 'base')
        .map((item) => [item.symbol, item.source.startLine, item.source.endLine])
    ).toEqual([
      ['first', 1, 1],
      ['middle', 2, 2],
      ['last', 3, 3],
    ]);
    expect(
      (await build('evidence-first')).snippets.some((item) => item.source.side === 'base')
    ).toBe(false);
  });

  it('orders dependencies before callers regardless of filename and honors local caller selection', async () => {
    files = {
      'src/z.ts': 'export const limit = 2;',
      'src/a.ts': "import { calc } from './calc';\nfunction outside() { return calc(); }",
    };
    const content =
      "import { limit } from './z';\nexport function calc() { return limit; }\nfunction local() { return calc(); }\nfunction ignore() { return thing.calc(); }";
    files['src/calc.ts'] = content;
    Object.assign(diff.files[0], { newContent: content, changedLines: [2] });
    const selected = await build('evidence-first');
    expect(selected.snippets.map((item) => [item.source.path, item.kind])).toEqual([
      ['src/calc.ts', 'function'],
      ['src/calc.ts', 'caller'],
      ['src/z.ts', 'dependency'],
      ['src/a.ts', 'caller'],
    ]);
    expect(selected.snippets[1].content).toBe('function local() { return calc(); }');
    expect(
      (await build('evidence-first', { callers: false })).snippets.map((item) => item.source.path)
    ).toEqual(['src/calc.ts', 'src/z.ts']);
    const whole = await build('related-file');
    expect(whole.snippets.filter((item) => item.source.path === 'src/calc.ts')).toHaveLength(1);
    expect(whole.snippets.find((item) => item.source.path === 'src/a.ts')?.content).toBe(
      files['src/a.ts']
    );
  });

  it('requires both the namespace receiver and the changed symbol to select a caller', async () => {
    files['src/user.ts'] =
      "import * as api from './calc';\nfunction unrelatedReceiver() { return other.calc(); }\nfunction unrelatedSymbol() { return api.other(); }\nfunction direct() { return api.calc(); }";
    const selected = await build('evidence-first');
    expect(
      selected.snippets
        .filter((item) => item.source.path === 'src/user.ts')
        .map((item) => item.content)
    ).toEqual(['function direct() { return api.calc(); }']);
  });

  it('renders ordered numbered sources and rejects evidence from supporting files', () => {
    const context = createSourceDocument('main.ts', 'alpha line\nbeta line');
    const supporting = snippet(
      'other.ts',
      'secret evidence',
      { side: 'head', revision: 'sha' },
      'file',
      { code: 'dependency', detail: 'Imported dependency' }
    );
    context.snippets.push(supporting!);
    const body = renderContext(context);
    const hash = createHash('sha256').update('alpha line\nbeta line').digest('hex');
    expect(body).toContain('[1] file:main.ts:worktree:1-2:' + hash.slice(0, 12));
    expect(body).toContain('[2] ' + supporting!.id);
    expect(body).toContain('1 | alpha line\n2 | beta line');
    expect(body).toContain('Changed lines: none');
    expect(body).toContain('Change type: unknown');
    context.changedLines = [1, 2];
    expect(renderContext(context)).toContain('Changed lines: 1, 2');
    expect(hasTargetEvidence(context, 'secret evidence', 1)).toBe(false);
  });

  it('handles anonymous declarations, plain variables, deep calls and multiline symbol bounds', () => {
    const result = analyzeSource(
      'sample.ts',
      'export default function() {}\nconst value = 1;\nobject.nested.call();\nexport { value };\nfunction outer() {\n  function inner() {\n    return 1;\n  }\n}'
    );
    expect(result.imports).toEqual([]);
    expect(result.calls).toEqual([]);
    expect(result.symbols).toEqual([
      { name: 'outer', kind: 'function', startLine: 5, endLine: 9 },
      { name: 'inner', kind: 'function', startLine: 6, endLine: 8 },
    ]);
    expect(enclosingSymbols(result, [7, 5]).map((item) => item.name)).toEqual(['outer', 'inner']);
    expect(
      enclosingSymbols({ ...result, symbols: [...result.symbols].reverse() }, [7]).map(
        (item) => item.name
      )
    ).toEqual(['inner']);
  });
});
