import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Context } from 'cordis';
import Loader from '@cordisjs/loader';
import type { GitService } from '../src/plugins/services/git.js';
import type { ContextProvider } from '../src/plugins/services/context-provider.js';
import type { HarnessRuntimeService } from '../src/plugins/harness/harness-runtime.js';
import { renderContext, traceContext } from '../src/context/document.js';
import {
  configureOfficialLoader,
  createRuntimeLoaderConfig,
  getLoaderService,
  stopOfficialLoader,
} from './official-loader.js';

function options(args: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  const keys = ['--repo', '--base', '--head', '--config', '--policy', '--output'];
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!keys.includes(key) || !value || value.startsWith('--'))
      throw new Error(`无效参数: ${key}`);
    result[key.slice(2)] = value;
  }
  if (!result.base)
    throw new Error(
      '用法: pnpm context:inspect --base <commit> [--head <commit>] [--repo <path>] [--policy diff-only|file|related-file|evidence-first] [--config <yaml>] [--output <json>]'
    );
  return result;
}

async function main(): Promise<void> {
  const args = options(process.argv.slice(2).filter((arg) => arg !== '--'));
  const config = createRuntimeLoaderConfig(resolve(args.config ?? 'cordis.yml'), ['llm']);
  const ctx = new Context();
  try {
    ctx.plugin(Loader, { name: 'cordis', filename: config.path });
    configureOfficialLoader(ctx);
    await ctx.start();
    const runtime = getLoaderService<HarnessRuntimeService>(ctx, 'harnessRuntime');
    if (args.policy)
      runtime.config.spec.context = { id: args.policy, version: '1.0.0', config: {} };
    const provider = getLoaderService<ContextProvider>(ctx, 'contextProvider');
    const git = getLoaderService<GitService>(ctx, 'git');
    const diff = await git.getDiff(args.base, args.head, resolve(args.repo ?? '.'));
    const run = await provider.bindReview();
    try {
      const contexts = [];
      for (const change of diff.files) {
        const document = await provider.createFileContext(change, diff, run);
        contexts.push({
          document,
          trace: traceContext(document),
          rendered: renderContext(document),
        });
      }
      const output = JSON.stringify(
        { harness: run.snapshot, repositoryPath: diff.repositoryPath, contexts },
        null,
        2
      );
      if (args.output) {
        const path = resolve(args.output);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, output + '\n');
        console.log(`已生成 ${contexts.length} 个文件上下文: ${path}`);
      } else console.log(output);
    } finally {
      run.release();
    }
  } finally {
    try {
      await ctx.stop();
    } finally {
      try {
        await stopOfficialLoader(ctx);
      } finally {
        config.dispose();
      }
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
