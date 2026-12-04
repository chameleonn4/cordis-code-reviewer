import { describe, expect, it } from 'vitest';
import { createSourceDocument, snippet } from '../src/context/document.js';
import { verifyFinding } from '../src/plugins/services/evidence-verifier.js';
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
});
