import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { FindingCategory } from '../src/types/index.js';
import type { AgentContext } from '../src/types/agent.js';
import { MethodMemoryService } from '../src/plugins/services/method-memory.js';

describe('MethodMemoryService', () => {
  let ctx: Context | undefined;
  afterEach(async () => {
    await ctx?.stop();
    ctx = undefined;
  });

  it('retrieves versioned methods by category, language, and changed code without storing findings', async () => {
    ctx = new Context();
    ctx.plugin(MethodMemoryService);
    await ctx.start();
    const reviewContext: AgentContext = {
      filePath: 'src/query.ts',
      relativePath: 'src/query.ts',
      extension: '.ts',
      content: 'db.query(`SELECT * FROM users WHERE id = ${id}`);',
      lines: 1,
      size: 52,
      changedLines: [1],
      diff: '+db.query(`SELECT * FROM users WHERE id = ${id}`);',
      contextLevel: 'file',
    };
    const result = ctx.methodMemory.findApplicable(reviewContext, FindingCategory.SECURITY_VULNERABILITY);

    expect(result.catalogVersion).toBe('1.0.0');
    expect(result.methods.map((method) => method.id)).toContain('security.untrusted-data-to-sink.v1');
    expect(result.methods.every((method) => method.category === FindingCategory.SECURITY_VULNERABILITY)).toBe(true);
    expect(result.methods.every((method) => method.steps.length && method.requiredEvidence.length && method.falsePositives.length && method.source.url)).toBe(true);
  });
});
