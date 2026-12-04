/**
 * Dedicated PR-Level Adversarial Critic LLM Service (Cordis Plugin).
 *
 * Uses `bciflash` (reasoning_effort=high) in an isolated child Cordis Context so
 * the fast parallel System-2 file scanner (`bcilite`, concurrency=10) and the
 * single PR-level Skeptical Critic (`bciflash high`, 1 call/PR) never overwrite
 * each other's `ctx.llm` binding while still sharing process-level coordination.
 */

import { Context, Service } from 'cordis';
import { LLMService, type LLMConfig } from './llm.js';

declare module 'cordis' {
  interface Context {
    criticLlm?: CriticLLMService;
  }
}

export class CriticLLMService extends Service<LLMConfig> {
  static [Service.provide] = 'criticLlm';
  private _client?: LLMService;
  private _isolatedCtx?: Context;

  constructor(ctx: Context, config: LLMConfig = {}) {
    super(ctx, {
      provider: 'bciflash',
      ...config,
    });
  }

  get client(): LLMService {
    if (!this._client) {
      this._isolatedCtx = new Context();
      this._client = new LLMService(this._isolatedCtx, this.config);
    }
    return this._client;
  }

  stop() {
    this._client?.stop();
    void this._isolatedCtx?.stop();
    this._client = undefined;
    this._isolatedCtx = undefined;
  }
}

export default CriticLLMService;
