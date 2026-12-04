import { Context, Service } from 'cordis';
import { createHash } from 'node:crypto';
import process from 'node:process';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { LLMRequest, LLMResponse } from '../../types/index.js';

interface SharedRequestWaiter {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  signal: AbortSignal;
  onAbort: () => void;
  scope?: string;
}

interface SharedRequestCoordinator {
  paused: boolean;
  /** Configured upper bound across active service members. */
  maxConcurrentRequests: number;
  /** Current AIMD-adjusted concurrency ceiling (<= maxConcurrentRequests). */
  effectiveMaxConcurrentRequests: number;
  consecutiveSuccesses: number;
  aimdRecoverySuccesses: number;
  aimdDownshifts: number;
  lastDownshiftAt: number;
  staggerAfterCooldown: boolean;
  alwaysStagger: boolean;
  staggerMinMs: number;
  staggerMaxMs: number;
  nextDispatchAt: number;
  activeRequests: number;
  peakActiveRequests: number;
  cooldownUntil: number;
  waiters: SharedRequestWaiter[];
  members: Map<symbol, number>;
  cooldownTimer?: ReturnType<typeof setTimeout>;
  scopeStorage: AsyncLocalStorage<string>;
  scopes: Map<string, { active: number; pending: number; peak: number }>;
}

// Built-in process is shared even when Cordis loads separate module instances.
const coordinatorRegistryKey = Symbol.for('cordis-reviewer.llm-coordinators.v2');
const processRegistry = process as typeof process & { [coordinatorRegistryKey]?: Map<string, SharedRequestCoordinator> };
const sharedRequestCoordinators = processRegistry[coordinatorRegistryKey] ??= new Map<string, SharedRequestCoordinator>();

function coordinatorKey(baseURL: string, apiKey: string): string {
  return `${baseURL.replace(/\/+$/, '')}\u0000${createHash('sha256').update(apiKey).digest('hex')}`;
}

function sampleStaggerMs(minMs: number, maxMs: number): number {
  if (maxMs <= 0) return 0;
  const lo = Math.max(0, minMs);
  const hi = Math.max(lo, maxMs);
  return Math.round(lo + Math.random() * (hi - lo));
}

function scheduleCoordinatorDrain(coordinator: SharedRequestCoordinator, delayMs: number): void {
  if (coordinator.cooldownTimer) {
    if (coordinator.waiters.length > 0) coordinator.cooldownTimer.ref?.();
    return;
  }
  coordinator.cooldownTimer = setTimeout(() => {
    coordinator.cooldownTimer = undefined;
    drainCoordinator(coordinator);
  }, Math.max(1, delayMs));
  // Keep the Node event loop alive whenever waiters are suspended on this timer.
  if (coordinator.waiters.length === 0) {
    coordinator.cooldownTimer.unref?.();
  }
}

function drainCoordinator(coordinator: SharedRequestCoordinator): void {
  if (coordinator.paused) return;
  const now = Date.now();
  const gateUntil = Math.max(coordinator.cooldownUntil, coordinator.nextDispatchAt);
  if (gateUntil > now) {
    scheduleCoordinatorDrain(coordinator, gateUntil - now);
    return;
  }
  coordinator.cooldownTimer = undefined;
  const cap = Math.max(1, Math.min(coordinator.maxConcurrentRequests, coordinator.effectiveMaxConcurrentRequests));
  while (
    coordinator.activeRequests < cap &&
    coordinator.waiters.length > 0
  ) {
    const waiter = coordinator.waiters.shift()!;
    waiter.signal.removeEventListener('abort', waiter.onAbort);
    if (waiter.signal.aborted) continue;
    coordinator.activeRequests++;
    coordinator.peakActiveRequests = Math.max(coordinator.peakActiveRequests, coordinator.activeRequests);
    waiter.resolve(createSharedPermit(coordinator, waiter.scope));

    // After a 429 wave or when alwaysStagger is enabled, advance nextDispatchAt by staggered jitter
    // after each permit grant so concurrent requests do not burst in the same millisecond.
    if (coordinator.alwaysStagger || coordinator.staggerAfterCooldown) {
      const jitterMs = sampleStaggerMs(coordinator.staggerMinMs, coordinator.staggerMaxMs);
      if (jitterMs > 0) {
        coordinator.nextDispatchAt = Date.now() + jitterMs;
        if (coordinator.waiters.length > 0) {
          scheduleCoordinatorDrain(coordinator, jitterMs);
        }
        return;
      }
    }
  }
}

function recordCoordinatorRateLimit(
  coordinator: SharedRequestCoordinator,
  cooldownUntil: number,
  disableAimdThrottle = false,
): void {
  const now = Date.now();
  coordinator.cooldownUntil = Math.max(coordinator.cooldownUntil, cooldownUntil);
  coordinator.consecutiveSuccesses = 0;
  if (!disableAimdThrottle) {
    coordinator.staggerAfterCooldown = true;
    coordinator.nextDispatchAt = Math.max(coordinator.nextDispatchAt, coordinator.cooldownUntil);
    // Multiplicative decrease at most once per 500ms burst so simultaneous in-flight 429s only halve once per wave.
    if (now - coordinator.lastDownshiftAt >= 500) {
      const nextCap = Math.max(1, Math.floor(coordinator.effectiveMaxConcurrentRequests / 2));
      if (nextCap < coordinator.effectiveMaxConcurrentRequests) {
        coordinator.effectiveMaxConcurrentRequests = nextCap;
        coordinator.aimdDownshifts++;
      }
      coordinator.lastDownshiftAt = now;
    }
  } else {
    coordinator.staggerAfterCooldown = false;
    coordinator.effectiveMaxConcurrentRequests = coordinator.maxConcurrentRequests;
    coordinator.nextDispatchAt = Math.max(coordinator.nextDispatchAt, coordinator.cooldownUntil);
  }
  if (coordinator.cooldownTimer) {
    clearTimeout(coordinator.cooldownTimer);
    coordinator.cooldownTimer = undefined;
  }
  drainCoordinator(coordinator);
}

function recordCoordinatorSuccess(coordinator: SharedRequestCoordinator): void {
  if (coordinator.effectiveMaxConcurrentRequests < coordinator.maxConcurrentRequests) {
    coordinator.consecutiveSuccesses++;
    if (coordinator.consecutiveSuccesses >= coordinator.aimdRecoverySuccesses) {
      coordinator.effectiveMaxConcurrentRequests = Math.min(
        coordinator.maxConcurrentRequests,
        coordinator.effectiveMaxConcurrentRequests + 1,
      );
      coordinator.consecutiveSuccesses = 0;
      if (coordinator.effectiveMaxConcurrentRequests >= coordinator.maxConcurrentRequests) {
        coordinator.staggerAfterCooldown = false;
      }
      drainCoordinator(coordinator);
    }
  } else if (coordinator.staggerAfterCooldown && coordinator.cooldownUntil <= Date.now()) {
    coordinator.consecutiveSuccesses++;
    if (coordinator.consecutiveSuccesses >= coordinator.aimdRecoverySuccesses) {
      coordinator.staggerAfterCooldown = false;
      coordinator.consecutiveSuccesses = 0;
    }
  }
}

function createSharedPermit(coordinator: SharedRequestCoordinator, scope?: string): () => void {
  const state = scope ? coordinator.scopes.get(scope) : undefined;
  if (state) { state.active++; state.peak = Math.max(state.peak, state.active); }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    coordinator.activeRequests = Math.max(0, coordinator.activeRequests - 1);
    if (state) state.active = Math.max(0, state.active - 1);
    drainCoordinator(coordinator);
  };
}

function acquireSharedCoordinator(
  key: string,
  maxConcurrentRequests: number,
  aimdRecoverySuccesses = 6,
  staggerMinMs = 300,
  staggerMaxMs = 800,
  alwaysStagger = false,
): { coordinator: SharedRequestCoordinator; memberId: symbol } {
  let coordinator = sharedRequestCoordinators.get(key);
  if (!coordinator) {
    coordinator = {
      paused: false,
      maxConcurrentRequests,
      effectiveMaxConcurrentRequests: maxConcurrentRequests,
      consecutiveSuccesses: 0,
      aimdRecoverySuccesses,
      aimdDownshifts: 0,
      lastDownshiftAt: -1_000,
      staggerAfterCooldown: false,
      alwaysStagger,
      staggerMinMs,
      staggerMaxMs,
      nextDispatchAt: 0,
      activeRequests: 0,
      peakActiveRequests: 0,
      cooldownUntil: 0,
      waiters: [],
      members: new Map(),
      scopeStorage: new AsyncLocalStorage<string>(),
      scopes: new Map(),
    };
    sharedRequestCoordinators.set(key, coordinator);
  }
  const memberId = Symbol('llm-service');
  coordinator.members.set(memberId, maxConcurrentRequests);
  coordinator.maxConcurrentRequests = Math.min(...coordinator.members.values());
  coordinator.effectiveMaxConcurrentRequests = Math.min(
    coordinator.effectiveMaxConcurrentRequests,
    coordinator.maxConcurrentRequests,
  );
  coordinator.aimdRecoverySuccesses = Math.min(coordinator.aimdRecoverySuccesses, aimdRecoverySuccesses);
  coordinator.alwaysStagger = coordinator.alwaysStagger || alwaysStagger;
  coordinator.staggerMinMs = Math.min(coordinator.staggerMinMs, staggerMinMs);
  coordinator.staggerMaxMs = Math.min(coordinator.staggerMaxMs, staggerMaxMs);
  drainCoordinator(coordinator);
  return { coordinator, memberId };
}

function releaseSharedCoordinator(
  key: string,
  coordinator: SharedRequestCoordinator | undefined,
  memberId: symbol | undefined,
): void {
  if (!coordinator || !memberId) return;
  coordinator.members.delete(memberId);
  if (coordinator.members.size > 0) {
    coordinator.maxConcurrentRequests = Math.min(...coordinator.members.values());
    coordinator.effectiveMaxConcurrentRequests = Math.min(
      coordinator.effectiveMaxConcurrentRequests,
      coordinator.maxConcurrentRequests,
    );
  }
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
export type LLMProvider = 'bciflash' | 'bcilite' | 'bcilabpro' | 'deepseek' | 'aixj' | 'custom';
export type LLMReasoningEffort = 'low' | 'medium' | 'high';

export interface LLMConfig {
  /** Named connection profile selected by the Cordis LLM plugin. */
  provider?: LLMProvider;
  baseURL?: string;
  /** API Key（直接提供，不推荐） */
  apiKey?: string;
  /** API Key 环境变量名（推荐方式） */
  apiKeyEnv?: string;
  /** 备用 API Key 环境变量名列表（主环境变量未设置时按序回退） */
  apiKeyEnvFallbacks?: string[];
  model?: string;
  defaultThinking?: 'enabled' | 'disabled';
  defaultThinkingEnv?: string;
  defaultReasoningEffort?: LLMReasoningEffort;
  defaultReasoningEffortEnv?: string;
  defaultTemperature?: number;
  defaultTemperatureEnv?: string;
  defaultMaxTokens?: number;
  defaultMaxTokensEnv?: string;
  timeout?: number;
  timeoutEnv?: string;
  rateLimitRetryBaseDelayMs?: number;
  rateLimitRetryMaxDelayMs?: number;
  /** HTTP 429 后额外重试次数；-1 持续等待至恢复，0 禁用重试。 */
  rateLimitRetryMaxAttempts?: number;
  rateLimitRetryMaxAttemptsEnv?: string;
  /** Provider 的最大在途请求数；实验室 bciFlash 当前限制为 3。 */
  maxConcurrentRequests?: number;
  maxConcurrentRequestsEnv?: string;
  /** AIMD 触发 429 降速后，连续成功多少次才 +1 恢复并发上限（默认 6）。 */
  aimdRecoverySuccesses?: number;
  /** 429 冷却结束后错峰唤醒抖动窗口（毫秒，默认 300-800ms）。 */
  staggerMinMs?: number;
  staggerMaxMs?: number;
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
  /** Disable AIMD concurrency halving on 429 so benchmark arms always share identical fixed concurrency. */
  disableAimdThrottle?: boolean;
  /** Always stagger consecutive request dispatches by staggerMinMs..staggerMaxMs even without prior 429s. */
  alwaysStagger?: boolean;
  /** On 429, cool down only the rejected request using fixed local delay without freezing sibling slots. */
  perRequestRateLimitCooldown?: boolean;
  /** Retry transient gateway 502/503/504 responses and deduct wait window from net latency. */
  retryGateway5xx?: boolean;
  /** Default HTTP SSE streaming mode to prevent proxy/gateway idle aborts during long thinking. */
  defaultStream?: boolean;
}

const LLM_PROVIDER_PROFILES: Record<Exclude<LLMConfig['provider'], 'custom' | undefined>, Partial<LLMConfig>> = {
  bcilite: {
    baseURL: 'http://10.101.169.111:18080/v1',
    apiKeyEnv: 'BCILITE_API_KEY',
    model: 'bcilab-lite',
    defaultThinking: 'disabled',
    defaultThinkingEnv: 'CORDIS_LLM_THINKING',
    defaultTemperature: 0.2,
    defaultTemperatureEnv: 'CORDIS_LLM_TEMPERATURE',
    defaultMaxTokens: 131072,
    defaultMaxTokensEnv: 'CORDIS_LLM_MAX_TOKENS',
    timeout: 600_000,
    maxConcurrentRequests: 15,
    maxConcurrentRequestsEnv: 'CORDIS_LLM_MAX_CONCURRENT_REQUESTS',
    rateLimitRetryBaseDelayMs: 10_000,
    rateLimitRetryMaxDelayMs: 10_000,
    rateLimitRetryMaxAttempts: -1,
    rateLimitRetryMaxAttemptsEnv: 'CORDIS_LLM_RATE_LIMIT_MAX_ATTEMPTS',
    transientRetryMaxAttempts: -1,
    transientRetryBaseDelayMs: 10_000,
    transientRetryMaxDelayMs: 10_000,
    inputCostPerMillionTokensEnv: 'BCILITE_INPUT_COST_PER_MILLION',
    outputCostPerMillionTokensEnv: 'BCILITE_OUTPUT_COST_PER_MILLION',
  },
  bcilabpro: {
    baseURL: 'http://10.101.169.111:18080/v1',
    apiKeyEnv: 'BCILAB_PRO_KEY',
    model: 'bcilab-pro',
    defaultThinking: 'disabled',
    defaultThinkingEnv: 'JUDGE_LLM_THINKING',
    defaultTemperature: 0,
    defaultTemperatureEnv: 'JUDGE_LLM_TEMPERATURE',
    defaultMaxTokens: 8192,
    defaultMaxTokensEnv: 'JUDGE_LLM_MAX_TOKENS',
    timeout: 180_000,
    timeoutEnv: 'JUDGE_LLM_TIMEOUT_MS',
    maxConcurrentRequests: 4,
    maxConcurrentRequestsEnv: 'JUDGE_LLM_MAX_CONCURRENT_REQUESTS',
    aimdRecoverySuccesses: 6,
    staggerMinMs: 300,
    staggerMaxMs: 800,
    rateLimitRetryBaseDelayMs: 15_000,
    rateLimitRetryMaxDelayMs: 65_000,
    rateLimitRetryMaxAttempts: -1,
    rateLimitRetryMaxAttemptsEnv: 'JUDGE_LLM_RATE_LIMIT_MAX_ATTEMPTS',
    transientRetryMaxAttempts: 5,
    transientRetryBaseDelayMs: 5_000,
    transientRetryMaxDelayMs: 30_000,
    inputCostPerMillionTokensEnv: 'BCILABPRO_INPUT_COST_PER_MILLION',
    outputCostPerMillionTokensEnv: 'BCILABPRO_OUTPUT_COST_PER_MILLION',
  },
  deepseek: {
    baseURL: 'https://api.deepseek.com',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    model: 'deepseek-chat',
    defaultTemperature: 0,
    defaultTemperatureEnv: 'JUDGE_LLM_TEMPERATURE',
    defaultMaxTokens: 8192,
    defaultMaxTokensEnv: 'JUDGE_LLM_MAX_TOKENS',
    timeout: 180_000,
    timeoutEnv: 'JUDGE_LLM_TIMEOUT_MS',
    maxConcurrentRequests: 8,
    maxConcurrentRequestsEnv: 'JUDGE_LLM_MAX_CONCURRENT_REQUESTS',
    aimdRecoverySuccesses: 6,
    staggerMinMs: 100,
    staggerMaxMs: 300,
    rateLimitRetryBaseDelayMs: 10_000,
    rateLimitRetryMaxDelayMs: 60_000,
    rateLimitRetryMaxAttempts: -1,
    rateLimitRetryMaxAttemptsEnv: 'JUDGE_LLM_RATE_LIMIT_MAX_ATTEMPTS',
    transientRetryMaxAttempts: 5,
    transientRetryBaseDelayMs: 5_000,
    transientRetryMaxDelayMs: 30_000,
  },
  bciflash: {
    baseURL: 'http://10.101.169.111:18080/v1',
    apiKeyEnv: 'BCILAB_FLASH_KEY',
    apiKeyEnvFallbacks: ['BCIFLASH_API_KEY'],
    model: 'bcilab-flash',
    defaultReasoningEffort: 'high',
    defaultReasoningEffortEnv: 'CORDIS_LLM_REASONING_EFFORT',
    defaultTemperature: 0.2,
    defaultTemperatureEnv: 'CORDIS_LLM_TEMPERATURE',
    defaultMaxTokens: 65536,
    defaultMaxTokensEnv: 'CORDIS_LLM_MAX_TOKENS',
    timeout: 600_000,
    timeoutEnv: 'BCIFLASH_TIMEOUT_MS',
    defaultStream: true,
    maxConcurrentRequests: 3,
    maxConcurrentRequestsEnv: 'CORDIS_LLM_MAX_CONCURRENT_REQUESTS',
    alwaysStagger: true,
    staggerMinMs: 600,
    staggerMaxMs: 1200,
    perRequestRateLimitCooldown: true,
    rateLimitRetryBaseDelayMs: 10_000,
    rateLimitRetryMaxDelayMs: 10_000,
    rateLimitRetryMaxAttempts: -1,
    rateLimitRetryMaxAttemptsEnv: 'CORDIS_LLM_RATE_LIMIT_MAX_ATTEMPTS',
    transientRetryMaxAttempts: 5,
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
    defaultThinkingEnv: 'CORDIS_LLM_THINKING',
    defaultTemperature: 0.2,
    defaultTemperatureEnv: 'CORDIS_LLM_TEMPERATURE',
    defaultMaxTokens: 3000,
    defaultMaxTokensEnv: 'CORDIS_LLM_MAX_TOKENS',
    timeout: 60_000,
    maxConcurrentRequests: 3,
    maxConcurrentRequestsEnv: 'CORDIS_LLM_MAX_CONCURRENT_REQUESTS',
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
  reasoningEffort?: LLMReasoningEffort;
  timeout: number;
  temperature: number;
  maxTokens: number;
  rateLimitRetryBaseDelayMs: number;
  rateLimitRetryMaxDelayMs: number;
  rateLimitRetryMaxAttempts: number;
  maxConcurrentRequests: number;
  aimdRecoverySuccesses: number;
  staggerMinMs: number;
  staggerMaxMs: number;
  transientRetryMaxAttempts: number;
  transientRetryBaseDelayMs: number;
  transientRetryMaxDelayMs: number;
  inputCostPerMillionTokens?: number;
  outputCostPerMillionTokens?: number;
  disableAimdThrottle: boolean;
  alwaysStagger: boolean;
  perRequestRateLimitCooldown: boolean;
  retryGateway5xx: boolean;
  stream: boolean;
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
    const readReasoningEffort = (
      configured: LLMReasoningEffort | undefined,
      envName: string | undefined,
    ): LLMReasoningEffort | undefined => {
      const raw = envName && process.env[envName] !== undefined
        ? process.env[envName].trim()
        : configured;
      if (raw === undefined || raw === '' || raw === 'none' || raw === 'disabled' || raw === 'off') {
        return undefined;
      }
      if (raw !== 'low' && raw !== 'medium' && raw !== 'high') {
        throw new Error(`LLM 参数无效: reasoningEffort (${envName ?? 'configured value'})`);
      }
      return raw;
    };

    // 读取 API Key：优先使用环境变量（支持备用环境变量回退）
    let apiKey: string;
    if (runtimeConfig.apiKeyEnv || runtimeConfig.apiKeyEnvFallbacks?.length) {
      const envCandidates = [
        ...(runtimeConfig.apiKeyEnv ? [runtimeConfig.apiKeyEnv] : []),
        ...(runtimeConfig.apiKeyEnvFallbacks ?? []),
      ];
      apiKey = envCandidates
        .map((envName) => process.env[envName]?.trim())
        .find((val): val is string => Boolean(val)) ?? '';
      if (!apiKey) {
        throw new Error(`环境变量 ${envCandidates.join(' / ')} 未设置或为空`);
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
      reasoningEffort: readReasoningEffort(
        runtimeConfig.defaultReasoningEffort,
        runtimeConfig.defaultReasoningEffortEnv,
      ),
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
      timeout: readNumber(
        undefined,
        runtimeConfig.timeoutEnv ?? 'CORDIS_LLM_TIMEOUT_MS',
        runtimeConfig.timeout ?? 60000,
        'timeout',
        (value) => Number.isInteger(value) && value >= 1000,
      ),
      rateLimitRetryBaseDelayMs: runtimeConfig.rateLimitRetryBaseDelayMs ?? 10_000,
      rateLimitRetryMaxDelayMs: runtimeConfig.rateLimitRetryMaxDelayMs ?? 10_000,
      rateLimitRetryMaxAttempts: readNumber(
        runtimeConfig.rateLimitRetryMaxAttempts,
        runtimeConfig.rateLimitRetryMaxAttemptsEnv,
        -1,
        'rateLimitRetryMaxAttempts',
        (value) => Number.isInteger(value) && value >= -1,
      ),
      maxConcurrentRequests: readNumber(
        runtimeConfig.maxConcurrentRequests,
        runtimeConfig.maxConcurrentRequestsEnv,
        3,
        'maxConcurrentRequests',
        (value) => Number.isInteger(value) && value > 0
      ),
      aimdRecoverySuccesses: readNumber(
        runtimeConfig.aimdRecoverySuccesses,
        undefined,
        6,
        'aimdRecoverySuccesses',
        (value) => Number.isInteger(value) && value >= 1
      ),
      staggerMinMs: readNumber(
        runtimeConfig.staggerMinMs,
        undefined,
        300,
        'staggerMinMs',
        (value) => Number.isInteger(value) && value >= 0
      ),
      staggerMaxMs: readNumber(
        runtimeConfig.staggerMaxMs,
        undefined,
        800,
        'staggerMaxMs',
        (value) => Number.isInteger(value) && value >= 0
      ),
      transientRetryMaxAttempts: readNumber(
        runtimeConfig.transientRetryMaxAttempts,
        runtimeConfig.transientRetryMaxAttemptsEnv,
        2,
        'transientRetryMaxAttempts',
        (value) => Number.isInteger(value) && value >= -1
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
      disableAimdThrottle:
        runtimeConfig.disableAimdThrottle ?? process.env.CORDIS_LLM_DISABLE_AIMD === '1',
      alwaysStagger: runtimeConfig.alwaysStagger ?? false,
      perRequestRateLimitCooldown: runtimeConfig.perRequestRateLimitCooldown ?? false,
      retryGateway5xx:
        runtimeConfig.retryGateway5xx ?? process.env.CORDIS_LLM_RETRY_5XX === '1',
      stream: runtimeConfig.defaultStream ?? false,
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
      this.llmConfig.aimdRecoverySuccesses,
      this.llmConfig.staggerMinMs,
      this.llmConfig.staggerMaxMs,
      this.llmConfig.alwaysStagger,
    );
    this.requestCoordinator = shared.coordinator;
    this.coordinatorMemberId = shared.memberId;

    ctx.logger('llm').info('LLM服务已初始化', {
      baseURL: this.llmConfig.baseURL,
      model: this.llmConfig.model,
      apiKeyLength: this.llmConfig.apiKey?.length || 0,  // 打印 API key 长度而非内容
    });
  }

  get concurrencyStatus() {
    return {
      active: this.requestCoordinator.activeRequests,
      waiting: this.requestCoordinator.waiters.length,
      max: this.requestCoordinator.maxConcurrentRequests,
      effectiveMax: this.requestCoordinator.effectiveMaxConcurrentRequests,
      aimdDownshifts: this.requestCoordinator.aimdDownshifts,
      consecutiveSuccesses: this.requestCoordinator.consecutiveSuccesses,
      peak: this.requestCoordinator.peakActiveRequests,
      cooldownUntil: this.requestCoordinator.cooldownUntil,
    };
  }

  withConcurrencyScope<T>(scope: string, operation: () => Promise<T>): Promise<T> {
    return this.requestCoordinator.scopeStorage.run(scope, operation);
  }

  /** Pause dispatch across all services sharing this provider; in-flight calls still finish. */
  setRequestsPaused(paused: boolean): void {
    this.requestCoordinator.paused = paused;
    drainCoordinator(this.requestCoordinator);
  }

  getScopeConcurrency(scope: string) {
    const state = this.requestCoordinator.scopes.get(scope);
    return { active: state?.active ?? 0, waiting: Math.max(0, (state?.pending ?? 0) - (state?.active ?? 0)), peak: state?.peak ?? 0 };
  }

  get experimentSettings(): {
    model: string;
    thinking?: 'enabled' | 'disabled';
    reasoningEffort?: LLMReasoningEffort;
    temperature: number;
    maxTokens: number;
    rateLimitRetryPolicy: 'disabled' | 'fixed_delay_max_retries' | 'wait_until_recovered';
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
      ...(this.llmConfig.reasoningEffort ? { reasoningEffort: this.llmConfig.reasoningEffort } : {}),
      temperature: this.llmConfig.temperature,
      maxTokens: this.llmConfig.maxTokens,
      rateLimitRetryPolicy:
        this.llmConfig.rateLimitRetryMaxAttempts === 0
          ? 'disabled'
          : this.llmConfig.rateLimitRetryMaxAttempts === -1 ? 'wait_until_recovered' : 'fixed_delay_max_retries',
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
    const scope = this.requestCoordinator.scopeStorage.getStore();
    const scopeState = scope ? this.requestCoordinator.scopes.get(scope) ?? { active: 0, pending: 0, peak: 0 } : undefined;
    if (scope && scopeState) { this.requestCoordinator.scopes.set(scope, scopeState); scopeState.pending++; }

    // Keep one controller for the logical call so shutdown also cancels cooldown waits.
    const operationController = new AbortController();
    this.activeControllers.add(operationController);
    let rateLimitRetries = 0;
    let rateLimitWaitMs = 0;
    let transientRetries = 0;
    let transientWaitMs = 0;
    const externalWaitIntervals: Array<[number, number]> = [];

    try {
      const reasoningEffort = request.reasoningEffort ?? this.llmConfig.reasoningEffort;
      const useStream = request.stream ?? this.llmConfig.stream ?? false;
      const payload = {
        model: request.model || this.llmConfig.model,
        messages: request.messages,
        temperature: request.temperature ?? this.llmConfig.temperature,
        max_tokens: request.maxTokens ?? this.llmConfig.maxTokens,
        stream: useStream,
        ...(useStream ? { stream_options: { include_usage: true } } : {}),
        ...(this.llmConfig.thinking ? { thinking: { type: this.llmConfig.thinking } } : {}),
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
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
        const waitEndedAt = Date.now();
        const delta = waitEndedAt - waitStartedAt;
        rateLimitWaitMs += delta;
        if (delta > 0) externalWaitIntervals.push([waitStartedAt, waitEndedAt]);

        const releasePermit = await this.acquireRequestPermit(operationController.signal, scope);
        const requestController = new AbortController();
        const abortRequest = () => requestController.abort();
        if (operationController.signal.aborted) abortRequest();
        else operationController.signal.addEventListener('abort', abortRequest, { once: true });
        let timedOut = false;
        const cancelTimeout = this.ctx.setTimeout(() => {
          timedOut = true;
          requestController.abort();
        }, this.llmConfig.timeout);

        const attemptStartedAt = Date.now();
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
            if (/budget_exceeded|insufficient_quota|budget has been exceeded/i.test(errorText)) {
              throw new Error(
                `LLM API错误 (429 预算/配额耗尽，立即中止不重试): ${this.sanitizeErrorText(errorText)}`,
              );
            }
            const retryAfterMs = this.getRetryAfterMs(response);
            if (this.llmConfig.rateLimitRetryMaxAttempts === 0) {
              throw new Error(
                `LLM API错误 (429): 当前 provider 配置禁止自动重试，${this.sanitizeErrorText(errorText)}`,
              );
            }
            if (this.llmConfig.rateLimitRetryMaxAttempts >= 0 && rateLimitRetries >= this.llmConfig.rateLimitRetryMaxAttempts) {
              throw new Error(
                `LLM API错误 (429): 超过最大重试次数 ${this.llmConfig.rateLimitRetryMaxAttempts}，${this.sanitizeErrorText(errorText)}`,
              );
            }
            const fallbackDelayMs = Math.min(
              this.llmConfig.rateLimitRetryBaseDelayMs * 2 ** Math.min(rateLimitRetries, 20),
              this.llmConfig.rateLimitRetryMaxDelayMs,
            );
            // bcilite and per-request cooldown providers use the configured local retry interval instead of gateway 60s Retry-After.
            const cooldownMs = this.config.provider === 'bcilite' || this.llmConfig.perRequestRateLimitCooldown
              ? Math.max(1_000, fallbackDelayMs)
              : Math.max(1_000, fallbackDelayMs, retryAfterMs ?? 0);
            if (this.llmConfig.perRequestRateLimitCooldown) {
              const jitteredCooldownMs = cooldownMs + Math.floor(Math.random() * 1_000);
              rateLimitRetries++;
              logger.warn('LLM 服务过载 (429)，单请求独立冷却后保持固定并发重试', {
                status: response.status,
                retry: rateLimitRetries,
                effectiveMax: this.requestCoordinator.effectiveMaxConcurrentRequests,
                configuredMax: this.requestCoordinator.maxConcurrentRequests,
                waitMs: jitteredCooldownMs,
                error: this.sanitizeErrorText(errorText).slice(0, 200),
              });
              releasePermit();
              const retryWaitStartedAt = Date.now();
              await this.waitForDuration(jitteredCooldownMs, operationController.signal);
              const retryWaitEndedAt = Date.now();
              rateLimitWaitMs += retryWaitEndedAt - retryWaitStartedAt;
              externalWaitIntervals.push([attemptStartedAt, retryWaitEndedAt]);
              continue;
            }
            recordCoordinatorRateLimit(
              this.requestCoordinator,
              Date.now() + cooldownMs,
              this.llmConfig.disableAimdThrottle,
            );
            rateLimitRetries++;
            logger.warn(
              this.llmConfig.disableAimdThrottle
                ? 'LLM 服务过载，等待冷却后保持固定并发重试'
                : 'LLM 服务过载，触发 AIMD 降速并等待错峰重试',
              {
                status: response.status,
                retry: rateLimitRetries,
                effectiveMax: this.requestCoordinator.effectiveMaxConcurrentRequests,
                configuredMax: this.requestCoordinator.maxConcurrentRequests,
                waitMs: Math.max(0, this.requestCoordinator.cooldownUntil - Date.now()),
                error: this.sanitizeErrorText(errorText).slice(0, 200),
              },
            );
            continue;
          }

          if (
            this.llmConfig.retryGateway5xx &&
            (response.status === 502 || response.status === 503 || response.status === 504) &&
            (this.llmConfig.transientRetryMaxAttempts === -1 || transientRetries < this.llmConfig.transientRetryMaxAttempts)
          ) {
            const errorText = await response.text().catch(() => '');
            const delayMs = Math.min(
              this.llmConfig.transientRetryBaseDelayMs * 2 ** Math.min(transientRetries, 20),
              this.llmConfig.transientRetryMaxDelayMs,
            );
            transientRetries++;
            logger.warn('LLM 网关暂时异常 (5xx)，等待后保持固定并发自动重试', {
              status: response.status,
              retry: transientRetries,
              waitMs: delayMs,
              error: this.sanitizeErrorText(errorText).slice(0, 200),
            });
            releasePermit();
            const retryWaitStartedAt = Date.now();
            await this.waitForDuration(delayMs, operationController.signal);
            const retryWaitEndedAt = Date.now();
            transientWaitMs += retryWaitEndedAt - retryWaitStartedAt;
            externalWaitIntervals.push([attemptStartedAt, retryWaitEndedAt]);
            continue;
          }

          if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`LLM API错误 (${response.status}): ${this.sanitizeErrorText(errorText)}`);
          }

          recordCoordinatorSuccess(this.requestCoordinator);

          const contentType = (response.headers?.get?.('content-type') ?? '').toLowerCase();
          const data = (
            useStream && response.body && contentType.includes('text/event-stream')
              ? await this.parseSseResponse(response)
              : await response.json()
          ) as {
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
            finishReason: data.choices?.[0]?.finish_reason,
            contentLength: data.choices?.[0]?.message?.content?.length ?? 0,
            reasoningLength: data.choices?.[0]?.message?.reasoning_content?.length ?? 0,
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
          const result: LLMResponse = {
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
            externalWaitIntervals,
          };
          return result;
        } catch (error) {
          if (
            (this.llmConfig.transientRetryMaxAttempts === -1 || transientRetries < this.llmConfig.transientRetryMaxAttempts) &&
            this.isTransientNetworkError(error, operationController.signal, requestController.signal, timedOut)
          ) {
            const delayMs = Math.min(
              this.llmConfig.transientRetryBaseDelayMs * 2 ** Math.min(transientRetries, 20),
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
            const retryWaitEndedAt = Date.now();
            const delta = retryWaitEndedAt - retryWaitStartedAt;
            transientWaitMs += delta;
            // Deduct BOTH the hung/timed-out attempt window AND backoff wait so gateway stalls never skew net latency
            if (retryWaitEndedAt > attemptStartedAt) {
              externalWaitIntervals.push([attemptStartedAt, retryWaitEndedAt]);
            }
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
      if (scopeState) scopeState.pending = Math.max(0, scopeState.pending - 1);
    }
  }

  private async parseSseResponse(response: Response): Promise<{
    choices: Array<{
      finish_reason?: string | null;
      message: {
        content: string;
        reasoning_content?: string;
        refusal?: string;
      };
    }>;
    usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    model: string;
  }> {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let reasoningContent = '';
    let refusal = '';
    let finishReason: string | null | undefined;
    let usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | undefined;
    let model = this.llmConfig.model;

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return;
      const payloadStr = line.slice(5).trim();
      if (!payloadStr || payloadStr === '[DONE]') return;
      let chunk: {
        model?: string;
        usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null;
        choices?: Array<{
          finish_reason?: string | null;
          delta?: {
            content?: string | null;
            reasoning_content?: string | null;
            refusal?: string | null;
          };
          message?: {
            content?: string | null;
            reasoning_content?: string | null;
            refusal?: string | null;
          };
        }>;
      };
      try {
        chunk = JSON.parse(payloadStr);
      } catch {
        return;
      }
      if (chunk.model) model = chunk.model;
      if (chunk.usage) usage = chunk.usage;
      const choice = chunk.choices?.[0];
      if (!choice) return;
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        finishReason = choice.finish_reason;
      }
      const delta = choice.delta ?? choice.message;
      if (delta?.content) content += delta.content;
      if (delta?.reasoning_content) reasoningContent += delta.reasoning_content;
      if (delta?.refusal) refusal += delta.refusal;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) processLine(line);
      }
      buffer += decoder.decode();
      if (buffer) {
        for (const line of buffer.split(/\r?\n/)) processLine(line);
      }
    } finally {
      reader.releaseLock();
    }

    return {
      model,
      usage,
      choices: [
        {
          finish_reason: finishReason ?? null,
          message: {
            content,
            ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
            ...(refusal ? { refusal } : {}),
          },
        },
      ],
    };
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

  private acquireRequestPermit(signal: AbortSignal, scope?: string): Promise<() => void> {
    if (signal.aborted) return Promise.reject(new Error('LLM 请求已取消'));
    const now = Date.now();
    const effectiveCap = Math.max(
      1,
      Math.min(this.requestCoordinator.maxConcurrentRequests, this.requestCoordinator.effectiveMaxConcurrentRequests),
    );
    if (
      !this.requestCoordinator.paused &&
      !this.requestCoordinator.staggerAfterCooldown &&
      this.requestCoordinator.cooldownUntil <= now &&
      this.requestCoordinator.nextDispatchAt <= now &&
      this.requestCoordinator.waiters.length === 0 &&
      this.requestCoordinator.activeRequests < effectiveCap
    ) {
      this.requestCoordinator.activeRequests++;
      this.requestCoordinator.peakActiveRequests = Math.max(this.requestCoordinator.peakActiveRequests, this.requestCoordinator.activeRequests);
      if (this.requestCoordinator.alwaysStagger) {
        const jitterMs = sampleStaggerMs(this.requestCoordinator.staggerMinMs, this.requestCoordinator.staggerMaxMs);
        if (jitterMs > 0) this.requestCoordinator.nextDispatchAt = now + jitterMs;
      }
      return Promise.resolve(createSharedPermit(this.requestCoordinator, scope));
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter = {
        scope,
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
    options: Pick<LLMRequest, 'temperature' | 'maxTokens' | 'responseFormat' | 'reasoningEffort'> = {}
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
