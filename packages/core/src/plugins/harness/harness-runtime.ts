import { createHash } from 'node:crypto';
import { Context, Service } from 'cordis';
import type {
  BoundHarness,
  HarnessConfig,
  HarnessSpec,
  ResolvedHarness,
} from '../../types/harness.js';
import type {} from './harness-registry.js';
import type {} from './harness-lifecycle.js';

export interface HarnessRuntimeConfig {
  spec: HarnessSpec;
}

declare module 'cordis' {
  interface Context {
    harnessRuntime: HarnessRuntimeService;
  }
}

/** Canonical JSON rejects values that cannot represent reproducible configuration. */
function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isPlainRecord(value)) return canonicalRecord(value);
  throw new Error('Harness 配置必须为有限 JSON 数据');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype);
}

function canonicalRecord(value: Record<string, unknown>): string {
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
    .join(',')}}`;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

export class HarnessRuntimeService extends Service<HarnessRuntimeConfig> {
  static [Service.provide] = 'harnessRuntime';
  static inject = ['harnessRegistry', 'harnessLifecycle'];

  constructor(ctx: Context, config: HarnessRuntimeConfig) {
    super(ctx, config);
    this.validateSpec(config?.spec);
  }

  resolve(): ResolvedHarness {
    const spec = this.config.spec;
    this.validateSpec(spec);
    const provider = this.ctx.harnessRegistry.get('context', spec.context.id);
    if (!provider) throw new Error(`Harness 缺少插件能力: context/${spec.context.id}`);
    if (provider.descriptor.version !== spec.context.version) {
      throw new Error(
        `Harness 插件版本不符: context/${spec.context.id} 需要 ${spec.context.version}，已装载 ${provider.descriptor.version}`
      );
    }
    for (const dependency of provider.descriptor.requiredServices ?? []) {
      if (!this.ctx.get(dependency))
        throw new Error(`Harness 插件 context/${spec.context.id} 缺少依赖: ${dependency}`);
    }
    // Round-trip through canonical JSON detaches all nested objects from mutable Loader configuration.
    const config = JSON.parse(
      canonical({ ...provider.descriptor.defaultConfig, ...spec.context.config })
    ) as HarnessConfig;
    try {
      provider.validateConfig(config);
    } catch (error) {
      throw new Error(
        `Harness 插件 context/${spec.context.id} 配置无效: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    const context = { id: provider.descriptor.id, version: provider.descriptor.version, config };
    const identityHash = createHash('sha256')
      .update(canonical({ schemaVersion: 1, context }))
      .digest('hex');
    return deepFreeze({ schemaVersion: 1, specId: spec.id, context, identityHash });
  }

  bind(): BoundHarness {
    return this.bindAdmitted(this.ctx.harnessLifecycle.enter());
  }

  async bindAsync(): Promise<BoundHarness> {
    return this.bindAdmitted(await this.ctx.harnessLifecycle.waitForAdmission());
  }

  private bindAdmitted(finish: () => void): BoundHarness {
    try {
      return this.createBinding(finish);
    } catch (error) {
      finish();
      throw error;
    }
  }

  private createBinding(finish: () => void): BoundHarness {
    const snapshot = this.resolve();
    const lease = this.ctx.harnessRegistry.acquire('context', snapshot.context.id);
    let released = false;
    this.ctx.logger('harness-runtime').info('审查绑定 Harness', {
      specId: snapshot.specId,
      identityHash: snapshot.identityHash,
      context: snapshot.context,
    });
    return Object.freeze({
      snapshot,
      createFileContext: async (change, diff) => {
        if (released) throw new Error(`Harness 任务已结束: ${snapshot.specId}`);
        try {
          const document = await lease.provider.createFileContext(change, diff, snapshot.context.config);
          return deepFreeze({ ...document, policy: { id: snapshot.context.id, version: snapshot.context.version } });
        } catch (error) {
          throw new Error(
            `Harness 插件 context/${snapshot.context.id}@${snapshot.context.version} 执行失败: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      },
      release: () => {
        if (released) return;
        released = true;
        lease.release();
        finish();
      },
    } satisfies BoundHarness);
  }

  private validateSpec(spec: HarnessSpec | undefined): asserts spec is HarnessSpec {
    if (!isValidHarnessSpec(spec)) throw new Error('Harness 配置无效：需要 schemaVersion: 1、id、context.id/version/config');
  }
}

function isValidHarnessSpec(spec: HarnessSpec | undefined): spec is HarnessSpec {
  return Boolean(spec && spec.schemaVersion === 1 && nonEmptyString(spec.id) && isValidContextSpec(spec.context));
}

function isValidContextSpec(context: HarnessSpec['context'] | undefined): boolean {
  return Boolean(context && nonEmptyString(context.id) && nonEmptyString(context.version) && isPlainRecord(context.config));
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export default HarnessRuntimeService;
