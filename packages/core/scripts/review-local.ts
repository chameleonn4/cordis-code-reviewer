import { config } from 'dotenv';
import { resolve } from 'node:path';
import { Context } from 'cordis';
import { configureOfficialLoader, createRuntimeLoaderConfig, getLoaderService, requireMethodMemory, stopOfficialLoader } from './official-loader.js';
import type { GitService } from '../src/plugins/services/git.js';
import type { AgentManager } from '../src/plugins/services/agent-manager.js';

config({ path: resolve(process.cwd(), '../../.env') });

interface Options {
  repo: string;
  base: string;
  head?: string;
  configPath: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    repo: process.cwd(),
    base: '',
    configPath: resolve(process.cwd(), 'cordis.yml'),
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--repo') options.repo = resolve(argv[++index] ?? '');
    else if (arg === '--base') options.base = argv[++index] ?? '';
    else if (arg === '--head') options.head = argv[++index];
    else if (arg === '--config') options.configPath = resolve(argv[++index] ?? '');
    else if (arg === '--help' || arg === '-h') {
      console.log(
        '用法: pnpm review:local -- --base <commit> [--head <commit>] [--repo <path>] [--config <cordis.yml>]'
      );
      process.exit(0);
    }
  }
  if (!options.base) throw new Error('必须提供 --base <commit>');
  return options;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const { default: Loader } = await import('@cordisjs/loader');
  const runtimeConfig = createRuntimeLoaderConfig(options.configPath);
  process.env.CORDIS_REVIEW_REPO = options.repo;
  const ctx = new Context();

  try {
    ctx.plugin(Loader, { name: 'cordis', filename: runtimeConfig.path });
    configureOfficialLoader(ctx);
    await ctx.start();
    requireMethodMemory(ctx);
    const git = getLoaderService<GitService>(ctx, 'git');
    const agentManager = getLoaderService<AgentManager>(ctx, 'agentManager');
    const diff = await git.getDiff(options.base, options.head);
    const result = await agentManager.reviewPullRequest(diff);
    console.log(JSON.stringify(result, null, 2));
    if (!result.success) process.exitCode = 2;
  } finally {
    try {
      await ctx.stop();
    } finally {
      try {
        await stopOfficialLoader(ctx);
      } finally {
        runtimeConfig.dispose();
      }
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
