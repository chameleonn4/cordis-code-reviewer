/**
 * Independent Heterogeneous Judge LLM Service (Cordis Plugin).
 *
 * Uses `bcilabpro` (DeepSeek 4.1 Flash via lab gateway) strictly isolated from the
 * review brain (`bcilite`, MiniMax 3.1 Flash) via a dedicated child Cordis Context
 * so `ctx.llm` is never overwritten, while still sharing the process-level 429
 * cooldown & concurrency coordinator.
 */

import { Context, Service } from 'cordis';
import { LLMService, type LLMConfig } from './llm.js';

declare module 'cordis' {
  interface Context {
    judgeLlm?: JudgeLLMService;
  }
}

export class JudgeLLMService extends Service<LLMConfig> {
  static [Service.provide] = 'judgeLlm';
  private _client?: LLMService;
  private _isolatedCtx?: Context;

  constructor(ctx: Context, config: LLMConfig = {}) {
    super(ctx, {
      provider: 'bcilabpro',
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

export default JudgeLLMService;
