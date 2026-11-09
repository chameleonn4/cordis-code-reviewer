import { Context, Service } from 'cordis';
import { createHash } from 'node:crypto';
import type { LLMRequest, LLMResponse } from '../../types/index.js';

interface SharedRequestWaiter {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  signal: AbortSignal;
  onAbort: () => void;
}

interface SharedRequestCoordinator {
  maxConcurrentRequests: number;
  activeRequests: number;
  cooldownUntil: number;
  waiters: SharedRequestWaiter[];
  members: Map<symbol, number>;
  cooldownTimer?: ReturnType<typeof setTimeout>;
}

const sharedRequestCoordinators = new Map<string, SharedRequestCoordinator>();

function coordinatorKey(baseURL: string, apiKey: string): string {
  return `${baseURL.replace(/\/+$/, '')}\u0000${createHash('sha256').update(apiKey).digest('hex')}`;
}

function drainCoordinator(coordinator: SharedRequestCoordinator): void {
  if (coordinator.cooldownUntil > Date.now()) {
    if (!coordinator.cooldownTimer) {
      coordinator.cooldownTimer = setTimeout(() => {
        coordinator.cooldownTimer = undefined;
        drainCoordinator(coordinator);
      }, coordinator.cooldownUntil - Date.now());
      coordinator.cooldownTimer.unref?.();
    }
    return;
  }
  coordinator.cooldownTimer = undefined;
  while (
    coordinator.activeRequests < coordinator.maxConcurrentRequests &&
    coordinator.waiters.length > 0
  ) {
    const waiter = coordinator.waiters.shift()!;
    waiter.signal.removeEventListener('abort', waiter.onAbort);
    if (waiter.signal.aborted) continue;
    coordinator.activeRequests++;
    waiter.resolve(createSharedPermit(coordinator));
  }
}

function createSharedPermit(coordinator: SharedRequestCoordinator): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    coordinator.activeRequests = Math.max(0, coordinator.activeRequests - 1);
    drainCoordinator(coordinator);
  };
}

function acquireSharedCoordinator(
  key: string,
  maxConcurrentRequests: number,
): { coordinator: SharedRequestCoordinator; memberId: symbol } {
  let coordinator = sharedRequestCoordinators.get(key);
  if (!coordinator) {
    coordinator = {
      maxConcurrentRequests,
      activeRequests: 0,
      cooldownUntil: 0,
      waiters: [],
      members: new Map(),
    };
    sharedRequestCoordinators.set(key, coordinator);
  }
  const memberId = Symbol('llm-service');
  coordinator.members.set(memberId, maxConcurrentRequests);
  coordinator.maxConcurrentRequests = Math.min(...coordinator.members.values());
  drainCoordinator(coordinator);
  return { coordinator, memberId };
}

function releaseSharedCoordinator(
  key: string,
  coordinator: SharedRequestCoordinator,
  memberId: symbol,
): void {
  coordinator.members.delete(memberId);
  if (coordinator.members.size > 0)
    coordinator.maxConcurrentRequests = Math.min(...coordinator.members.values());
  drainCoordinator(coordinator);
  if (
    coordinator.members.size === 0 &&
    coordinator.activeRequests === 0 &&
    coordinator.waiters.length === 0
  ) {
    if (coordinator.cooldownTimer) clearTimeout(coordinator.cooldownTimer);
    sharedRequestCoordinators.delete(key);
  }
}

/**
 * LLM服务配置
 *
 * 示例 - DeepSeek:
 *   baseURL: 'https://api.deepseek.com'
 *   apiKey: 'your-api-key'
 *   model: 'deepseek-flash'
 *
 * 示例 - OpenAI:
 *   baseURL: 'https://api.openai.com/v1'
 *   apiKey: 'your-api-key'
 *   model: 'gpt-4'
 */
export type LLMProvider = 'bciflash' | 'aixj' | 'custom';

export interface LLMConfig {
  /** Named connection profile selected by the Cordis LLM plugin. */
  provider?: LLMProvider;
  baseURL?: string;
  /** API Key（直接提供，不推荐） */
  apiKey?: string;
  /** API Key 环境变量名（推荐方式） */
  apiKeyEnv?: string;
  model?: string;
  defaultThinking?: 'enabled' | 'disabled';
  defaultThinkingEnv?: string;
  defaultTemperature?: number;
  defaultTemperatureEnv?: string;
  defaultMaxTokens?: number;
  defaultMaxTokensEnv?: string;
  timeout?: number;
  rateLimitRetryBaseDelayMs?: number;
  rateLimitRetryMaxDelayMs?: number;
  /** HTTP 429 后最多额外重试次数；默认 5 次。 */
  rateLimitRetryMaxAttempts?: number;
  rateLimitRetryMaxAttemptsEnv?: string;
  /** Provider 的最大在途请求数；实验室 bciFlash 当前限制为 3。 */
  maxConcurrentRequests?: number;
  maxConcurrentRequestsEnv?: string;
  /** 短暂网络错误的有限重试，不适用于 4xx/5xx HTTP 错误。 */
  transientRetryMaxAttempts?: number;
  transientRetryMaxAttemptsEnv?: string;
  transientRetryBaseDelayMs?: number;
  transientRetryBaseDelayMsEnv?: string;
  transientRetryMaxDelayMs?: number;
  transientRetryMaxDelayMsEnv?: string;
  /** Optional provider/model price for transparent cost estimates (USD per million tokens). */
  inputCostPerMillionTokens?: number;
  outputCostPerMillionTokens?: number;
  inputCostPerMillionTokensEnv?: string;
  outputCostPerMillionTokensEnv?: string;
}

const LLM_PROVIDER_PROFILES: Record<Exclude<LLMConfig['provider'], 'custom' | undefined>, Partial<LLMConfig>> = {
  bciflash: {
    baseURL: 'http://10.101.169.111:18080/v1',
    apiKeyEnv: 'BCIFLASH_API_KEY',
    model: 'bcilab-flash',
    defaultThinking: 'disabled',
    defaultThinkingEnv: 'AACR_LLM_THINKING',
    defaultTemperature: 0.2,
    defaultTemperatureEnv: 'AACR_LLM_TEMPERATURE',
    defaultMaxTokens: 3000,
    defaultMaxTokensEnv: 'AACR_LLM_MAX_TOKENS',
    timeout: 60_000,
    maxConcurrentRequests: 3,
    maxConcurrentRequestsEnv: 'AACR_LLM_MAX_CONCURRENT_REQUESTS',
    rateLimitRetryBaseDelayMs: 300_000,
    rateLimitRetryMaxDelayMs: 300_000,
    rateLimitRetryMaxAttempts: 5,
    rateLimitRetryMaxAttemptsEnv: 'AACR_LLM_RATE_LIMIT_MAX_ATTEMPTS',
    transientRetryMaxAttempts: 2,
    transientRetryBaseDelayMs: 5_000,
    transientRetryMaxDelayMs: 30_000,
    inputCostPerMillionTokensEnv: 'BCIFLASH_INPUT_COST_PER_MILLION',
    outputCostPerMillionTokensEnv: 'BCIFLASH_OUTPUT_COST_PER_MILLION',
  },
  aixj: {
    baseURL: 'https://aixj.vip/v1',
    apiKeyEnv: 'AIXJ_API_KEY',
    model: 'gpt-5.6-luna',
    defaultThinking: 'disabled',
    defaultThinkingEnv: 'AACR_LLM_THINKING',
    defaultTemperature: 0.2,
    defaultTemperatureEnv: 'AACR_LLM_TEMPERATURE',
    defaultMaxTokens: 3000,
    defaultMaxTokensEnv: 'AACR_LLM_MAX_TOKENS',
    timeout: 60_000,
    maxConcurrentRequests: 3,
    maxConcurrentRequestsEnv: 'AACR_LLM_MAX_CONCURRENT_REQUESTS',
    rateLimitRetryBaseDelayMs: 300_000,
    rateLimitRetryMaxDelayMs: 300_000,
    rateLimitRetryMaxAttempts: 0,
    transientRetryMaxAttempts: 0,
    transientRetryBaseDelayMs: 5_000,
    transientRetryMaxDelayMs: 30_000,
    inputCostPerMillionTokensEnv: 'AIXJ_INPUT_COST_PER_MILLION',
    outputCostPerMillionTokensEnv: 'AIXJ_OUTPUT_COST_PER_MILLION',
  },
};

function resolveProviderConfig(config: LLMConfig): LLMConfig {
  const profile = config.provider && config.provider !== 'custom'
    ? LLM_PROVIDER_PROFILES[config.provider]
    : undefined;
  return { ...profile, ...config };
}

/**
 * LLM 运行时配置（内部使用）
 */
interface LLMRuntimeConfig {
  baseURL: string;
  apiKey: string;
  model: string;
  thinking?: 'enabled' | 'disabled';
  timeout: number;
  temperature: number;
  maxTokens: number;
  rateLimitRetryBaseDelayMs: number;
  rateLimitRetryMaxDelayMs: number;
  rateLimitRetryMaxAttempts: number;
  maxConcurrentRequests: number;
  transientRetryMaxAttempts: number;
  transientRetryBaseDelayMs: number;
  transientRetryMaxDelayMs: number;
  inputCostPerMillionTokens?: number;
  outputCostPerMillionTokens?: number;
}

declare module 'cordis' {
  interface Context {
    llm: LLMService;
  }
}

/**
 * LLM服务 - 封装与LLM模型的交互（兼容OpenAI API格式）
 */
export class LLMService extends Service<LLMConfig> {
  static [Service.provide] = 'llm';

  private llmConfig: LLMRuntimeConfig;

  /** 在途请求的 AbortController，插件卸载时统一中止 */
  private activeControllers = new Set<AbortController>();
  private readonly coordinatorKey: string;
  private readonly requestCoordinator: SharedRequestCoordinator;
  private readonly coordinatorMemberId: symbol;
  private stopped = false;

  constructor(ctx: Context, config: LLMConfig) {
    const resolvedConfig = resolveProviderConfig(config);
    super(ctx, resolvedConfig);
    const runtimeConfig = this.config;
    if (!runtimeConfig.baseURL) {
      throw new Error('LLM 配置必须提供 baseURL，或选择内置 provider');
    }

    const readRate = (configured: number | undefined, envName: string | undefined): number | undefined => {
      const value = configured ?? (envName && process.env[envName] ? Number(process.env[envName]) : undefined);
      if (value === undefined) return undefined;
      if (!Number.isFinite(value) || value < 0) throw new Error(`LLM 成本配置无效: ${envName ?? 'configured rate'}`);
      return value;
    };
    const readNumber = (
      configured: number | undefined,
      envName: string | undefined,
      fallback: number,
      name: string,
      validate: (value: number) => boolean
    ): number => {
      const raw = envName ? process.env[envName] : undefined;
      const value = raw !== undefined ? Number(raw) : (configured ?? fallback);
      if (!Number.isFinite(value) || !validate(value))
        throw new Error(`LLM 参数无效: ${name}`);
      return value;
    };
    const readThinking = (
      configured: 'enabled' | 'disabled' | undefined,
      envName: string | undefined,
    ): 'enabled' | 'disabled' | undefined => {
      const value = envName && process.env[envName] !== undefined
        ? process.env[envName]
        : configured;
      if (value === undefined) return undefined;
      if (value !== 'enabled' && value !== 'disabled')
        throw new Error(`LLM 参数无效: thinking (${envName ?? 'configured value'})`);
      return value;
    };

    // 读取 API Key：优先使用环境变量
    let apiKey: string;
    if (runtimeConfig.apiKeyEnv) {
      apiKey = process.env[runtimeConfig.apiKeyEnv] || '';
      if (!apiKey) {
        throw new Error(`环境变量 ${runtimeConfig.apiKeyEnv} 未设置或为空`);
      }
    } else if (runtimeConfig.apiKey) {
      apiKey = runtimeConfig.apiKey;
      ctx.logger('llm').warn('⚠️  API Key 直接写在配置中不安全，建议使用 apiKeyEnv 引用环境变量');
    } else {
      throw new Error('必须提供 apiKey 或 apiKeyEnv');
    }

    // 设置默认配置
    this.llmConfig = {
      baseURL: runtimeConfig.baseURL,
      apiKey,
      model: runtimeConfig.model || 'deepseek-flash',
      thinking: readThinking(runtimeConfig.defaultThinking, runtimeConfig.defaultThinkingEnv),
      temperature: readNumber(
        runtimeConfig.defaultTemperature,
        runtimeConfig.defaultTemperatureEnv,
        0.7,
        'temperature',
        (value) => value >= 0 && value <= 2
      ),
      maxTokens: readNumber(
        runtimeConfig.defaultMaxTokens,
        runtimeConfig.defaultMaxTokensEnv,
        2000,
        'maxTokens',
        (value) => Number.isInteger(value) && value > 0
      ),
      timeout: runtimeConfig.timeout ?? 60000,
      rateLimitRetryBaseDelayMs: runtimeConfig.rateLimitRetryBaseDelayMs ?? 300_000,
      rateLimitRetryMaxDelayMs: runtimeConfig.rateLimitRetryMaxDelayMs ?? 300_000,
      rateLimitRetryMaxAttempts: readNumber(
        runtimeConfig.rateLimitRetryMaxAttempts,
        runtimeConfig.rateLimitRetryMaxAttemptsEnv,
        5,
        'rateLimitRetryMaxAttempts',
        (value) => Number.isInteger(value) && value >= 0,
      ),
      maxConcurrentRequests: readNumber(
        runtimeConfig.maxConcurrentRequests,
        runtimeConfig.maxConcurrentRequestsEnv,
        3,
        'maxConcurrentRequests',
        (value) => Number.isInteger(value) && value > 0
      ),
      transientRetryMaxAttempts: readNumber(
        runtimeConfig.transientRetryMaxAttempts,
        runtimeConfig.transientRetryMaxAttemptsEnv,
        2,
        'transientRetryMaxAttempts',
        (value) => Number.isInteger(value) && value >= 0
      ),
      transientRetryBaseDelayMs: readNumber(
        runtimeConfig.transientRetryBaseDelayMs,
        runtimeConfig.transientRetryBaseDelayMsEnv,
        5_000,
        'transientRetryBaseDelayMs',
        (value) => Number.isInteger(value) && value >= 1
      ),
      transientRetryMaxDelayMs: readNumber(
        runtimeConfig.transientRetryMaxDelayMs,
        runtimeConfig.transientRetryMaxDelayMsEnv,
        30_000,
        'transientRetryMaxDelayMs',
        (value) => Number.isInteger(value) && value >= 1
      ),
      inputCostPerMillionTokens: readRate(runtimeConfig.inputCostPerMillionTokens, runtimeConfig.inputCostPerMillionTokensEnv),
      outputCostPerMillionTokens: readRate(runtimeConfig.outputCostPerMillionTokens, runtimeConfig.outputCostPerMillionTokensEnv),
    };
    if (
      !Number.isInteger(this.llmConfig.rateLimitRetryBaseDelayMs) ||
      this.llmConfig.rateLimitRetryBaseDelayMs < 1 ||
      !Number.isInteger(this.llmConfig.rateLimitRetryMaxDelayMs) ||
      this.llmConfig.rateLimitRetryMaxDelayMs < this.llmConfig.rateLimitRetryBaseDelayMs
    ) {
      throw new Error('LLM 参数无效: rateLimitRetryDelayMs');
    }
    if (this.llmConfig.transientRetryMaxDelayMs < this.llmConfig.transientRetryBaseDelayMs) {
      throw new Error('LLM 参数无效: transientRetryDelayMs');
    }
    this.coordinatorKey = coordinatorKey(this.llmConfig.baseURL, this.llmConfig.apiKey);
    const shared = acquireSharedCoordinator(
      this.coordinatorKey,
      this.llmConfig.maxConcurrentRequests,
    );
    this.requestCoordinator = shared.coordinator;
    this.coordinatorMemberId = shared.memberId;

    ctx.logger('llm').info('LLM服务已初始化', {
      baseURL: this.llmConfig.baseURL,
      model: this.llmConfig.model,
      apiKeyLength: this.llmConfig.apiKey?.length || 0,  // 打印 API key 长度而非内容
    });
  }

  get experimentSettings(): {
    model: string;
    thinking?: 'enabled' | 'disabled';
    temperature: number;
    maxTokens: number;
    rateLimitRetryPolicy: 'disabled' | 'fixed_delay_max_retries';
    rateLimitRetryBaseDelayMs: number;
    rateLimitRetryMaxDelayMs: number;
    rateLimitRetryMaxAttempts: number;
    maxConcurrentRequests: number;
    transientRetryMaxAttempts: number;
    transientRetryBaseDelayMs: number;
    transientRetryMaxDelayMs: number;
  } {
    return {
      model: this.llmConfig.model,
      thinking: this.llmConfig.thinking,
      temperature: this.llmConfig.temperature,
      maxTokens: this.llmConfig.maxTokens,
      rateLimitRetryPolicy:
        this.llmConfig.rateLimitRetryMaxAttempts === 0
          ? 'disabled'
          : 'fixed_delay_max_retries',
      rateLimitRetryBaseDelayMs: this.llmConfig.rateLimitRetryBaseDelayMs,
      rateLimitRetryMaxDelayMs: this.llmConfig.rateLimitRetryMaxDelayMs,
      rateLimitRetryMaxAttempts: this.llmConfig.rateLimitRetryMaxAttempts,
      maxConcurrentRequests: this.llmConfig.maxConcurrentRequests,
      transientRetryMaxAttempts: this.llmConfig.transientRetryMaxAttempts,
      transientRetryBaseDelayMs: this.llmConfig.transientRetryBaseDelayMs,
      transientRetryMaxDelayMs: this.llmConfig.transientRetryMaxDelayMs,
    };
  }

  /**
   * Cordis生命周期: 插件停止时中止所有在途请求
   *
   * 契约：ctx.stop() 不等待在途请求自然结束，而是直接取消；
   * 调用方会收到 AbortError，由 Agent 层按失败降级处理。
   */
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const controller of this.activeControllers) {
      controller.abort();
    }
    this.activeControllers.clear();
    releaseSharedCoordinator(this.coordinatorKey, this.requestCoordinator, this.coordinatorMemberId);
  }

  /**
   * 发送聊天完成请求
   */
  async chat(request: LLMRequest): Promise<LLMResponse> {
    const logger = this.ctx.logger('llm');
    const startTime = Date.now();

    // Keep one controller for the logical call so shutdown also cancels cooldown waits.
    const operationController = new AbortController();
    this.activeControllers.add(operationController);
    let rateLimitRetries = 0;
    let rateLimitWaitMs = 0;
    let transientRetries = 0;
    let transientWaitMs = 0;

    try {
      const payload = {
        model: request.model || this.llmConfig.model,
        messages: request.messages,
        temperature: request.temperature ?? this.llmConfig.temperature,
        max_tokens: request.maxTokens ?? this.llmConfig.maxTokens,
        stream: request.stream ?? false,
        ...(this.llmConfig.thinking ? { thinking: { type: this.llmConfig.thinking } } : {}),
        ...(request.responseFormat ? { response_format: request.responseFormat } : {}),
      };

      logger.debug('发送LLM请求', { messageCount: request.messages.length });

      // 构建完整的 API URL（基础 URL + /chat/completions）
      const apiEndpoint = this.llmConfig.baseURL.endsWith('/chat/completions')
        ? this.llmConfig.baseURL
        : `${this.llmConfig.baseURL}/chat/completions`;

      for (;;) {
        const waitStartedAt = Date.now();
        await this.waitForRateLimitCooldown(operationController.signal);
        rateLimitWaitMs += Date.now() - waitStartedAt;

        const releasePermit = await this.acquireRequestPermit(operationController.signal);
        const requestController = new AbortController();
        const abortRequest = () => requestController.abort();
        if (operationController.signal.aborted) abortRequest();
        else operationController.signal.addEventListener('abort', abortRequest, { once: true });
        let timedOut = false;
        const cancelTimeout = this.ctx.setTimeout(() => {
          timedOut = true;
          requestController.abort();
        }, this.llmConfig.timeout);

        try {
          const response = await fetch(apiEndpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${this.llmConfig.apiKey}`,
            },
            body: JSON.stringify(payload),
            signal: requestController.signal,
          });

          if (response.status === 429) {
            const errorText = await response.text().catch(() => '');
            const retryAfterMs = this.getRetryAfterMs(response);
            if (this.llmConfig.rateLimitRetryMaxAttempts === 0) {
              throw new Error(
                `LLM API错误 (429): 当前 provider 配置禁止自动重试，${this.sanitizeErrorText(errorText)}`,
              );
            }
            if (rateLimitRetries >= this.llmConfig.rateLimitRetryMaxAttempts) {
              throw new Error(
                `LLM API错误 (429): 超过最大重试次数 ${this.llmConfig.rateLimitRetryMaxAttempts}，${this.sanitizeErrorText(errorText)}`,
              );
            }
            const fallbackDelayMs = Math.min(
              this.llmConfig.rateLimitRetryBaseDelayMs * 2 ** Math.min(rateLimitRetries, 20),
              this.llmConfig.rateLimitRetryMaxDelayMs,
            );
            // 429 采用固定的五分钟配置（base/max 相等时），但仍尊重服务端要求的更长 Retry-After。
            const cooldownMs = Math.max(1_000, fallbackDelayMs, retryAfterMs ?? 0);
            this.requestCoordinator.cooldownUntil = Math.max(
              this.requestCoordinator.cooldownUntil,
              Date.now() + cooldownMs,
            );
            drainCoordinator(this.requestCoordinator);
            rateLimitRetries++;
            logger.warn('LLM 服务过载，等待后自动重试', {
              status: response.status,
              retry: rateLimitRetries,
              waitMs: Math.max(0, this.requestCoordinator.cooldownUntil - Date.now()),
              error: this.sanitizeErrorText(errorText).slice(0, 200),
            });
            continue;
          }

          if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`LLM API错误 (${response.status}): ${this.sanitizeErrorText(errorText)}`);
          }

          const data = (await response.json()) as {
            choices?: Array<{
              finish_reason?: string | null;
              message?: {
                content?: string | null;
                reasoning_content?: string | null;
                refusal?: string | null;
              };
            }>;
            usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
            model: string;
          };
          logger.info('LLM请求完成', {
            duration: `${Date.now() - startTime}ms`,
            tokens: data.usage?.total_tokens,
            rateLimitRetries,
            rateLimitWaitMs,
          });

          const promptTokens = data.usage?.prompt_tokens;
          const completionTokens = data.usage?.completion_tokens;
          const choice = data.choices?.[0];
          const content = choice?.message?.content ?? '';
          const reasoningContent = choice?.message?.reasoning_content;
          const estimatedCostUsd = promptTokens !== undefined && completionTokens !== undefined &&
            this.llmConfig.inputCostPerMillionTokens !== undefined && this.llmConfig.outputCostPerMillionTokens !== undefined
            ? (promptTokens * this.llmConfig.inputCostPerMillionTokens + completionTokens * this.llmConfig.outputCostPerMillionTokens) / 1_000_000
            : undefined;
          return {
            content,
            finishReason: choice?.finish_reason ?? undefined,
            reasoningContentLength: reasoningContent?.length,
            refusalPresent: Boolean(choice?.message?.refusal),
            usage: data.usage
              ? { promptTokens: data.usage.prompt_tokens, completionTokens: data.usage.completion_tokens, totalTokens: data.usage.total_tokens }
              : undefined,
            model: data.model,
            estimatedCostUsd,
            rateLimitRetries,
            rateLimitWaitMs,
            transientRetries,
            transientWaitMs,
          };
        } catch (error) {
          if (
            transientRetries < this.llmConfig.transientRetryMaxAttempts &&
            this.isTransientNetworkError(error, operationController.signal, requestController.signal, timedOut)
          ) {
            const delayMs = Math.min(
              this.llmConfig.transientRetryBaseDelayMs * 2 ** transientRetries,
              this.llmConfig.transientRetryMaxDelayMs,
            );
            transientRetries++;
            logger.warn('LLM 网络请求暂时失败，等待后自动重试', {
              retry: transientRetries,
              waitMs: delayMs,
              error: this.sanitizeErrorText(error instanceof Error ? error.message : String(error)).slice(0, 200),
            });
            releasePermit();
            const retryWaitStartedAt = Date.now();
            await this.waitForDuration(delayMs, operationController.signal);
            transientWaitMs += Date.now() - retryWaitStartedAt;
            continue;
          }
          throw error;
        } finally {
          operationController.signal.removeEventListener('abort', abortRequest);
          cancelTimeout();
          releasePermit();
        }
      }
    } catch (error) {
      const duration = Date.now() - startTime;
      logger.error('LLM请求失败', {
        duration: `${duration}ms`,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      this.activeControllers.delete(operationController);
    }
  }

  private async waitForRateLimitCooldown(signal: AbortSignal): Promise<void> {
    for (;;) {
      if (signal.aborted) throw new Error('LLM 请求已取消');
      const remainingMs = this.requestCoordinator.cooldownUntil - Date.now();
      if (remainingMs <= 0) return;
      await this.waitForDuration(remainingMs, signal);
    }
  }

  private async waitForDuration(durationMs: number, signal: AbortSignal): Promise<void> {
    if (durationMs <= 0) return;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let cancelTimer = () => {};
      const cleanup = () => signal.removeEventListener('abort', onAbort);
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cancelTimer();
        cleanup();
        reject(new Error('LLM 请求已取消'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }
      cancelTimer = this.ctx.setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      }, durationMs);
    });
  }

  private acquireRequestPermit(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(new Error('LLM 请求已取消'));
    if (
      this.requestCoordinator.cooldownUntil <= Date.now() &&
      this.requestCoordinator.waiters.length === 0 &&
      this.requestCoordinator.activeRequests < this.requestCoordinator.maxConcurrentRequests
    ) {
      this.requestCoordinator.activeRequests++;
      return Promise.resolve(createSharedPermit(this.requestCoordinator));
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        signal,
        onAbort: () => {
          const index = this.requestCoordinator.waiters.indexOf(waiter);
          if (index >= 0) this.requestCoordinator.waiters.splice(index, 1);
          signal.removeEventListener('abort', waiter.onAbort);
          reject(new Error('LLM 请求已取消'));
        },
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
      if (signal.aborted) waiter.onAbort();
      else {
        this.requestCoordinator.waiters.push(waiter);
        drainCoordinator(this.requestCoordinator);
      }
    });
  }

  private isTransientNetworkError(
    error: unknown,
    operationSignal: AbortSignal,
    _requestSignal: AbortSignal,
    timedOut: boolean,
  ): boolean {
    if (operationSignal.aborted) return false;
    if (timedOut && error instanceof Error && error.name === 'AbortError') return true;
    if (error instanceof TypeError) return true;
    if (error instanceof Error && /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket/i.test(error.message)) {
      return true;
    }
    return false;
  }

  private sanitizeErrorText(text: string): string {
    return this.llmConfig.apiKey ? text.replaceAll(this.llmConfig.apiKey, '[REDACTED_API_KEY]') : text;
  }

  private getRetryAfterMs(response: Response): number | undefined {
    const retryAfter = response.headers.get('retry-after')?.trim();
    if (!retryAfter) return undefined;
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(retryAfter);
    return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
  }

  /**
   * 便捷方法：单次对话
   */
  async ask(prompt: string, systemPrompt?: string): Promise<string> {
    return (await this.askDetailed(prompt, systemPrompt)).content;
  }

  async askDetailed(
    prompt: string,
    systemPrompt?: string,
    options: Pick<LLMRequest, 'temperature' | 'maxTokens' | 'responseFormat'> = {}
  ): Promise<LLMResponse> {
    const messages: LLMRequest['messages'] = [];

    if (systemPrompt) {
      messages.push({ role: 'system', content: systemPrompt });
    }

    messages.push({ role: 'user', content: prompt });

    return this.chat({ messages, ...options });
  }
}

export default LLMService;
