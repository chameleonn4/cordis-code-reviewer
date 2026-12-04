import { describe, expect, it } from 'vitest';
import { createSourceDocument, snippet } from '../src/context/document.js';
import {
  ANTI_HALLUCINATION_ONLY_OPTIONS,
  RELAXED_VERIFY_OPTIONS,
  verifyFinding,
} from '../src/plugins/services/evidence-verifier.js';
import { FindingCategory, type ReviewFinding } from '../src/types/index.js';
import type { RejectionReason } from '../src/types/workflow.js';

const source = () => ({
  ...createSourceDocument('src/main.ts', 'const before = 1;\nconst after = 0;'),
  changedLines: [2],
});
const candidate = (overrides: Partial<ReviewFinding> = {}): ReviewFinding => ({
  id: 'original', type: 'bug', agentId: 'test', severity: 'warning', message: 'Incorrect value.',
  file: 'src/main.ts', line: 2, code: 'const after = 0;', ...overrides,
});

describe('evidence verification gates', () => {
  const invalid: Array<[Partial<ReviewFinding>, RejectionReason]> = [
    [{ message: '' }, 'invalid-message'],
    [{ message: '   ' }, 'invalid-message'],
    [{ severity: 'unexpected' as ReviewFinding['severity'] }, 'invalid-severity'],
    [{ category: 'unknown' as FindingCategory }, 'invalid-category'],
    [{ line: undefined }, 'invalid-line'],
    [{ line: 0 }, 'invalid-line'],
    [{ line: -1 }, 'invalid-line'],
    [{ line: 1.5 }, 'invalid-line'],
    [{ line: Number.NaN }, 'invalid-line'],
    [{ line: Number.POSITIVE_INFINITY }, 'invalid-line'],
    [{ endLine: 1 }, 'invalid-range'],
    [{ endLine: 2.5 }, 'invalid-range'],
    [{ line: 1, startLine: 2 }, 'invalid-range'],
    [{ line: 1, startLine: 2, endLine: 2 }, 'invalid-line'],
    [{ metadata: { confidence: -0.1 } }, 'invalid-confidence'],
    [{ metadata: { confidence: 1.1 } }, 'invalid-confidence'],
    [{ metadata: { confidence: Number.NaN } }, 'invalid-confidence'],
    [{ metadata: { confidence: Number.POSITIVE_INFINITY } }, 'invalid-confidence'],
    [{ file: 'other.ts' }, 'file-mismatch'],
    [{ line: 3 }, 'line-outside-context'],
    [{ endLine: 3 }, 'line-outside-context'],
    [{ code: '' }, 'evidence-not-found'],
    [{ code: undefined }, 'evidence-not-found'],
    [{ code: 'foo' }, 'evidence-not-found'],
    [{ code: 'invented evidence' }, 'evidence-not-found'],
    [{ code: 'const before = 1;' }, 'evidence-not-found'],
    [{ line: 1, code: 'const before = 1;' }, 'line-not-changed'],
  ];

  it.each(invalid)('rejects %j as %s', (overrides, reason) => {
    expect(verifyFinding(source(), candidate(overrides))).toMatchObject({ status: 'rejected', reason });
  });

  it('records completed gates and stops after the first rejection', () => {
    expect(verifyFinding(source(), candidate({ line: 0, file: 'wrong.ts' }))).toEqual({
      status: 'rejected', stage: 'structure', reason: 'invalid-line', checks: [],
    });
    expect(verifyFinding(source(), candidate({ code: 'missing code' }))).toEqual({
      status: 'rejected', stage: 'evidence', reason: 'evidence-not-found', checks: ['structure'],
    });
    expect(verifyFinding(source(), candidate({ line: 1, code: 'const before = 1;' }))).toEqual({
      status: 'rejected', stage: 'scope', reason: 'line-not-changed', checks: ['structure', 'evidence'],
    });
  });

  it('accepts confidence boundaries, legacy confidence and line aliases', () => {
    for (const overrides of [{}, { metadata: { confidence: 0 } }, { metadata: { confidence: 1 } },
      { line: undefined, startLine: 2, endLine: 2 }, { code: 'const  after = 0;' },
      { category: FindingCategory.CODE_DEFECT }]) {
      expect(verifyFinding(source(), candidate(overrides))).toEqual({
        status: 'verified', checks: ['structure', 'evidence', 'scope'],
      });
    }
  });

  it('accepts base-side evidence only for deleted files', () => {
    const context = source();
    context.changedLines = [];
    expect(verifyFinding(context, candidate()).status).toBe('verified');
    context.changeType = 'deleted';
    context.snippets = [snippet('src/main.ts', 'const before = 1;\nconst after = 0;',
      { side: 'base', revision: 'base-sha' }, 'file', { code: 'deleted', detail: 'Old file' })!];
    expect(verifyFinding(context, candidate()).status).toBe('verified');
    context.changeType = 'modified';
    expect(verifyFinding(context, candidate())).toMatchObject({ reason: 'line-outside-context' });
  });

  it('excludes dependency and wrong-version primary evidence', () => {
    const context = source();
    context.snippets.push(snippet('dependency.ts', 'const secret = 42;',
      { side: 'head', revision: 'head-sha' }, 'dependency', { code: 'related', detail: 'Dependency' })!);
    context.snippets.push(snippet('src/main.ts', 'const old = 1;\nconst old = 2;',
      { side: 'base', revision: 'base-sha' }, 'file', { code: 'previous', detail: 'Old version' })!);
    expect(verifyFinding(context, candidate({ code: 'const secret = 42;' }))).toMatchObject({ reason: 'evidence-not-found' });
    expect(verifyFinding(context, candidate({ code: 'const old = 2;' }))).toMatchObject({ reason: 'evidence-not-found' });
  });

  it('requires multiline evidence to fit its declared range', () => {
    const context = source();
    context.changedLines = [1, 2];
    const finding = candidate({ line: 1, endLine: 2, code: 'const before = 1;\nconst after = 0;' });
    expect(verifyFinding(context, finding).status).toBe('verified');
    context.changedLines = [1];
    expect(verifyFinding(context, finding).status).toBe('verified');
    context.changedLines = [2];
    expect(verifyFinding(context, finding)).toMatchObject({ reason: 'line-not-changed' });
    expect(verifyFinding(context, { ...finding, endLine: 1 })).toMatchObject({ reason: 'evidence-not-found' });
  });

  it('accepts absolute file aliases and source contexts without diff metadata', () => {
    const context = createSourceDocument('src/main.ts', 'const after = 0;');
    context.filePath = 'D:/repo/src/main.ts';
    expect(verifyFinding(context, candidate({ line: 1, file: context.filePath })).status).toBe('verified');
    expect(verifyFinding(context, candidate({ line: 1 })).status).toBe('verified');
  });

  describe('moderate dual-system verification (RELAXED_VERIFY_OPTIONS)', () => {
    const multiLineSource = () => ({
      ...createSourceDocument(
        'src/service.ts',
        [
          'export function processOrder(user: User | null, items: Item[]) {', // 1
          '  const count = items.length;', // 2
          '  const subtotal = computeSubtotal(items);', // 3
          '  const discount = subtotal * 0.1;', // 4
          '  const total = subtotal - discount;', // 5
          '  return user.charge(total);', // 6 (deletion anchor: null guard deleted right above)
          '  // line 7', // 7
          '  // line 8', // 8
          '  const ok = count > 0;', // 9
          '  const extra = ok ? total : 0;', // 10
          '  const farLine = extra + 1;', // 11
          '}', // 12
        ].join('\n'),
      ),
      changedLines: [4],
      deletionAnchorLines: [6],
    });

    it('accepts findings anchored to deleted guard lines and adjacent ±3 lines', () => {
      const ctx = multiLineSource();
      // Deleted-guard defect on line 6 (exact deletionAnchor)
      expect(
        verifyFinding(
          ctx,
          candidate({ file: 'src/service.ts', line: 6, code: 'return user.charge(total);' }),
          RELAXED_VERIFY_OPTIONS,
        ).status,
      ).toBe('verified');

      // Adjacent cross-line defect within ±3 of changedLine 4 (line 2 -> distance 2)
      expect(
        verifyFinding(
          ctx,
          candidate({ file: 'src/service.ts', line: 2, code: 'const count = items.length;' }),
          RELAXED_VERIFY_OPTIONS,
        ).status,
      ).toBe('verified');

      // Verbatim code shifted by ±2 lines from reported line (anti-off-by-N)
      expect(
        verifyFinding(
          ctx,
          candidate({ file: 'src/service.ts', line: 5, code: 'const discount = subtotal * 0.1;' }),
          RELAXED_VERIFY_OPTIONS,
        ).status,
      ).toBe('verified');

      // Multi-line span overlapping changedLine 4 even though startLine is 2
      expect(
        verifyFinding(
          ctx,
          candidate({
            file: 'src/service.ts',
            line: 2,
            endLine: 4,
            code: 'const subtotal = computeSubtotal(items);',
          }),
          RELAXED_VERIFY_OPTIONS,
        ).status,
      ).toBe('verified');
    });

    it('still strictly rejects hallucinated code, dependency code, and findings >3 lines from edits', () => {
      const ctx = multiLineSource();
      ctx.snippets.push(
        snippet('src/dep.ts', 'const depSecret = 123;', { side: 'head', revision: 'head' }, 'dependency', {
          code: 'related',
          detail: 'Dep',
        })!,
      );

      // Fabricated code MUST be rejected
      expect(
        verifyFinding(
          ctx,
          candidate({ file: 'src/service.ts', line: 4, code: 'const invented = user.hack();' }),
          RELAXED_VERIFY_OPTIONS,
        ),
      ).toMatchObject({ status: 'rejected', reason: 'evidence-not-found' });

      // Code from dependency file MUST be rejected
      expect(
        verifyFinding(
          ctx,
          candidate({ file: 'src/service.ts', line: 4, code: 'const depSecret = 123;' }),
          RELAXED_VERIFY_OPTIONS,
        ),
      ).toMatchObject({ status: 'rejected', reason: 'evidence-not-found' });

      // Verbatim code >3 lines away from reported line (line 4 reporting line 11 code -> distance 7) MUST be rejected
      expect(
        verifyFinding(
          ctx,
          candidate({ file: 'src/service.ts', line: 4, code: 'const farLine = extra + 1;' }),
          RELAXED_VERIFY_OPTIONS,
        ),
      ).toMatchObject({ status: 'rejected', reason: 'evidence-not-found' });

      // Finding >3 lines away from both changedLines(4) and deletionAnchorLines(6) (line 11 -> distance 5) MUST be rejected
      expect(
        verifyFinding(
          ctx,
          candidate({ file: 'src/service.ts', line: 11, code: 'const farLine = extra + 1;' }),
          RELAXED_VERIFY_OPTIONS,
        ),
      ).toMatchObject({ status: 'rejected', reason: 'line-not-changed' });
    });

    it('pure anti-hallucination mode rejects fake/cross-file code while removing scope and line-window limits', () => {
      const ctx = multiLineSource();
      ctx.snippets.push(
        snippet('src/dep.ts', 'const depSecret = 123;', { side: 'head', revision: 'head' }, 'dependency', {
          code: 'related',
          detail: 'Dep',
        })!,
      );

      // Still strictly rejects fabricated code
      expect(
        verifyFinding(
          ctx,
          candidate({ file: 'src/service.ts', line: 4, code: 'const fake = user.bypass();' }),
          ANTI_HALLUCINATION_ONLY_OPTIONS,
        ),
      ).toMatchObject({ status: 'rejected', reason: 'evidence-not-found' });

      // Still strictly rejects cross-file dependency code attributed to target file
      expect(
        verifyFinding(
          ctx,
          candidate({ file: 'src/service.ts', line: 4, code: 'const depSecret = 123;' }),
          ANTI_HALLUCINATION_ONLY_OPTIONS,
        ),
      ).toMatchObject({ status: 'rejected', reason: 'evidence-not-found' });

      // Allows real target-file verbatim code even when >3 lines away from changed lines or line-shifted
      expect(
        verifyFinding(
          ctx,
          candidate({ file: 'src/service.ts', line: 11, code: 'const farLine = extra + 1;' }),
          ANTI_HALLUCINATION_ONLY_OPTIONS,
        ).status,
      ).toBe('verified');
      expect(
        verifyFinding(
          ctx,
          candidate({ file: 'src/service.ts', line: 4, code: 'const farLine = extra + 1;' }),
          ANTI_HALLUCINATION_ONLY_OPTIONS,
        ).status,
      ).toBe('verified');
    });
  });
});
