import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { createSourceDocument } from '../src/context/document.js';
import {
  EvidenceVerifierService,
  ReviewWorkflowService,
} from '../src/plugins/services/review-workflow.js';
import { ReviewAggregator } from '../src/plugins/services/review-aggregator.js';
import type { AgentContext } from '../src/types/agent.js';
import { FindingCategory, type ReviewFinding } from '../src/types/index.js';

const candidate = (overrides: Partial<ReviewFinding> = {}): ReviewFinding => ({
  id: 'candidate',
  type: 'bug',
  category: FindingCategory.CODE_DEFECT,
  severity: 'warning',
  message: 'The changed value is incorrect.',
  file: 'src/example.ts',
  line: 2,
  startLine: 2,
  endLine: 2,
  code: 'const value = 0;',
  agentId: 'defectAgent',
  metadata: { confidence: 0.9 },
  ...overrides,
});

describe('ReviewWorkflowService', () => {
  let ctx: Context | undefined;

  afterEach(async () => {
    await ctx?.stop();
    ctx = undefined;
  });

  function context(): AgentContext {
    const value = createSourceDocument(
      'src/example.ts',
      'const before = 1;\nconst value = 0;\n',
    );
    return { ...value, changedLines: [2] };
  }

  it('waits for its required verifier plugin instead of silently skipping evidence gates', async () => {
    ctx = new Context();
    ctx.plugin(ReviewAggregator);
    ctx.plugin(ReviewWorkflowService);
    await ctx.start();
    expect(ctx.get('reviewWorkflow')).toBeUndefined();
  });

  it('keeps only findings with valid target evidence on changed lines', async () => {
    ctx = new Context();
    ctx.plugin(ReviewAggregator);
    ctx.plugin(EvidenceVerifierService);
    ctx.plugin(ReviewWorkflowService);
    await ctx.start();

    const result = ctx.reviewWorkflow.run(context(), [
      candidate(),
      candidate({ line: 1, startLine: 1, endLine: 1, code: 'const before = 1;' }),
      candidate({ code: 'const missing = true;' }),
      candidate({ file: 'src/other.ts' }),
    ]);

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ file: 'src/example.ts', line: 2 });
    expect(result.rejected.map((item) => item.reason)).toEqual([
      'line-not-changed',
      'evidence-not-found',
      'file-mismatch',
    ]);
  });

  it('normalizes and deduplicates accepted findings after verification', async () => {
    ctx = new Context();
    ctx.plugin(ReviewAggregator);
    ctx.plugin(EvidenceVerifierService);
    ctx.plugin(ReviewWorkflowService);
    await ctx.start();

    const result = ctx.reviewWorkflow.run(context(), [
      candidate({ agentId: 'securityAgent' }),
      candidate({ agentId: 'defectAgent', id: 'other' }),
    ]);

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].id).toMatch(/^finding-/);
    expect(result.rejected).toHaveLength(0);
  });

  it('explains every terminal outcome and preserves input while ignoring execution order', async () => {
    ctx = new Context();
    ctx.plugin(ReviewAggregator, { minConfidence: 0.7 });
    ctx.plugin(EvidenceVerifierService);
    ctx.plugin(ReviewWorkflowService);
    await ctx.start();
    const input = [
      candidate({ agentId: 'securityAgent' }),
      candidate({ agentId: 'defectAgent' }),
      candidate({ message: 'Low confidence.', metadata: { confidence: 0.69 } }),
      candidate({ code: 'invented code' }),
    ];
    const original = structuredClone(input);
    const result = ctx.reviewWorkflow.run(context(), input);
    const reversed = ctx.reviewWorkflow.run(context(), [...input].reverse());
    expect(result.findings).toEqual(reversed.findings);
    expect(result.semanticVerification).toBe('not-run');
    expect(result.version).toBe('deterministic-review.v1');
    expect(result.decisions).toEqual([
      expect.objectContaining({ candidateIndex: 0, status: 'merged', mergedInto: result.findings[0].id }),
      expect.objectContaining({ candidateIndex: 1, status: 'finalized', findingId: result.findings[0].id }),
      expect.objectContaining({ candidateIndex: 2, status: 'filtered', reason: 'low-confidence' }),
      expect.objectContaining({ candidateIndex: 3, status: 'rejected', checks: ['structure'] }),
    ]);
    expect(result.decisions[0].checks).toEqual(['structure', 'evidence', 'scope']);
    expect(input).toEqual(original);
    result.findings[0].metadata!.confidence = 0;
    expect(input).toEqual(original);
    expect(ctx.reviewWorkflow.run(context(), []).decisions).toEqual([]);
  });

  it('honors disabled deduplication and the inclusive confidence threshold', async () => {
    ctx = new Context();
    ctx.plugin(ReviewAggregator, { deduplicate: false, minConfidence: 0 });
    ctx.plugin(EvidenceVerifierService);
    ctx.plugin(ReviewWorkflowService);
    await ctx.start();
    const result = ctx.reviewWorkflow.run(context(), [
      candidate({ metadata: { confidence: 0 } }),
      candidate({ metadata: undefined, agentId: 'other' }),
    ]);
    expect(result.findings).toHaveLength(2);
    expect(result.decisions.map((item) => item.status)).toEqual(['finalized', 'finalized']);
  });
});
