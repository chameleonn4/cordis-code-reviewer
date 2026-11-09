import { resolve } from 'node:path';
import { copyFileSync, constants as fsConstants, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';

// 开发环境的 .env 位于仓库根目录；Loader 本身只消费已经存在的进程环境变量。
config({ path: resolve(process.cwd(), '../../.env') });

// Loader 会把运行时配置归一化后写回配置文件，因此使用同目录临时副本。
const sourceConfig = resolve(process.cwd(), 'cordis.yml');
const runtimeConfig = resolve(
  process.cwd(),
  `.cordis.${process.pid}.${randomUUID()}.yml`
);
copyFileSync(sourceConfig, runtimeConfig, fsConstants.COPYFILE_EXCL);
process.env.CORDIS_LOADER_ENTRY = runtimeConfig;

try {
  // 使用 Cordis 官方 CLI 启动入口；插件装配由 @cordisjs/loader 完成。
  const { start } = await import('cordis/cli');
  await start({ name: 'cordis' });
} finally {
  rmSync(runtimeConfig, { force: true });
}
