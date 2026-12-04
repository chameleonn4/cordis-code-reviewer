import { afterEach, describe, expect, it } from 'vitest';
import { Context, Service } from 'cordis';
import { AgentRegistry } from '../src/plugins/services/agent-registry.js';
import { GitService, type GitDiffInfo } from '../src/plugins/services/git.js';
import { ReviewAggregator } from '../src/plugins/services/review-aggregator.js';
import { installWorkflow } from './helpers/workflow.js';
import { MethodMemoryService } from '../src/plugins/services/method-memory.js';
import { ReviewBaselineService } from '../src/plugins/services/review-baseline.js';
import { ReviewBrainAgent } from '../src/plugins/agents/review-brain-agent.js';
import { installHarness } from './helpers/harness.js';
import { renderContext, traceContext } from '../src/context/document.js';
import type { LLMResponse } from '../src/types/index.js';

class Model extends Service {
  config = { model: 'mock' };
  prompts: string[] = [];
  responses: Array<LLMResponse | Error> = [];
  experimentSettings = { maxTokens: 100 };
  constructor(ctx: Context) {
    super(ctx, 'llm', true);
  }
  askDetailed(prompt: string): Promise<LLMResponse> {
    this.prompts.push(prompt);
    const response = this.responses.shift() ?? {
      content: JSON.stringify({ findings: [] }),
      model: 'mock',
      usage: { promptTokens: 12, completionTokens: 3, totalTokens: 15 },
    };
    return response instanceof Error ? Promise.reject(response) : Promise.resolve(response);
  }
}

describe('Actual model inputs and per-attempt provenance', () => {
  let ctx: Context;
  let model: Model;
  const old = Array.from(
    { length: 30 },
    (_, index) => `const item${index + 1} = ${index + 1};`
  ).join('\n');
  const diff: GitDiffInfo = {
    repositoryPath: '/fixture',
    baseCommit: 'base',
    headCommit: 'head',
    totalAdditions: 1,
    totalDeletions: 1,
    files: [
      {
        path: 'src/sample.ts',
        type: 'modified',
        oldContent: old,
        newContent: old.replace('item20 = 20', 'item20 = 0'),
        diff: '@@ -20 +20 @@\n-const item20 = 20;\n+const item20 = 0;',
        changedLines: [20],
        additions: 1,
        deletions: 1,
      },
    ],
  };

  afterEach(async () => {
    await ctx?.stop();
  });

  async function setup() {
    ctx = new Context();
    ctx.plugin(GitService);
    installHarness(ctx);
    ctx.plugin(AgentRegistry);
    ctx.plugin(ReviewAggregator);
    installWorkflow(ctx);
    ctx.plugin(MethodMemoryService);
    ctx.plugin(Model);
    ctx.plugin(ReviewBrainAgent);
    ctx.plugin(ReviewBaselineService);
    await ctx.start();
    model = ctx.get('llm') as unknown as Model;
    ctx.harnessRuntime.config.spec.context = {
      id: 'diff-only',
      version: '1.0.0',
      config: { previousVersion: false },
    };
    const run = await ctx.contextProvider.bindReview();
    try {
      return await run.createFileContext(diff.files[0], diff);
    } finally {
      run.release();
    }
  }

  it('sends the same numbered document through ReviewBrainAgent and baseline and persists usage', async () => {
    const context = await setup();
    const brain = await ctx.reviewBrainAgent!.review(context);
    const baseline = await ctx.reviewBaseline.run(diff, 'single-model');
    for (const prompt of model.prompts) {
      expect(prompt).toContain(renderContext(context));
      expect(prompt).toContain('20 | const item20 = 0;');
      expect(prompt).not.toContain('item1 = 1');
      expect(prompt).not.toContain('item20 = 20');
    }
    for (const call of [...brain.llmMetrics!, ...baseline.calls]) {
      expect(call.context).toEqual(traceContext(context));
      expect(call.totalTokens).toBe(15);
      expect(call.promptTokens).toBe(12);
    }
  });

  it('keeps the trace when JSON is retried, usage is absent, or a request fails', async () => {
    const context = await setup();
    model.responses.push(
      { content: '', model: 'mock' },
      { content: JSON.stringify({ findings: [] }), model: 'mock' }
    );
    const retried = await ctx.reviewBaseline.run(diff, 'single-model');
    expect(retried.calls).toHaveLength(2);
    expect(retried.usageUnavailableCalls).toBe(2);
    model.responses.push(new Error('offline'));
    const failed = await ctx.reviewBrainAgent!.review(context);
    expect(failed.success).toBe(false);
    expect(failed.llmMetrics?.[0].context).toEqual(traceContext(context));
    expect(failed.llmMetrics?.[0].totalTokens).toBeUndefined();
  });

  it('validates evidence against displayed target ranges via L1 EvidenceVerifier', async () => {
    const context = await setup();
    const finding = {
      category: 'bug',
      severity: 'warning',
      confidence: 0.9,
      message: 'Changed constant.',
      evidence: 'const item20 = 0;',
      line: 20,
    };
    model.responses.push({
      content: JSON.stringify({
        findings: [
          finding,
          { ...finding, evidence: 'const item20 = 20;' },
          { ...finding, line: 1 },
          { ...finding, evidence: 'const item1 = 1;' },
        ],
      }),
      model: 'mock',
    });
    const result = await ctx.reviewBrainAgent!.review(context);
    expect(result.findings).toHaveLength(1);
    expect(result.candidates).toHaveLength(4);
    expect(result.findings[0].line).toBe(20);
  });
});
