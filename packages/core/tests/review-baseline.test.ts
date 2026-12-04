import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, Service } from 'cordis';
import { GitService } from '../src/plugins/services/git.js';
import { installHarness } from './helpers/harness.js';
import { MethodMemoryService } from '../src/plugins/services/method-memory.js';
import { ReviewAggregator } from '../src/plugins/services/review-aggregator.js';
import { EvidenceVerifierService, ReviewWorkflowService } from '../src/plugins/services/review-workflow.js';
import { ReviewBaselineService } from '../src/plugins/services/review-baseline.js';
import type { GitDiffInfo } from '../src/plugins/services/git.js';
import type { LLMResponse } from '../src/types/index.js';

class StubLLM extends Service<Record<string, never>> {
  static [Service.provide] = 'llm';
  calls = 0;
  responses: string[] = [];
  responseDetails: Partial<LLMResponse>[] = [];
  experimentSettings = { maxTokens: 3000 };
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
      ...this.responseDetails.shift(),
      content: this.responses.shift() ?? '{"findings":[]}',
      model: 'stub-model',
      usage: { promptTokens: 12, completionTokens: 3, totalTokens: 15 },
    });
  }
}

describe('ReviewBaselineService', () => {
  let ctx: Context | undefined;
  function installWorkflow(context: Context): void {
    context.plugin(EvidenceVerifierService);
    context.plugin(ReviewWorkflowService);
  }
  afterEach(async () => {
    await ctx?.stop();
    ctx = undefined;
  });

  it('uses one call per file for the single-model baseline and four generic calls per file', async () => {
    ctx = new Context();
    ctx.plugin(GitService, { repoPath: process.cwd() });
    installHarness(ctx);
    ctx.plugin(MethodMemoryService);
    ctx.plugin(ReviewAggregator);
    installWorkflow(ctx);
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
    installHarness(ctx);
    ctx.plugin(MethodMemoryService);
    ctx.plugin(ReviewAggregator);
    installWorkflow(ctx);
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
      promptVersion: 'single-model-all-categories.v4',
    });
  });

  it('refuses to start when the method plugin is absent', async () => {
    ctx = new Context();
    ctx.plugin(GitService, { repoPath: process.cwd() });
    installHarness(ctx);
    ctx.plugin(ReviewAggregator);
    installWorkflow(ctx);
    ctx.plugin(StubLLM);
    ctx.plugin(ReviewBaselineService);
    await ctx.start();
    expect(ctx.get('reviewBaseline')).toBeUndefined();
  });

  it('retries an empty or truncated response with targeted guidance and a larger budget only for truncation', async () => {
    ctx = new Context();
    ctx.plugin(GitService, { repoPath: process.cwd() });
    installHarness(ctx);
    ctx.plugin(MethodMemoryService);
    ctx.plugin(ReviewAggregator);
    installWorkflow(ctx);
    ctx.plugin(StubLLM);
    ctx.plugin(ReviewBaselineService);
    await ctx.start();
    const llm = ctx.get('llm') as unknown as StubLLM;
    const diff: GitDiffInfo = { repositoryPath: process.cwd(), baseCommit: 'base', headCommit: 'head', totalAdditions: 1, totalDeletions: 0, files: [{ path: 'sample.ts', type: 'added', newContent: 'const value = 1;', diff: '+const value = 1;', additions: 1, deletions: 0, changedLines: [1] }] };
    llm.responses.push('', '{"findings":[]}');
    llm.responseDetails.push({ finishReason: 'length', reasoningContentLength: 2000 }, { finishReason: 'stop' });
    const recovered = await ctx.reviewBaseline.run(diff, 'single-model');
    expect(recovered.success).toBe(true);
    expect(recovered.calls).toHaveLength(2);
    expect(llm.requestOptions[1]).toMatchObject({ maxTokens: 6000 });
    expect(llm.prompts[1]).toContain('previous response was empty');
    llm.responses.push('', '');
    llm.responseDetails.push({ finishReason: 'stop' }, { finishReason: 'stop' });
    const failed = await ctx.reviewBaseline.run(diff, 'single-model');
    expect(failed.success).toBe(false);
    expect(failed.errors[0]?.error).toContain('contentLength=0');
    expect(llm.requestOptions[3]).not.toHaveProperty('maxTokens');
  });

  it('retains evidence failures in a baseline workflow report without extra model calls', async () => {
    ctx = new Context();
    ctx.plugin(GitService);
    installHarness(ctx);
    ctx.plugin(MethodMemoryService);
    ctx.plugin(ReviewAggregator);
    installWorkflow(ctx);
    ctx.plugin(StubLLM);
    ctx.plugin(ReviewBaselineService);
    await ctx.start();
    const model = ctx.get('llm') as unknown as StubLLM;
    vi.spyOn(ctx.methodMemory, 'findAllApplicable').mockReturnValue({ catalogVersion: 'empty', methods: [] });
    model.responses.push(JSON.stringify({ findings: [{
      category: 'Maintainability and Readability',
      severity: 'warning', message: 'Incorrect value.', line: 1, evidence: 'invented code', confidence: 0.9,
    }] }));
    const result = await ctx.reviewBaseline.run({
      repositoryPath: '/fixture', baseCommit: 'base', headCommit: 'head', totalAdditions: 1, totalDeletions: 0,
      files: [{ path: 'sample.ts', type: 'added', newContent: 'const value = 2;', diff: '+const value = 2;',
        additions: 1, deletions: 0, changedLines: [1] }],
    }, 'single-model');
    expect(result.findings).toEqual([]);
    expect(result.workflow?.[0].result.rejected).toHaveLength(1);
    expect(result.calls).toHaveLength(1);
    expect(model.calls).toBe(1);
  });
});
