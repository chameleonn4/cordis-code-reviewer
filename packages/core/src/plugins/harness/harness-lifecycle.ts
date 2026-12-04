import { Context, Service } from 'cordis';

declare module 'cordis' {
  interface Context {
    harnessLifecycle: HarnessLifecycleService;
  }
}

/** One admission gate per root; only a drained gate may change plugin resources. */
export class HarnessLifecycleService extends Service {
  private active = 0;
  private pending = 0;
  private stopped = false;
  private failure?: Error;
  private tail = Promise.resolve();
  private wake!: () => void;
  private changed = this.signal();

  constructor(ctx: Context) {
    super(ctx, 'harnessLifecycle', true);
    ctx.effect(() => () => {
      this.stopped = true;
      this.notify();
    });
  }

  enter(): () => void {
    this.assertRunning();
    if (this.pending) throw new Error('Harness 插件正在变更，请等待任务准入');
    if (this.failure) throw this.failure;
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      this.notify();
    };
  }

  async waitForAdmission(): Promise<() => void> {
    this.assertRunning();
    while (this.pending) {
      await this.changed;
      this.assertRunning();
    }
    return this.enter();
  }

  change(action: () => void | Promise<void>, validate: () => void): Promise<void> {
    this.assertRunning();
    this.pending++;
    const result = this.tail.then(() => this.performChange(action, validate));
    this.tail = result.catch(() => {});
    return result;
  }

  private async performChange(action: () => void | Promise<void>, validate: () => void) {
    try {
      this.assertRunning();
      while (this.active) {
        await this.changed;
        this.assertRunning();
      }
      await action();
      this.assertRunning();
      validate();
      this.failure = undefined;
    } catch (error) {
      this.failure = error instanceof Error ? error : new Error(String(error));
      throw this.failure;
    } finally {
      this.pending--;
      this.notify();
    }
  }

  private assertRunning() {
    if (this.stopped) throw new Error('Harness 生命周期已停止');
  }

  private signal() {
    return new Promise<void>((resolve) => { this.wake = resolve; });
  }

  private notify() {
    const wake = this.wake;
    this.changed = this.signal();
    wake();
  }
}

export default HarnessLifecycleService;
