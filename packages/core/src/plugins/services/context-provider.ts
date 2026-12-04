import { Context, Service } from 'cordis';
import type { AgentContext } from '../../types/agent.js';
import type { BoundHarness } from '../../types/harness.js';
import type { GitDiffInfo, GitFileChange } from './git.js';
import type {} from '../harness/harness-runtime.js';

declare module 'cordis' {
  interface Context { contextProvider: ContextProvider; }
}

/** Both review entry points consume the same task-bound context strategy. */
export class ContextProvider extends Service<Record<string, never>> {
  static [Service.provide] = 'contextProvider';
  static inject = ['harnessRuntime'];

  constructor(ctx: Context, config: Record<string, never> = {}) {
    super(ctx, config);
    if (Object.keys(config).length) throw new Error('上下文配置必须位于 harnessRuntime.spec.context.config');
  }

  bindReview(): Promise<BoundHarness> { return this.ctx.harnessRuntime.bindAsync(); }

  createFileContext(change: GitFileChange, diff: GitDiffInfo, run: BoundHarness): Promise<AgentContext> {
    return run.createFileContext(change, diff);
  }
}

export default ContextProvider;
