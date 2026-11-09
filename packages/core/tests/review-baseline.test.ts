import { afterEach, describe, expect, it } from 'vitest';
import { Context, Service } from 'cordis';
import { GitService } from '../src/plugins/services/git.js';
import { ContextProvider } from '../src/plugins/services/context-provider.js';
import { MethodMemoryService } from '../src/plugins/services/method-memory.js';
import { ReviewAggregator } from '../src/plugins/services/review-aggregator.js';
import { ReviewBaselineService } from '../src/plugins/services/review-baseline.js';
import type { GitDiffInfo } from '../src/plugins/services/git.js';
import { FindingCategory } from '../src/types/index.js';

class StubLLM extends Service<Record<string, never>> {
  static [Service.provide] = 'llm';
  calls = 0;
  responses: string[] = [];
  requestOptions: unknown[] = [];
  prompts: string[] = [];
  systems: string[] = [];
  constructor(ctx: Context, config: Record<string, never> = {}) { super(ctx, config); }
  askDetailed(prompt: string, system?: string, options?: unknown): Promise<{
    content: string;
    model: string;
    usage: { promptTokens: number; completionTokens: number; totalTokens: number };
  }> {
    this.calls++;
    this.prompts.push(prompt);
    this.systems.push(system ?? '');
    this.requestOptions.push(options);
    return Promise.resolve({
      content: this.responses.shift() ?? '{"findings":[]}',
      model: 'stub-model',
      usage: { promptTokens: 12, completionTokens: 3, totalTokens: 15 },
    });
  }
}

describe('ReviewBaselineService', () => {
  let ctx: Context | undefined;
  afterEach(async () => {
    await ctx?.stop();
    ctx = undefined;
  });

  it('uses one call per file for the single-model baseline and four generic calls per file', async () => {
    ctx = new Context();
    ctx.plugin(GitService, { repoPath: process.cwd() });
    ctx.plugin(ContextProvider);
    ctx.plugin(MethodMemoryService);
    ctx.plugin(ReviewAggregator);
    ctx.plugin(StubLLM);
    ctx.plugin(ReviewBaselineService);
    await ctx.start();

    const diff: GitDiffInfo = {
      repositoryPath: process.cwd(),
      baseCommit: 'base',
      headCommit: 'head',
      totalAdditions: 1,
      totalDeletions: 0,
      files: [{
        path: 'sample.ts',
        type: 'added',
        newContent: 'const value = 1;\n',
        diff: '@@ -0,0 +1 @@\n+const value = 1;\n',
        additions: 1,
        deletions: 0,
        changedLines: [1],
      }],
    };

    const single = await ctx.reviewBaseline.run(diff, 'single-model');
    const generic = await ctx.reviewBaseline.run(diff, 'four-generic-calls');
    expect(single.calls).toHaveLength(1);
    expect(generic.calls).toHaveLength(4);
    expect(single.totalTokens).toBe(15);
    expect(generic.totalTokens).toBe(60);
    expect(single.methodCatalogVersion).toBe('1.0.0');
    expect(generic.success).toBe(true);
    const llm = ctx.get('llm') as unknown as StubLLM;
    expect(llm.requestOptions).toHaveLength(5);
    expect(llm.requestOptions).toEqual(
      Array.from({ length: 5 }, () => ({ responseFormat: { type: 'json_object' } }))
    );
  });

  it('retries malformed JSON and keeps both call metrics when the retry also fails', async () => {
    ctx = new Context();
    ctx.plugin(GitService, { repoPath: process.cwd() });
    ctx.plugin(ContextProvider);
    ctx.plugin(MethodMemoryService);
    ctx.plugin(ReviewAggregator);
    ctx.plugin(StubLLM);
    ctx.plugin(ReviewBaselineService);
    await ctx.start();
    (ctx.get('llm') as unknown as StubLLM).responses.push('not-json', 'still-not-json');

    const result = await ctx.reviewBaseline.run({
      repositoryPath: process.cwd(),
      baseCommit: 'base',
      headCommit: 'head',
      totalAdditions: 1,
      totalDeletions: 0,
      files: [{
        path: 'sample.ts',
        type: 'added',
        newContent: 'const value = 1;\n',
        diff: '@@ -0,0 +1 @@\n+const value = 1;\n',
        additions: 1,
        deletions: 0,
        changedLines: [1],
      }],
    }, 'single-model');

    expect(result.success).toBe(false);
    expect(result.calls).toHaveLength(2);
    expect(result.promptTokens).toBe(24);
    expect(result.totalTokens).toBe(30);
    expect(result.calls[0]).toMatchObject({
      model: 'stub-model',
      totalTokens: 15,
      promptVersion: 'single-model-all-categories.v3',
    });
  });

  it('keeps evidence-backed findings when the method plugin is absent', async () => {
    ctx = new Context();
    ctx.plugin(GitService, { repoPath: process.cwd() });
    ctx.plugin(ContextProvider);
    ctx.plugin(ReviewAggregator);
    ctx.plugin(StubLLM);
    ctx.plugin(ReviewBaselineService);
    await ctx.start();
    (ctx.get('llm') as unknown as StubLLM).responses.push(JSON.stringify({
      findings: [{
        category: FindingCategory.CODE_DEFECT,
        severity: 'warning',
        message: 'This changed value is not used.',
        line: 1,
        evidence: 'const value = 1;',
        confidence: 0.9,
      }],
    }));

    const result = await ctx.reviewBaseline.run({
      repositoryPath: process.cwd(),
      baseCommit: 'base',
      headCommit: 'head',
      totalAdditions: 1,
      totalDeletions: 0,
      files: [{
        path: 'sample.ts',
        type: 'added',
        newContent: 'const value = 1;\n',
        diff: '@@ -0,0 +1 @@\n+const value = 1;\n',
        additions: 1,
        deletions: 0,
        changedLines: [1],
      }],
    }, 'single-model-no-method');

    const llm = ctx.get('llm') as unknown as StubLLM;
    expect(result.success).toBe(true);
    expect(result.methodCatalogVersion).toBeNull();
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.metadata).not.toHaveProperty('methodId');
    expect(llm.prompts[0]).not.toContain('Method catalog version');
    expect(llm.prompts[0]).not.toContain('Applicable methods');
    expect(llm.systems[0]).toContain('without a method library');
  });
});
