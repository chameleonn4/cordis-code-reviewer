import { Context, Service } from 'cordis';
import type {
  HarnessContextStrategy,
  HarnessPluginDescriptor,
  HarnessPluginKind,
} from '../../types/harness.js';

interface Registration {
  provider: HarnessContextStrategy;
  active: number;
  retiring: boolean;
  drained?: () => void;
  disposal?: Promise<void>;
}

declare module 'cordis' {
  interface Context {
    harnessRegistry: HarnessRegistryService;
  }
}

/** One registry per Cordis root. A task lease keeps its provider alive until it ends. */
export class HarnessRegistryService extends Service {
  private readonly providers = new Map<string, Registration>();
  private stopping = false;

  constructor(ctx: Context) {
    super(ctx, 'harnessRegistry', true);
    ctx.effect(() => () => {
      this.stopping = true;
      return Promise.all(
        [...this.providers.entries()].map(([key, entry]) => this.retire(key, entry))
      ).then(() => {});
    });
  }

  register(provider: HarnessContextStrategy): () => void | Promise<void> {
    const { kind, id, version } = provider.descriptor;
    if (this.stopping) throw new Error('Harness Registry 已停止');
    if (kind !== 'context' || !id || !version) throw new Error('Harness 插件描述无效');
    const key = `${kind}/${id}`;
    if (this.providers.has(key)) throw new Error(`Harness 插件重复注册: ${key}`);
    const entry: Registration = { provider, active: 0, retiring: false };
    this.providers.set(key, entry);
    return () => this.retire(key, entry);
  }

  get(kind: HarnessPluginKind, id: string): HarnessContextStrategy | undefined {
    const entry = this.providers.get(`${kind}/${id}`);
    return entry && !entry.retiring ? entry.provider : undefined;
  }

  list(): HarnessPluginDescriptor[] {
    return [...this.providers.values()]
      .filter((entry) => !entry.retiring)
      .map((entry) => structuredClone(entry.provider.descriptor));
  }

  acquire(kind: HarnessPluginKind, id: string) {
    const key = `${kind}/${id}`;
    const entry = this.providers.get(key);
    if (!entry || entry.retiring) throw new Error(`Harness 缺少插件能力: ${key}`);
    entry.active++;
    let released = false;
    return {
      provider: entry.provider,
      release: () => {
        if (released) return;
        released = true;
        entry.active--;
        if (!entry.active && entry.retiring) this.remove(key, entry);
      },
    };
  }

  private retire(key: string, entry: Registration): void | Promise<void> {
    if (this.providers.get(key) !== entry) return;
    entry.retiring = true;
    if (!entry.active) return this.remove(key, entry);
    return (entry.disposal ??= new Promise<void>((resolve) => {
      entry.drained = resolve;
    }));
  }

  private remove(key: string, entry: Registration): void {
    if (this.providers.get(key) === entry) this.providers.delete(key);
    entry.drained?.();
  }
}

export default HarnessRegistryService;
