import { config } from 'dotenv';
import { resolve } from 'node:path';
import { Context } from 'cordis';
import type { ReviewBaselineVariant } from '../src/plugins/services/review-baseline.js';
import { configureOfficialLoader, createRuntimeLoaderConfig, getLoaderService, stopOfficialLoader } from './official-loader.js';
import type { GitService } from '../src/plugins/services/git.js';
import type { ReviewBaselineService } from '../src/plugins/services/review-baseline.js';

config({ path: resolve(process.cwd(), '../../.env') });

interface Options {
  repo: string;
  base: string;
  head?: string;
  variant: ReviewBaselineVariant;
  configPath: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    repo: process.cwd(),
    base: '',
    variant: 'single-model',
    configPath: resolve(process.cwd(), 'cordis.yml'),
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--repo') options.repo = resolve(argv[++index] ?? '');
    else if (arg === '--base') options.base = argv[++index] ?? '';
    else if (arg === '--head') options.head = argv[++index];
    else if (arg === '--config') options.configPath = resolve(argv[++index] ?? '');
    else if (arg === '--variant') {
      const variant = argv[++index];
      if (
        variant !== 'single-model' &&
        variant !== 'single-model-no-method' &&
        variant !== 'four-generic-calls' &&
        variant !== 'four-generic-calls-no-method'
      ) {
        throw new Error('--variant 必须选择 single-model 或 four-generic-calls 的带/不带方法版本');
      }
      options.variant = variant;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        '用法: pnpm review:baseline -- --base <commit> [--head <commit>] [--repo <path>] [--config <cordis.yml>] [--variant single-model|single-model-no-method|four-generic-calls|four-generic-calls-no-method]'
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
  const runtimeConfig = createRuntimeLoaderConfig(
    options.configPath,
    options.variant.endsWith('-no-method') ? ['methodMemory'] : [],
  );
  process.env.CORDIS_REVIEW_REPO = options.repo;
  const ctx = new Context();
  try {
    ctx.plugin(Loader, { name: 'cordis', filename: runtimeConfig.path });
    configureOfficialLoader(ctx);
    await ctx.start();
    const git = getLoaderService<GitService>(ctx, 'git');
    const reviewBaseline = getLoaderService<ReviewBaselineService>(ctx, 'reviewBaseline');
    const diff = await git.getDiff(options.base, options.head);
    const result = await reviewBaseline.run(diff, options.variant);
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
