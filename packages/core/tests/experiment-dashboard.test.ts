import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { ExperimentDashboardService } from '../src/plugins/dashboard/experiment-dashboard.js';

describe('ExperimentDashboardService', () => {
  let ctx: Context | undefined;
  let directory: string | undefined;

  afterEach(async () => {
    await ctx?.stop();
    ctx = undefined;
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it('serves projected run data and findings through GET only', async () => {
    directory = await mkdtemp(join(tmpdir(), 'cordis-dashboard-'));
    const reports = join(directory, 'runs');
    await mkdir(reports);
    await writeFile(
      join(reports, 'dev-smoke.json'),
      JSON.stringify({
        runId: 'dev-smoke',
        split: 'development',
        status: 'running',
        interruptionReason: 'private error details are omitted unless explicitly projected',
        startedAt: '2026-11-04T00:00:00.000Z',
        updatedAt: '2026-11-04T00:00:00.000Z',
        selectedPrCount: 1,
        completedPrCount: 0,
        progressEvents: [
          {
            at: '2026-11-04T00:00:00.000Z',
            status: 'running',
            completedPrCount: 0,
            failedPrCount: 0,
            rateLimitWaitMs: 0,
            prompt: 'must not be projected',
          },
        ],
        experimentSettings: {
          model: 'deepseek-flash',
          thinking: 'disabled',
          temperature: 0.2,
          maxTokens: 3000,
          baseURL: 'https://private.example',
          apiKey: 'private-key',
        },
        contextLevel: 'file',
        findingConfidenceThreshold: 0.5,
        semanticJudge: true,
        configPath: 'secret/path.yml',
        modelCalls: [{ prompt: 'private' }],
        variants: {
          specialized: {
            summary: { overall: { generatedFindings: 1 } },
            pullRequests: [
              {
                githubPrUrl: 'https://github.com/example/repo/pull/1',
                success: true,
                findingCount: 1,
                modelMetrics: { models: ['bcilab-flash'] },
                modelCalls: [{ model: 'bcilab-flash', prompt: 'must not be projected' }],
                score: { semanticScore: { balancedScore: 0.5 } },
                findings: [{ message: '<script>alert(1)</script>', file: 'src/a.ts', line: 3 }],
                errors: [],
              },
            ],
          },
        },
      })
    );

    ctx = new Context();
    ctx.plugin(ExperimentDashboardService, { reportsDir: reports, port: 0 });
    await ctx.start();
    const base = ctx.experimentDashboard.address!;

    const page = await fetch(base);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Cordis 实验面板');

    const list = (await fetch(`${base}/api/runs`).then((response) => response.json())) as {
      runs: Array<{
        runId?: string;
        models?: string[];
        modelIdentitySource?: string;
        configPath?: unknown;
        modelCalls?: unknown;
        interruptionReason?: string;
        experimentSettings?: Record<string, unknown>;
        progressEvents?: Array<Record<string, unknown>>;
      }>;
    };
    expect(list.runs).toHaveLength(1);
    expect(list.runs[0].runId).toBe('dev-smoke');
    expect(list.runs[0].configPath).toBeUndefined();
    expect(list.runs[0].modelCalls).toBeUndefined();
    expect(list.runs[0].models).toEqual(['bcilab-flash']);
    expect(list.runs[0].modelIdentitySource).toBe('observed');
    expect(list.runs[0].interruptionReason).toBe(
      'private error details are omitted unless explicitly projected'
    );
    expect(list.runs[0].experimentSettings).toEqual({
      model: 'deepseek-flash',
      thinking: 'disabled',
      temperature: 0.2,
      maxTokens: 3000,
    });
    expect(list.runs[0].progressEvents).toEqual([
      {
        at: '2026-11-04T00:00:00.000Z',
        status: 'running',
        completedPrCount: 0,
        failedPrCount: 0,
        rateLimitWaitMs: 0,
      },
    ]);

    const detail = (await fetch(`${base}/api/runs/dev-smoke`).then((response) =>
      response.json()
    )) as {
      contextLevel?: string;
      findingConfidenceThreshold?: number;
      semanticJudge?: boolean;
      variants: Array<{ pullRequests: Array<Record<string, unknown>> }>;
    };
    expect(detail.contextLevel).toBe('file');
    expect(detail.findingConfidenceThreshold).toBe(0.5);
    expect(detail.semanticJudge).toBe(true);
    expect(detail.variants[0].pullRequests[0].findings).toBeUndefined();
    const pr = (await fetch(
      `${base}/api/runs/dev-smoke/pr?variant=specialized&pr=${encodeURIComponent('https://github.com/example/repo/pull/1')}`
    ).then((response) => response.json())) as { findings: Array<{ message: string }> };
    expect(pr.findings[0].message).toBe('<script>alert(1)</script>');

    const post = await fetch(`${base}/api/runs`, { method: 'POST' });
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET');
    expect((await fetch(`${base}/api/runs/%2e%2e%2fsecret`)).status).toBe(404);
  });
});
