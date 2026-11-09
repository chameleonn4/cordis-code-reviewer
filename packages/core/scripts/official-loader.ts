import { createRequire } from 'node:module';
import { copyFileSync, readFileSync, readdirSync, rmSync, writeFileSync, constants as fsConstants } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Context } from 'cordis';

const require = createRequire(import.meta.url);

interface LoaderConfigEntry {
  id?: string;
  disabled?: boolean;
  [key: string]: unknown;
}

interface YamlModule {
  load(source: string): unknown;
  dump(value: unknown, options?: Record<string, unknown>): string;
}

function getLoaderYaml(): YamlModule {
  const loaderEntry = require.resolve('@cordisjs/loader');
  return createRequire(loaderEntry)('js-yaml') as YamlModule;
}

/** Keep Loader's runtime config normalization from rewriting the source config. */
export function createRuntimeLoaderConfig(
  sourcePath: string,
  disabledPluginIds: string[] = [],
): { path: string; dispose: () => void } {
  const directory = dirname(sourcePath);
  const prefix = `.${basename(sourcePath, extname(sourcePath))}.`;
  const suffix = extname(sourcePath);
  const stalePattern = new RegExp(
    `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)\\.[0-9a-f-]+${suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
    'i'
  );
  for (const entry of readdirSync(directory)) {
    const match = stalePattern.exec(entry);
    if (!match) continue;
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        rmSync(join(directory, entry), { force: true });
      }
    }
  }
  const path = join(
    directory,
    `${prefix}${process.pid}.${randomUUID()}${suffix}`
  );
  if (disabledPluginIds.length === 0) {
    copyFileSync(sourcePath, path, fsConstants.COPYFILE_EXCL);
  } else {
    const yaml = getLoaderYaml();
    const config = yaml.load(readFileSync(sourcePath, 'utf8'));
    if (!Array.isArray(config)) throw new Error(`Cordis 配置必须是插件条目数组: ${sourcePath}`);
    const entries = config as LoaderConfigEntry[];
    for (const pluginId of disabledPluginIds) {
      const entry = entries.find((candidate) => candidate.id === pluginId);
      if (entry) entry.disabled = true;
    }
    writeFileSync(path, yaml.dump(entries, { noRefs: true, lineWidth: -1 }), {
      encoding: 'utf8',
      flag: 'wx',
    });
  }
  const dispose = () => {
    try {
      rmSync(path, { force: true });
    } catch {
      // Process shutdown must not be interrupted by best-effort temp cleanup.
    }
    process.removeListener('exit', dispose);
  };
  process.once('exit', dispose);
  return {
    path,
    dispose,
  };
}

/** Mirrors Cordis CLI's Node ESM resolver setup for direct Loader-plugin use. */
export function configureOfficialLoader(ctx: Context): void {
  const loader = ctx.get('loader') as { internal?: unknown } | undefined;
  if (!loader) throw new Error('Cordis Loader 插件未注册到根 Context');
  const resolvers = [
    () =>
      (
        require('internal/modules/esm/loader') as { getOrInitializeCascadedLoader(): unknown }
      ).getOrInitializeCascadedLoader(),
    () => (require('internal/process/esm_loader') as { esmLoader: unknown }).esmLoader,
  ];
  for (const resolve of resolvers) {
    try {
      loader.internal = resolve();
      return;
    } catch {
      // Try the alternate internal Node resolver used by supported Node versions.
    }
  }
  throw new Error('Cordis Loader requires Node --expose-internals; use the provided pnpm script');
}

export async function stopOfficialLoader(ctx: Context): Promise<void> {
  const loader = ctx.get('loader') as { stop?: () => void | Promise<void> } | undefined;
  await loader?.stop?.();
}

/** Resolve a service from the Loader entry that owns it, preserving Cordis isolation. */
export function getLoaderService<T>(ctx: Context, serviceName: string): T {
  const loader = ctx.get('loader') as
    { entries(): Iterable<{ id: string; context: Context }> } | undefined;
  const entry =
    loader && [...loader.entries()].find((candidate) => candidate.context.get(serviceName));
  const service: unknown = entry?.context.get(serviceName);
  if (!service) {
    const entryIds = loader
      ? [...loader.entries()].map((candidate) => candidate.id).join(', ')
      : 'Loader unavailable';
    throw new Error(`Cordis Loader 未提供服务 ${serviceName}; entries: ${entryIds}`);
  }
  return service as T;
}
