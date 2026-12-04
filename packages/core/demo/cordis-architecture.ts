import { Context } from 'cordis';
import { AgentRegistry } from '../src/plugins/services/agent-registry.js';
import { AgentManager } from '../src/plugins/services/agent-manager.js';
import { LLMService } from '../src/plugins/services/llm.js';
import { ReviewBrainAgent } from '../src/plugins/agents/review-brain-agent.js';
import { Sys1DecisionService } from '../src/plugins/services/sys1-decision.js';

async function main() {
  const ctx = new Context();
  ctx.plugin(AgentRegistry);
  ctx.plugin(LLMService, { provider: 'bcilite' });
  ctx.plugin(Sys1DecisionService, { enabled: false });
  ctx.plugin(ReviewBrainAgent);
  ctx.plugin(AgentManager, { defaultConcurrency: 4 });
  await ctx.start();
  console.log('Loaded agents:', ctx.agentManager.getAgentMetadata());
  await ctx.stop();
}

main().catch(console.error);
