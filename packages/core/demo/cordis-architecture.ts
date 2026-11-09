import { config } from 'dotenv';
import { resolve } from 'node:path';
import { Context } from 'cordis';
import { DefectAgent } from '../src/plugins/agents/defect-agent.js';
import { MaintainabilityAgent } from '../src/plugins/agents/maintainability-agent.js';
import { PerformanceAgent } from '../src/plugins/agents/performance-agent.js';
import { SecurityAgent } from '../src/plugins/agents/security-agent.js';
import { AgentManager } from '../src/plugins/services/agent-manager.js';
import { AgentRegistry } from '../src/plugins/services/agent-registry.js';
import { ContextProvider } from '../src/plugins/services/context-provider.js';
import { GitService } from '../src/plugins/services/git.js';
import { LLMService } from '../src/plugins/services/llm.js';
import { MethodMemoryService } from '../src/plugins/services/method-memory.js';
import { ReviewAggregator } from '../src/plugins/services/review-aggregator.js';

config({ path: resolve(process.cwd(), '../../.env') });

async function main(): Promise<void> {
  const ctx = new Context();
  ctx.plugin(AgentRegistry);
  ctx.plugin(GitService, { repoPath: process.cwd() });
  ctx.plugin(ContextProvider);
  ctx.plugin(ReviewAggregator);
  ctx.plugin(MethodMemoryService);
  ctx.plugin(LLMService, { provider: 'bciflash' });
  ctx.plugin(DefectAgent);
  ctx.plugin(SecurityAgent);
  ctx.plugin(MaintainabilityAgent);
  ctx.plugin(PerformanceAgent);
  ctx.plugin(AgentManager, { defaultConcurrency: 2 });

  try {
    await ctx.start();
    const results = await ctx.agentManager.reviewFile({
      filePath: 'demo/vulnerable-query.ts',
      relativePath: 'demo/vulnerable-query.ts',
      content: `export async function findUser(db: { query(sql: string): Promise<unknown> }, id: string) {
  return db.query("SELECT * FROM users WHERE id = '" + id + "'");
}`,
      extension: '.ts',
      lines: 3,
      size: 130,
      contextLevel: 'file',
    });

    console.log(JSON.stringify(results, null, 2));
  } finally {
    await ctx.stop();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
