import { readFileSync } from 'node:fs';
import { atomicJson } from './benchmark-checkpoint.js';

export interface RunControlRequest {
  action: 'pause' | 'resume';
  requestedAt: string;
}

export function readRunControl(reportPath: string): RunControlRequest | undefined {
  try {
    const value = JSON.parse(readFileSync(`${reportPath}.control`, 'utf8')) as RunControlRequest;
    if (['pause', 'resume'].includes(value.action) && typeof value.requestedAt === 'string') return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return undefined;
}

export function requestRunControl(reportPath: string, action: RunControlRequest['action']): RunControlRequest {
  const request = { action, requestedAt: new Date().toISOString() };
  atomicJson(`${reportPath}.control`, request);
  return request;
}

/** Keep the worker and its recovery points alive while dispatch is paused. */
export class BenchmarkRunControl {
  private request?: RunControlRequest;
  private waiters: Array<() => void> = [];
  private timer: ReturnType<typeof setInterval>;

  constructor(
    readonly reportPath: string,
    private readonly applyPause: (paused: boolean) => void,
    onError: (error: unknown) => void = () => {},
  ) {
    this.sync();
    // Referenced intentionally: a paused worker must stay alive without active model requests.
    this.timer = setInterval(() => { try { this.sync(); } catch (error) { onError(error); } }, 200);
  }

  get paused(): boolean { return this.request?.action === 'pause'; }
  get requestedAt(): string | undefined { return this.request?.requestedAt; }

  private sync(): void {
    const request = readRunControl(this.reportPath);
    if (!request || (request.action === this.request?.action && request.requestedAt === this.request?.requestedAt)) return;
    this.request = request;
    this.applyPause(this.paused);
    if (!this.paused) this.waiters.splice(0).forEach((resolve) => resolve());
  }

  async waitForResume(): Promise<void> {
    this.sync();
    if (this.paused) await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  dispose(): void { clearInterval(this.timer); }
}
