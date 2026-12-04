import { Context } from 'cordis';
import { AgentRegistry } from '../src/plugins/services/agent-registry.js';
import { AgentPool } from '../src/plugins/services/agent-pool.js';
import { LLMService } from '../src/plugins/services/llm.js';
import { ReviewBrainAgent } from '../src/plugins/agents/review-brain-agent.js';

async function main() {
  const ctx = new Context();
  ctx.plugin(AgentRegistry);
  ctx.plugin(LLMService, { provider: 'bcilite', apiKey: 'demo-key' });
  ctx.plugin(ReviewBrainAgent);
  await ctx.start();
  const pool = new AgentPool(ctx.reviewBrainAgent!, 2);
  console.log('AgentPool initialized:', pool.agentId, 'concurrency:', pool.getConcurrency());
  await ctx.stop();
}

main().catch(console.error);
