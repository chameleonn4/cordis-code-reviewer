/**
 * 信号量 - 控制并发数量
 *
 * 用途：限制同时执行的任务数量
 * 原理：维护一定数量的"令牌"，任务执行前必须获取令牌，执行后归还
 */
export class Semaphore {
  /** 可用的令牌数 */
  private permits: number;

  /** 最大令牌数（初始化时设置） */
  private readonly maxPermits: number;

  /** 等待队列：存储等待令牌的resolve函数 */
  private waitQueue: Array<() => void> = [];

  constructor(permits: number) {
    if (permits <= 0) {
      throw new Error('Semaphore permits must be greater than 0');
    }
    this.permits = permits;
    this.maxPermits = permits;
  }

  /**
   * 获取令牌
   * - 如果有可用令牌，立即返回
   * - 如果没有，加入等待队列，直到有令牌被释放
   */
  async acquire(): Promise<void> {
    if (this.permits > 0) {
      this.permits--;
      return Promise.resolve();
    }

    // 没有可用令牌，创建一个Promise加入等待队列
    return new Promise<void>((resolve) => {
      this.waitQueue.push(resolve);
    });
  }

  /**
   * 释放令牌
   * - 如果有任务在等待，直接给它
   * - 否则，归还令牌到池中
   */
  release(): void {
    if (this.waitQueue.length > 0) {
      // 有任务在等待，直接唤醒队列中的第一个
      const resolve = this.waitQueue.shift()!;
      resolve();
    } else {
      // 没人等待，归还令牌
      this.permits++;
    }
  }

  /**
   * 获取当前可用的令牌数
   */
  get available(): number {
    return this.permits;
  }

  /**
   * 获取最大令牌数
   */
  get max(): number {
    return this.maxPermits;
  }

  /**
   * 获取等待队列长度
   */
  get waitingCount(): number {
    return this.waitQueue.length;
  }

  /**
   * 获取状态信息
   */
  getStatus() {
    return {
      available: this.permits,
      waiting: this.waitQueue.length,
    };
  }
}
