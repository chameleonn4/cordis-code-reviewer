import { config } from 'dotenv';
import { resolve } from 'node:path';
import { Context } from 'cordis';
import { SecurityAgent } from '../src/plugins/agents/security-agent.js';
import { AgentRegistry } from '../src/plugins/services/agent-registry.js';
import { LLMService } from '../src/plugins/services/llm.js';

config({ path: resolve(process.cwd(), '../../.env') });

async function main(): Promise<void> {
  const ctx = new Context();
  ctx.plugin(AgentRegistry);
  ctx.plugin(LLMService, { provider: 'bciflash' });
  ctx.plugin(SecurityAgent);

  try {
    await ctx.start();
    const result = await ctx.securityAgent!.review({
      filePath: 'demo/vulnerable-query.ts',
      relativePath: 'demo/vulnerable-query.ts',
      content: `export async function findUser(db: { query(sql: string): Promise<unknown> }, id: string) {
  return db.query("SELECT * FROM users WHERE id = '" + id + "'");
}`,
      extension: '.ts',
      lines: 3,
      size: 130,
    });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await ctx.stop();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
