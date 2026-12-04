import { createHash } from 'node:crypto';
import 'dotenv/config';
import { Context } from 'cordis';
import { AgentRegistry } from '../src/plugins/services/agent-registry.js';
import { LLMService } from '../src/plugins/services/llm.js';
import { ReviewBrainAgent } from '../src/plugins/agents/review-brain-agent.js';

async function main() {
  const ctx = new Context();
  ctx.plugin(AgentRegistry);
  ctx.plugin(LLMService, { provider: 'bcilite' });
  ctx.plugin(ReviewBrainAgent);
  await ctx.start();
  const code = 'export function divide(a: number, b: number) { return a / b; }';
  const hash = createHash('sha256').update(code).digest('hex');
  const result = await ctx.reviewBrainAgent!.review({
    filePath: 'src/math.ts',
    relativePath: 'src/math.ts',
    extension: '.ts',
    policy: { id: 'demo', version: '1.0.0' },
    changedLines: [1],
    diagnostics: [],
    snippets: [{
      id: `file:src/math.ts:head:1-1:${hash.slice(0, 12)}`,
      kind: 'file',
      reason: { code: 'review-target', detail: 'demo' },
      content: code,
      source: { path: 'src/math.ts', side: 'head', revision: 'head', startLine: 1, endLine: 1, contentHash: hash },
    }],
  });
  console.log(JSON.stringify(result, null, 2));
  await ctx.stop();
}

main().catch(console.error);
