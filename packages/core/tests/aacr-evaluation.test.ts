import { afterEach, describe, expect, it } from 'vitest';
import { Context, Service } from 'cordis';
import { AacrEvaluationService } from '../src/plugins/services/aacr-evaluation.js';
import {
  FindingCategory,
  type LLMRequest,
  type LLMResponse,
  type ReviewFinding,
} from '../src/types/index.js';

class FakeJudgeService extends Service<Record<string, never>> {
  static [Service.provide] = 'llm';
  static requests: LLMRequest[] = [];

  constructor(ctx: Context) {
    super(ctx, {});
  }

  chat(request: LLMRequest): Promise<LLMResponse> {
    FakeJudgeService.requests.push(request);
    return Promise.resolve({
      content: '1. Match: both describe the missing null guard.\n[1]',
      model: 'judge-test-model',
      usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
      estimatedCostUsd: 0.0001,
    });
  }
}

describe('AacrEvaluationService', () => {
  let ctx: Context | undefined;

  afterEach(async () => {
    await ctx?.stop();
    ctx = undefined;
    FakeJudgeService.requests = [];
  });

  it('computes location and category diagnostics without claiming semantic matches', async () => {
    ctx = new Context();
    ctx.plugin(AacrEvaluationService);
    await ctx.start();

    const finding: ReviewFinding = {
      id: 'finding-1',
      type: 'defect',
      category: FindingCategory.CODE_DEFECT,
      severity: 'warning',
      message: 'Handle the missing result',
      file: 'D:/repo/src/a.ts',
      line: 11,
      startLine: 11,
      endLine: 11,
      agentId: 'defectAgent',
    };
    const result = await ctx.aacrEvaluation.evaluate(
      [finding],
      [
        {
          path: 'src/a.ts',
          category: FindingCategory.CODE_DEFECT,
          context: 'Repo Level',
          fromLine: 10,
          toLine: 10,
          text: 'Check for a missing result before dereferencing it.',
        },
      ],
      'D:/repo'
    );

    expect(result.locationMatches).toBe(1);
    expect(result.categoryLocationMatches).toBe(1);
    expect(result.locationPrecision).toBe(1);
    expect(result.locationRecall).toBe(1);
    expect(result.byCategory[FindingCategory.CODE_DEFECT]).toMatchObject({
      expectedFindings: 1,
      generatedFindings: 1,
      matches: 1,
    });
    expect(result.byReferenceContext['Repo Level']).toMatchObject({
      expectedFindings: 1,
      locationMatches: 1,
      categoryLocationMatches: 1,
      locationRecall: 1,
      categoryAndLocationRecall: 1,
    });
    expect(result.semanticScore).toBeNull();
  });

  it('matches same-file reference comments using the configured Cordis LLM service', async () => {
    ctx = new Context();
    ctx.plugin(FakeJudgeService);
    ctx.plugin(AacrEvaluationService);
    await ctx.start();

    const finding: ReviewFinding = {
      id: 'finding-2',
      type: 'defect',
      category: FindingCategory.CODE_DEFECT,
      severity: 'warning',
      message: 'This may dereference a null result.',
      file: 'D:/repo/src/a.ts',
      line: 11,
      startLine: 11,
      endLine: 11,
      agentId: 'defectAgent',
    };
    const result = await ctx.aacrEvaluation.evaluate(
      [finding],
      [
        {
          path: 'src/a.ts',
          category: FindingCategory.CODE_DEFECT,
          fromLine: 25,
          toLine: 25,
          text: 'The returned value may be null and should be checked.',
        },
      ],
      'D:/repo',
      true
    );

    expect(result.semanticScore).toMatchObject({
      model: 'judge-test-model',
      precision: 1,
      recall: 1,
      balancedScore: 1,
      judgeCalls: 1,
      totalTokens: 30,
      estimatedCostUsd: 0.0001,
    });
    expect(FakeJudgeService.requests).toHaveLength(1);
    expect(FakeJudgeService.requests[0].temperature).toBe(0);
    expect(FakeJudgeService.requests[0].messages[0].content).toContain('same file');
  });
});
