import { resolve } from 'node:path';
import { Context } from 'cordis';
import Loader from '@cordisjs/loader';
import type { HarnessRegistryService } from '../src/plugins/harness/harness-registry.js';
import type { HarnessRuntimeService } from '../src/plugins/harness/harness-runtime.js';
import {
  configureOfficialLoader,
  createRuntimeLoaderConfig,
  getLoaderService,
  stopOfficialLoader,
} from './official-loader.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg) => arg !== '--');
  if (args.includes('--help')) {
    console.log('用法: pnpm harness:inspect -- [--config <cordis.yml>]');
    return;
  }
  let source = resolve('cordis.yml');
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== '--config' || !args[index + 1]) throw new Error(`无效参数: ${args[index]}`);
    source = resolve(args[++index]);
  }
  // Harness inspection needs no model credentials or requests.
  const config = createRuntimeLoaderConfig(source, ['llm']);
  const ctx = new Context();
  let registry: HarnessRegistryService | undefined;
  try {
    ctx.plugin(Loader, { name: 'cordis', filename: config.path });
    configureOfficialLoader(ctx);
    await ctx.start();
    registry = getLoaderService<HarnessRegistryService>(ctx, 'harnessRegistry');
    const runtime = getLoaderService<HarnessRuntimeService>(ctx, 'harnessRuntime');
    const snapshot = runtime.resolve();
    console.log(`Harness：${snapshot.specId}\n配置状态：有效\n`);
    console.log('已加载能力：');
    for (const capability of registry.list()) {
      const selected = capability.kind === 'context' && capability.id === snapshot.context.id;
      console.log(
        `  ${capability.kind} / ${capability.id} / ${capability.version} / ${selected ? '被选中' : '未选中'}`
      );
    }
    console.log('\n当前选择：');
    console.log(`  context / ${snapshot.context.id} / ${snapshot.context.version}`);
    for (const [key, value] of Object.entries(snapshot.context.config))
      console.log(`  ${key}：${JSON.stringify(value)}`);
    console.log(`\n运行身份：\n  identityHash：${snapshot.identityHash}`);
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
  if (registry?.list().length) throw new Error('Harness 退出后仍存在注册项');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
