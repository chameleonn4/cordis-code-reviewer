import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { LLMService } from '../src/plugins/services/llm.js';

describe('LLMService', () => {
  let ctx: Context | undefined;

  afterEach(async () => {
    await ctx?.stop();
    ctx = undefined;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('selects bcilite with its separate credential and fifteen request slots', async () => {
    vi.stubEnv('BCILITE_API_KEY', 'test-lite-key');
    ctx = new Context();
    ctx.plugin(LLMService, { provider: 'bcilite' });
    await ctx.start();
    expect(ctx.llm.config).toMatchObject({ baseURL: 'http://10.101.169.111:18080/v1', apiKeyEnv: 'BCILITE_API_KEY', model: 'bcilab-lite' });
    expect(ctx.llm.experimentSettings.maxConcurrentRequests).toBe(15);
    expect(ctx.llm.experimentSettings.maxTokens).toBe(131072);
    expect(ctx.llm.experimentSettings.rateLimitRetryBaseDelayMs).toBe(10000);
    expect(ctx.llm.experimentSettings.rateLimitRetryMaxDelayMs).toBe(10000);
    expect(ctx.llm.experimentSettings.rateLimitRetryMaxAttempts).toBe(-1);
    expect(ctx.llm.experimentSettings.rateLimitRetryPolicy).toBe('wait_until_recovered');
    expect(ctx.llm.experimentSettings.transientRetryMaxAttempts).toBe(-1);
  });

  it('selects the AIXJ profile through the LLM Cordis plugin and allows model overrides', async () => {
    vi.stubEnv('AIXJ_API_KEY', 'test-key');

    ctx = new Context();
    ctx.plugin(LLMService, { provider: 'aixj', model: 'test-aixj-model' });
    await ctx.start();

    expect(ctx.llm.config).toMatchObject({
      provider: 'aixj',
      baseURL: 'https://aixj.vip/v1',
      apiKeyEnv: 'AIXJ_API_KEY',
      model: 'test-aixj-model',
    });
    expect(ctx.llm.experimentSettings.model).toBe('test-aixj-model');
    expect(ctx.llm.experimentSettings.rateLimitRetryMaxAttempts).toBe(0);
  });

  it('forwards JSON response mode to the OpenAI-compatible API', async () => {
    vi.stubEnv('TEST_LLM_API_KEY', 'test-key');
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"findings":[]}' } }],
          model: 'test-model',
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    ctx = new Context();
    ctx.plugin(LLMService, {
      baseURL: 'https://llm.invalid',
      apiKeyEnv: 'TEST_LLM_API_KEY',
      model: 'test-model',
      defaultThinking: 'disabled',
    });
    await ctx.start();

    await ctx.llm.askDetailed('Return JSON', 'JSON only', {
      responseFormat: { type: 'json_object' },
    });

    const request = fetchMock.mock.calls[0]?.[1];
    expect(JSON.parse(String(request?.body))).toMatchObject({
      response_format: { type: 'json_object' },
      model: 'test-model',
      thinking: { type: 'disabled' },
    });
  });

  it('preserves response termination and empty-content diagnostics', async () => {
    vi.stubEnv('TEST_LLM_API_KEY', 'test-key');
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            choices: [{
              finish_reason: 'length',
              message: { content: '', reasoning_content: 'internal reasoning' },
            }],
            model: 'test-model',
            usage: { prompt_tokens: 8, completion_tokens: 12, total_tokens: 20 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
    );

    ctx = new Context();
    ctx.plugin(LLMService, {
      baseURL: 'https://llm.invalid',
      apiKeyEnv: 'TEST_LLM_API_KEY',
      model: 'test-model',
    });
    await ctx.start();

    await expect(ctx.llm.askDetailed('Return JSON')).resolves.toMatchObject({
      content: '',
      finishReason: 'length',
      reasoningContentLength: 'internal reasoning'.length,
      refusalPresent: false,
    });
  });

  it('uses environment overrides for reproducible experiment settings', async () => {
    vi.stubEnv('TEST_LLM_API_KEY', 'test-key');
    vi.stubEnv('TEST_LLM_TEMPERATURE', '0.25');
    vi.stubEnv('TEST_LLM_MAX_TOKENS', '4096');

    ctx = new Context();
    ctx.plugin(LLMService, {
      baseURL: 'https://llm.invalid',
      apiKeyEnv: 'TEST_LLM_API_KEY',
      model: 'test-model',
      defaultTemperature: 0.7,
      defaultTemperatureEnv: 'TEST_LLM_TEMPERATURE',
      defaultMaxTokens: 2000,
      defaultMaxTokensEnv: 'TEST_LLM_MAX_TOKENS',
    });
    await ctx.start();

    expect(ctx.llm.experimentSettings).toEqual({
      model: 'test-model',
      temperature: 0.25,
      maxTokens: 4096,
      rateLimitRetryPolicy: 'wait_until_recovered',
      rateLimitRetryBaseDelayMs: 10000,
      rateLimitRetryMaxDelayMs: 10000,
      rateLimitRetryMaxAttempts: -1,
      maxConcurrentRequests: 3,
      transientRetryMaxAttempts: 2,
      transientRetryBaseDelayMs: 5000,
      transientRetryMaxDelayMs: 30000,
    });
  });

  it('waits and retries 429 responses, exposing retry metrics', async () => {
    vi.stubEnv('TEST_LLM_API_KEY', 'test-key');
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('overloaded', { status: 429 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'ok' } }],
            model: 'test-model',
            usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    ctx = new Context();
    ctx.plugin(LLMService, {
      baseURL: 'https://llm.invalid',
      apiKeyEnv: 'TEST_LLM_API_KEY',
      model: 'test-model',
      rateLimitRetryBaseDelayMs: 1,
      rateLimitRetryMaxDelayMs: 1,
      rateLimitRetryMaxAttempts: 5,
    });
    await ctx.start();

    const result = await ctx.llm.askDetailed('retry');
    expect(result).toMatchObject({ content: 'ok', rateLimitRetries: 1 });
    expect(result.rateLimitWaitMs).toBeGreaterThanOrEqual(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('stops after the configured maximum number of 429 retries', async () => {
    vi.stubEnv('TEST_LLM_API_KEY', 'test-key');
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('overloaded', { status: 429 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    ctx = new Context();
    ctx.plugin(LLMService, {
      baseURL: 'https://llm.invalid',
      apiKeyEnv: 'TEST_LLM_API_KEY',
      model: 'test-model',
      rateLimitRetryBaseDelayMs: 1,
      rateLimitRetryMaxDelayMs: 1,
      rateLimitRetryMaxAttempts: 2,
    });
    await ctx.start();

    await expect(ctx.llm.askDetailed('retry limit')).rejects.toThrow(
      '超过最大重试次数 2',
    );
    // 初始请求 + 2 次重试。
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('keeps the original file request pending through repeated 429s until recovery', async () => {
    vi.useFakeTimers();
    vi.stubEnv('BCILITE_API_KEY', 'test-recovery-key');
    const payloads: unknown[] = [];
    let calls = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation((_url, init) => {
      payloads.push(JSON.parse(String(init?.body)));
      return Promise.resolve(
        ++calls <= 7
          ? new Response('rate limited', { status: 429, headers: { 'Retry-After': '60' } })
          : new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], model: 'bcilab-lite' }))
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    ctx = new Context();
    ctx.plugin(LLMService, { provider: 'bcilite' });
    await ctx.start();
    const pending = ctx.llm.askDetailed('review src/original.ts');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60000);
    await expect(pending).resolves.toMatchObject({ content: 'ok', rateLimitRetries: 7, rateLimitWaitMs: 70000 });
    expect(fetchMock).toHaveBeenCalledTimes(8);
    expect(payloads.every((payload) => JSON.stringify(payload) === JSON.stringify(payloads[0]))).toBe(true);
  });

  it('keeps non-429 HTTP errors fail-fast', async () => {
    vi.stubEnv('TEST_LLM_API_KEY', 'test-key');
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('bad request', { status: 400 })
    );
    vi.stubGlobal('fetch', fetchMock);

    ctx = new Context();
    ctx.plugin(LLMService, {
      baseURL: 'https://llm.invalid',
      apiKeyEnv: 'TEST_LLM_API_KEY',
      model: 'test-model',
    });
    await ctx.start();

    await expect(ctx.llm.askDetailed('fail')).rejects.toThrow('LLM API错误 (400)');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps bcilite network failures pending at ten second intervals until recovery', async () => {
    vi.useFakeTimers();
    vi.stubEnv('BCILITE_API_KEY', 'network-recovery-key');
    let calls = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(() => {
      if (++calls <= 5) return Promise.reject(new TypeError('fetch failed'));
      return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], model: 'bcilab-lite' })));
    });
    vi.stubGlobal('fetch', fetchMock);
    ctx = new Context(); ctx.plugin(LLMService, { provider: 'bcilite' }); await ctx.start();
    const pending = ctx.llm.askDetailed('original file');
    await vi.advanceTimersByTimeAsync(9999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(40001);
    await expect(pending).resolves.toMatchObject({ content: 'ok', transientRetries: 5, transientWaitMs: 50000 });
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('pauses both immediate and queued dispatch while saving in-flight responses', async () => {
    vi.stubEnv('TEST_LLM_API_KEY', 'pause-test-key');
    let finish!: (response: Response) => void;
    const response = () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], model: 'test-model' }));
    const fetchMock = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }))
      .mockImplementation(() => Promise.resolve(response()));
    vi.stubGlobal('fetch', fetchMock);
    ctx = new Context(); ctx.plugin(LLMService, { baseURL: 'https://pause.invalid', apiKeyEnv: 'TEST_LLM_API_KEY', maxConcurrentRequests: 1 }); await ctx.start();
    const first = ctx.llm.askDetailed('in flight');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const queued = ctx.llm.askDetailed('queued');
    ctx.llm.setRequestsPaused(true);
    finish(response());
    await expect(first).resolves.toMatchObject({ content: 'ok' });
    const afterPause = ctx.llm.askDetailed('new while paused');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(ctx.llm.concurrencyStatus).toMatchObject({ active: 0, waiting: 2 });
    ctx.llm.setRequestsPaused(false);
    await Promise.all([queued, afterPause]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('retries transient network failures with separate metrics', async () => {
    vi.stubEnv('TEST_LLM_API_KEY', 'test-key');
    const fetchMock = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'ok' } }],
            model: 'test-model',
            usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    ctx = new Context();
    ctx.plugin(LLMService, {
      baseURL: 'https://llm.invalid',
      apiKeyEnv: 'TEST_LLM_API_KEY',
      model: 'test-model',
      transientRetryMaxAttempts: 1,
      transientRetryBaseDelayMs: 20,
      transientRetryMaxDelayMs: 20,
    });
    await ctx.start();

    const result = await ctx.llm.askDetailed('retry network');
    expect(result).toMatchObject({ content: 'ok', transientRetries: 1 });
    expect(result.transientWaitMs).toBeGreaterThanOrEqual(15);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('limits concurrent requests at the LLM service boundary', async () => {
    vi.stubEnv('TEST_LLM_API_KEY', 'test-key');
    let active = 0;
    let maximum = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      active++;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'ok' } }],
          model: 'test-model',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    ctx = new Context();
    ctx.plugin(LLMService, {
      baseURL: 'https://llm.invalid',
      apiKeyEnv: 'TEST_LLM_API_KEY',
      model: 'test-model',
      maxConcurrentRequests: 2,
    });
    await ctx.start();

    await Promise.all([
      ctx.llm.askDetailed('one'),
      ctx.llm.askDetailed('two'),
      ctx.llm.askDetailed('three'),
    ]);
    expect(maximum).toBe(2);
  });

  it('shares the account concurrency limit across independent service instances', async () => {
    vi.stubEnv('TEST_LLM_API_KEY', 'shared-test-key');
    let active = 0;
    let maximum = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      active++;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 8));
      active--;
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'ok' } }], model: 'test-model' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const first = new Context();
    const second = new Context();
    ctx = first;
    first.plugin(LLMService, {
      baseURL: 'https://llm.shared.invalid',
      apiKeyEnv: 'TEST_LLM_API_KEY',
      model: 'test-model',
      maxConcurrentRequests: 3,
    });
    second.plugin(LLMService, {
      baseURL: 'https://llm.shared.invalid',
      apiKeyEnv: 'TEST_LLM_API_KEY',
      model: 'test-model',
      maxConcurrentRequests: 3,
    });
    await first.start();
    await second.start();

    await Promise.all([
      first.llm.askDetailed('one'),
      first.llm.askDetailed('two'),
      first.llm.askDetailed('three'),
      second.llm.askDetailed('four'),
      second.llm.askDetailed('five'),
      second.llm.askDetailed('six'),
    ]);
    expect(maximum).toBe(3);
    await second.stop();
  });

  it('does not hand queued permits forward when another instance lowers the shared cap', async () => {
    vi.stubEnv('TEST_LLM_API_KEY', 'shared-downshift-key');
    let active = 0;
    let capReduced = false;
    let maximumAfterReduction = 0;
    const releaseResponses: Array<() => void> = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      active++;
      if (capReduced) maximumAfterReduction = Math.max(maximumAfterReduction, active);
      return await new Promise<Response>((resolve) => {
        releaseResponses.push(() => {
          active--;
          resolve(new Response(
            JSON.stringify({ choices: [{ message: { content: 'ok' } }], model: 'test-model' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ));
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const first = new Context();
    const lowerCap = new Context();
    ctx = first;
    first.plugin(LLMService, {
      baseURL: 'https://llm.downshift.invalid',
      apiKeyEnv: 'TEST_LLM_API_KEY',
      model: 'test-model',
      maxConcurrentRequests: 3,
    });
    await first.start();

    const pending = Array.from({ length: 5 }, (_, index) => first.llm.askDetailed(`request-${index}`));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));

    lowerCap.plugin(LLMService, {
      baseURL: 'https://llm.downshift.invalid',
      apiKeyEnv: 'TEST_LLM_API_KEY',
      model: 'test-model',
      maxConcurrentRequests: 1,
    });
    await lowerCap.start();
    capReduced = true;

    releaseResponses[0]();
    releaseResponses[1]();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    releaseResponses[2]();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(maximumAfterReduction).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(fetchMock).toHaveBeenCalledTimes(4);

    for (const release of releaseResponses.slice(3)) release();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(5));
    releaseResponses[4]();
    await Promise.all(pending);
    await lowerCap.stop();
  });

  it('shares a 429 cooldown across service instances', async () => {
    vi.stubEnv('TEST_LLM_API_KEY', 'shared-cooldown-key');
    let rejectFirstResponse!: (response: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => { rejectFirstResponse = resolve; });
    const requestTimes: number[] = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      requestTimes.push(Date.now());
      if (requestTimes.length === 1) return await firstResponse;
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'ok' } }], model: 'test-model' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const first = new Context();
    const second = new Context();
    ctx = first;
    for (const serviceContext of [first, second]) {
      serviceContext.plugin(LLMService, {
        baseURL: 'https://llm.cooldown.invalid',
        apiKeyEnv: 'TEST_LLM_API_KEY',
        model: 'test-model',
        maxConcurrentRequests: 1,
        rateLimitRetryBaseDelayMs: 1,
        rateLimitRetryMaxDelayMs: 1,
        rateLimitRetryMaxAttempts: 5,
      });
      await serviceContext.start();
    }

    const firstCall = first.llm.askDetailed('first');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const secondCall = second.llm.askDetailed('second');
    rejectFirstResponse(new Response('overloaded', { status: 429, headers: { 'Retry-After': '1' } }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await Promise.all([firstCall, secondCall]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(requestTimes[1] - requestTimes[0]).toBeGreaterThanOrEqual(900);
    await second.stop();
  });

  it('cancels a 429 cooldown wait when the Cordis context stops', async () => {
    vi.stubEnv('TEST_LLM_API_KEY', 'test-key');
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('overloaded', {
        status: 429,
        headers: { 'Retry-After': '60' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    ctx = new Context();
    ctx.plugin(LLMService, {
      baseURL: 'https://llm.invalid',
      apiKeyEnv: 'TEST_LLM_API_KEY',
      model: 'test-model',
    });
    await ctx.start();

    const pending = ctx.llm.askDetailed('cancel during cooldown');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await ctx.stop();

    await expect(pending).rejects.toThrow('LLM 请求已取消');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('applies AIMD multiplicative decrease on 429, staggers wakeups, and additively recovers', async () => {
    vi.useFakeTimers();
    vi.stubEnv('TEST_LLM_API_KEY', 'aimd-test-key');
    let calls = 0;
    const dispatchTimes: number[] = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      calls++;
      dispatchTimes.push(Date.now());
      if (calls === 1) {
        return new Response('rate limit exceeded', { status: 429, headers: { 'Retry-After': '1' } });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: `ok-${calls}` } }], model: 'test-model' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    ctx = new Context();
    ctx.plugin(LLMService, {
      baseURL: 'https://llm.aimd.invalid',
      apiKeyEnv: 'TEST_LLM_API_KEY',
      model: 'test-model',
      maxConcurrentRequests: 4,
      rateLimitRetryBaseDelayMs: 1_000,
      rateLimitRetryMaxDelayMs: 1_000,
      rateLimitRetryMaxAttempts: 3,
      aimdRecoverySuccesses: 3,
      staggerMinMs: 200,
      staggerMaxMs: 200,
    });
    await ctx.start();

    expect(ctx.llm.concurrencyStatus.effectiveMax).toBe(4);
    // 1. Trigger a 429 -> multiplicative decrease 4 -> 2
    const firstRetry = ctx.llm.askDetailed('r1');
    await vi.advanceTimersByTimeAsync(10);
    expect(ctx.llm.concurrencyStatus.effectiveMax).toBe(2);
    expect(ctx.llm.concurrencyStatus.aimdDownshifts).toBe(1);

    // 2. Queue 2 more requests during cooldown -> they must wake staggered (>= 200ms apart)
    const r2 = ctx.llm.askDetailed('r2');
    const r3 = ctx.llm.askDetailed('r3');
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all([firstRetry, r2, r3]);

    // Verify staggered dispatch after cooldown: 2nd post-cooldown call waited >= 200ms after 1st
    expect(dispatchTimes.length).toBe(4);
    expect(dispatchTimes[2] - dispatchTimes[1]).toBeGreaterThanOrEqual(200);
    // After 3 consecutive successes (retried r1, r2, r3), AIMD additively recovers 2 -> 3
    expect(ctx.llm.concurrencyStatus.effectiveMax).toBe(3);

    // 3. 3 more successes recover 3 -> 4
    const secondWave = Promise.all([
      ctx.llm.askDetailed('r4'),
      ctx.llm.askDetailed('r5'),
      ctx.llm.askDetailed('r6'),
    ]);
    await vi.advanceTimersByTimeAsync(2_000);
    await secondWave;
    expect(ctx.llm.concurrencyStatus.effectiveMax).toBe(4);
  });

  it('selects bciflash with BCILAB_FLASH_KEY priority, BCIFLASH_API_KEY fallback, high reasoning_effort, and 65536 maxTokens', async () => {
    vi.stubEnv('BCILAB_FLASH_KEY', '');
    vi.stubEnv('BCIFLASH_API_KEY', 'fallback-flash-key');
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"findings":[]}' } }],
            model: 'bcilab-flash',
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    ctx = new Context();
    ctx.plugin(LLMService, { provider: 'bciflash' });
    await ctx.start();

    expect(ctx.llm.config).toMatchObject({
      baseURL: 'http://10.101.169.111:18080/v1',
      model: 'bcilab-flash',
      timeout: 600_000,
    });
    expect(ctx.llm.experimentSettings).toMatchObject({
      model: 'bcilab-flash',
      reasoningEffort: 'high',
      maxTokens: 65536,
      maxConcurrentRequests: 3,
      transientRetryMaxAttempts: 5,
    });

    await ctx.llm.askDetailed('Check diff', 'System');
    const firstReq = fetchMock.mock.calls[0]?.[1];
    expect((firstReq?.headers as Record<string, string>)?.Authorization).toBe('Bearer fallback-flash-key');
    const firstBody = JSON.parse(String(firstReq?.body));
    expect(firstBody.reasoning_effort).toBe('high');
    expect(firstBody.thinking).toBeUndefined();
    expect(firstBody.max_tokens).toBe(65536);

    await ctx.stop();

    // Primary BCILAB_FLASH_KEY overrides fallback and CORDIS_LLM_REASONING_EFFORT overrides effort
    vi.stubEnv('BCILAB_FLASH_KEY', 'primary-flash-key');
    vi.stubEnv('CORDIS_LLM_REASONING_EFFORT', 'low');
    ctx = new Context();
    ctx.plugin(LLMService, { provider: 'bciflash' });
    await ctx.start();
    expect(ctx.llm.experimentSettings.reasoningEffort).toBe('low');

    await ctx.llm.askDetailed('Check diff 2', 'System');
    const secondReq = fetchMock.mock.calls[1]?.[1];
    expect((secondReq?.headers as Record<string, string>)?.Authorization).toBe('Bearer primary-flash-key');
    expect(JSON.parse(String(secondReq?.body)).reasoning_effort).toBe('low');

    await ctx.stop();

    // CORDIS_LLM_REASONING_EFFORT=none disables reasoning_effort
    vi.stubEnv('CORDIS_LLM_REASONING_EFFORT', 'none');
    ctx = new Context();
    ctx.plugin(LLMService, { provider: 'bciflash' });
    await ctx.start();
    expect(ctx.llm.experimentSettings.reasoningEffort).toBeUndefined();
    await ctx.llm.askDetailed('Check diff 3', 'System');
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body)).reasoning_effort).toBeUndefined();
  });

  it('staggers bciflash dispatches and isolates 429 cooldown per request without blocking siblings', async () => {
    vi.useFakeTimers();
    vi.stubEnv('BCILAB_FLASH_KEY', 'flash-stagger-key');
    const dispatchTimes: Array<{ label: string; at: number }> = [];
    let firstReqAttempts = 0;

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: string }> };
      const label = body.messages?.[0]?.content ?? 'unknown';
      dispatchTimes.push({ label, at: Date.now() });
      if (label === 'req-1' && firstReqAttempts === 0) {
        firstReqAttempts++;
        return new Response('rate limit exceeded', {
          status: 429,
          headers: { 'Retry-After': '60' },
        });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: `ok-${label}` } }], model: 'bcilab-flash' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    ctx = new Context();
    ctx.plugin(LLMService, { provider: 'bciflash' });
    await ctx.start();

    const p1 = ctx.llm.askDetailed('req-1');
    const p2 = ctx.llm.askDetailed('req-2');
    const p3 = ctx.llm.askDetailed('req-3');

    // Advance 3s: req-1, req-2, req-3 should be staggered (~600-1200ms apart),
    // and req-2/req-3 should succeed immediately even though req-1 hit 429 with Retry-After: 60.
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(p2).resolves.toMatchObject({ content: 'ok-req-2' });
    await expect(p3).resolves.toMatchObject({ content: 'ok-req-3' });

    const r1Dispatch = dispatchTimes.find((d) => d.label === 'req-1')!;
    const r2Dispatch = dispatchTimes.find((d) => d.label === 'req-2')!;
    const r3Dispatch = dispatchTimes.find((d) => d.label === 'req-3')!;
    expect(r2Dispatch.at - r1Dispatch.at).toBeGreaterThanOrEqual(600);
    expect(r3Dispatch.at - r2Dispatch.at).toBeGreaterThanOrEqual(600);
    expect(ctx.llm.concurrencyStatus.cooldownUntil).toBe(0);

    // Advance 9s more (total 12s < 60s Retry-After): req-1 should retry after ~10-11s and succeed.
    await vi.advanceTimersByTimeAsync(9_000);
    const res1 = await p1;
    expect(res1.content).toBe('ok-req-1');
    expect(res1.rateLimitRetries).toBe(1);
    expect(res1.rateLimitWaitMs).toBeGreaterThanOrEqual(10_000);
    expect(res1.rateLimitWaitMs).toBeLessThan(12_000);
  });

  it('parses SSE text/event-stream responses when streaming is enabled on bciflash', async () => {
    vi.stubEnv('BCILAB_FLASH_KEY', 'flash-sse-key');
    let capturedBody: Record<string, unknown> | undefined;
    const encoder = new TextEncoder();
    const sseChunks = [
      'data: {"model":"bcilab-flash","choices":[{"delta":{"reasoning_content":"step1 "}}]}\n\n',
      'data: {"model":"bcilab-flash","choices":[{"delta":{"reasoning_content":"step2","content":"{\\"ok\\":true}"}}]}\n\n',
      'data: {"model":"bcilab-flash","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120}}\n\n',
      'data: [DONE]\n\n',
    ];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}'));
      const stream = new ReadableStream({
        start(controller) {
          for (const c of sseChunks) controller.enqueue(encoder.encode(c));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    ctx = new Context();
    ctx.plugin(LLMService, { provider: 'bciflash' });
    await ctx.start();

    const res = await ctx.llm.askDetailed('test sse');
    expect(capturedBody?.stream).toBe(true);
    expect(capturedBody?.stream_options).toEqual({ include_usage: true });
    expect(res.content).toBe('{"ok":true}');
    expect(res.reasoningContentLength).toBe('step1 step2'.length);
    expect(res.finishReason).toBe('stop');
    expect(res.usage).toEqual({ promptTokens: 100, completionTokens: 20, totalTokens: 120 });
  });

  it('isolates bciflash 600s timeout from CORDIS_LLM_TIMEOUT_MS=90000', async () => {
    vi.stubEnv('BCILAB_FLASH_KEY', 'flash-timeout-key');
    vi.stubEnv('CORDIS_LLM_TIMEOUT_MS', '90000');
    ctx = new Context();
    ctx.plugin(LLMService, { provider: 'bciflash' });
    await ctx.start();
    expect(ctx.llm.config.timeout).toBe(600_000);
  });
});
