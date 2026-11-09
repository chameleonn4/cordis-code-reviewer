import { config } from 'dotenv';
import { resolve } from 'node:path';
import { Context } from 'cordis';
import { SecurityAgent } from '../src/plugins/agents/security-agent.js';
import { AgentPool } from '../src/plugins/services/agent-pool.js';
import { AgentRegistry } from '../src/plugins/services/agent-registry.js';
import { LLMService } from '../src/plugins/services/llm.js';
import type { AgentContext } from '../src/types/agent.js';

config({ path: resolve(process.cwd(), '../../.env') });

function makeContext(index: number): AgentContext {
  const content = `export function load${index}(input: string) { return db.query("SELECT * FROM users WHERE id = '" + input + "'"); }`;
  return {
    filePath: `demo/vulnerable-query-${index}.ts`,
    relativePath: `demo/vulnerable-query-${index}.ts`,
    content,
    extension: '.ts',
    lines: 1,
    size: Buffer.byteLength(content, 'utf8'),
  };
}

async function main(): Promise<void> {
  const ctx = new Context();
  ctx.plugin(AgentRegistry);
  ctx.plugin(LLMService, { provider: 'bciflash' });
  ctx.plugin(SecurityAgent);

  try {
    await ctx.start();
    const pool = new AgentPool(ctx.securityAgent!, 2);
    const results = await Promise.all(Array.from({ length: 5 }, (_, index) => pool.review(makeContext(index))));
    console.log(JSON.stringify({ results, stats: pool.getStats() }, null, 2));
  } finally {
    await ctx.stop();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
