import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { FindingCategory, type ReviewFinding } from '../src/types/index.js';
import { normalizeFindingCategory, ReviewAggregator } from '../src/plugins/services/review-aggregator.js';

const finding = (agentId: string, overrides: Partial<ReviewFinding> = {}): ReviewFinding => ({
  id: `original-${agentId}`,
  type: 'security',
  severity: 'warning',
  message: '  Possible injection  ',
  file: 'src/query.ts',
  line: 12,
  code: 'query(input)',
  agentId,
  ...overrides,
});

describe('ReviewAggregator', () => {
  let ctx: Context | undefined;
  afterEach(async () => {
    await ctx?.stop();
    ctx = undefined;
    vi.unstubAllEnvs();
  });

  it('normalizes all legacy categories and preserves an explicit category', () => {
    expect(normalizeFindingCategory(finding('securityAgent'))).toBe(FindingCategory.SECURITY_VULNERABILITY);
    expect(normalizeFindingCategory(finding('performanceAgent', { type: 'performance' }))).toBe(FindingCategory.PERFORMANCE);
    expect(normalizeFindingCategory(finding('defectAgent', { type: 'bug' }))).toBe(FindingCategory.CODE_DEFECT);
    expect(normalizeFindingCategory(finding('other', { type: 'style' }))).toBe(FindingCategory.MAINTAINABILITY_READABILITY);
    expect(normalizeFindingCategory(finding('securityAgent', { category: FindingCategory.PERFORMANCE }))).toBe(FindingCategory.PERFORMANCE);
  });

  it('sorts by file, source line, category and severity with stable tie breakers', async () => {
    ctx = new Context();
    ctx.plugin(ReviewAggregator, { deduplicate: false });
    await ctx.start();
    const values = [
      finding('b', { file: 'z.ts' }),
      finding('b', { line: 13 }),
      finding('b', { severity: 'info' }),
      finding('b', { severity: 'critical' }),
      finding('b', { message: 'B message' }),
      finding('a'),
      finding('b', { code: 'Z code' }),
      finding('b', { code: 'A code' }),
      finding('other', { category: FindingCategory.PERFORMANCE }),
      finding('none', { line: undefined }),
    ];
    const first = ctx.reviewAggregator.aggregate(values);
    expect(first).toEqual(ctx.reviewAggregator.aggregate([...values].reverse()));
    expect(first.find((item) => item.category === FindingCategory.SECURITY_VULNERABILITY)?.severity).toBe('critical');
    expect(first.at(-1)?.file).toBe('z.ts');
    expect(ctx.reviewAggregator.aggregate([finding('none', { line: undefined })])[0].startLine).toBeUndefined();
  });

  it('normalizes category and line range, deduplicates, and produces stable output', async () => {
    ctx = new Context();
    ctx.plugin(ReviewAggregator);
    await ctx.start();
    const input = [finding('securityAgent'), finding('llmSecurityAgent')];
    const first = ctx.reviewAggregator.aggregate(input);
    const second = ctx.reviewAggregator.aggregate([...input].reverse());

    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      category: FindingCategory.SECURITY_VULNERABILITY,
      line: 12,
      startLine: 12,
      endLine: 12,
    });
    expect(first[0].id).toBe(second[0].id);
    expect(first).toEqual(second);
  });

  it('preserves separate categories and findings at different locations', async () => {
    ctx = new Context();
    ctx.plugin(ReviewAggregator);
    await ctx.start();
    const result = ctx.reviewAggregator.aggregate([
      finding('securityAgent'),
      finding('performanceAgent', { type: 'performance', line: 13 }),
    ]);
    expect(result).toHaveLength(2);
    expect(result.map((item) => item.category)).toEqual([
      FindingCategory.SECURITY_VULNERABILITY,
      FindingCategory.PERFORMANCE,
    ]);
  });

  it('applies the same configured confidence threshold to every group', async () => {
    ctx = new Context();
    ctx.plugin(ReviewAggregator, { minConfidence: 0.7 });
    await ctx.start();

    const result = ctx.reviewAggregator.aggregate([
      finding('securityAgent', { metadata: { confidence: 0.69 } }),
      finding('securityAgent', { line: 13, metadata: { confidence: 0.7 } }),
      finding('legacyAgent', { line: 14 }),
    ]);

    expect(result.map((item) => item.line)).toEqual([13, 14]);
  });

  it('reads a validated confidence threshold from the configured environment variable', async () => {
    vi.stubEnv('TEST_MIN_CONFIDENCE', '0.8');
    ctx = new Context();
    ctx.plugin(ReviewAggregator, { minConfidenceEnv: 'TEST_MIN_CONFIDENCE' });
    await ctx.start();

    expect(ctx.reviewAggregator.config.minConfidence).toBe(0.8);
    expect(ctx.reviewAggregator.aggregate([
      finding('securityAgent', { metadata: { confidence: 0.79 } }),
      finding('securityAgent', { line: 13, metadata: { confidence: 0.8 } }),
    ])).toHaveLength(1);
  });
});
