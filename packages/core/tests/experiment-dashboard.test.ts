import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import { Context, Service } from 'cordis';
import { Script } from 'node:vm';
import { DASHBOARD_HTML } from '../src/plugins/dashboard/dashboard-html.js';
import { ExperimentDashboardService } from '../src/plugins/dashboard/experiment-dashboard.js';
import { BenchmarkRunControl } from '../src/plugins/services/benchmark-control.js';
import { MethodMemoryService } from '../src/plugins/services/method-memory.js';
import { MemoryLearningService } from '../src/plugins/services/memory-learning.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
class MemoryLabelModel extends Service {
  static [Service.provide] = 'llm';
  constructor(ctx: Context) { super(ctx, 'llm', true); }
  askDetailed(): Promise<{ content: string; model: string }> {
    return Promise.resolve({ content: '{"lessons":[]}', model: 'mock' });
  }
}

describe('ExperimentDashboardService', () => {
  let ctx: Context | undefined;
  let directory: string | undefined;

  afterEach(async () => {
    await ctx?.stop();
    ctx = undefined;
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = undefined;
    vi.mocked(spawn).mockReset();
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
        resumeIdentity: { version: 2, apiKey: 'private-resume-key' },
        recovery: { enabled: true, resumed: true, replayedCalls: 12, savedCalls: 3, apiKey: 'private-recovery-key' },
        activeReview: { githubPrUrl: 'https://github.com/example/repo/pull/1', variant: 'specialized', stage: 'reviewing', totalFiles: 40, completedFiles: 5, failedFiles: 1, activeFiles: ['src/a.ts', 'src/b.ts'], apiKey: 'private-live-key' },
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
        contextPolicy: 'file',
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
        activeReview?: Record<string, unknown>;
      }>;
    };
    expect(list.runs).toHaveLength(1);
    expect(list.runs[0].runId).toBe('dev-smoke');
    expect(list.runs[0]).toMatchObject({ resumeAvailable: true, recovery: { enabled: true, resumed: true, replayedCalls: 12, savedCalls: 3 } });
    expect(JSON.stringify(list)).not.toContain('private-resume-key');
    expect(JSON.stringify(list)).not.toContain('private-recovery-key');
    expect(list.runs[0].activeReview).toMatchObject({ totalFiles: 40, completedFiles: 5, failedFiles: 1, activeFiles: ['src/a.ts', 'src/b.ts'] });
    expect(list.runs[0].activeReview?.apiKey).toBeUndefined();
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
      contextPolicy?: string;
      findingConfidenceThreshold?: number;
      semanticJudge?: boolean;
      variants: Array<{ pullRequests: Array<Record<string, unknown>> }>;
    };
    expect(detail.contextPolicy).toBe('file');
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
  it('shows and manages the versioned ACE playbook through the local dashboard API', async () => {
    directory = await mkdtemp(join(tmpdir(), 'cordis-memory-dashboard-'));
    ctx = new Context();
    ctx.plugin(MethodMemoryService);
    ctx.plugin(ExperimentDashboardService, { reportsDir: directory, port: 0 });
    await ctx.start();
    const base = ctx.experimentDashboard.address!;
    const page = await fetch(base);
    expect(await page.text()).toContain('ACE 方法记忆');
    const data = await fetch(base + '/api/memory').then((response) => response.json()) as { entries: Array<{ id: string; status: string }>; version: string };
    expect(data.entries).toHaveLength(8);
    const response = await fetch(base + '/api/memory/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ action: 'deactivate', id: data.entries[0].id }),
    });
    expect(response.status).toBe(200);
    expect(ctx.methodMemory.snapshot().entries[0].status).toBe('inactive');
    const denied = await fetch(base + '/api/memory/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://remote.invalid' },
      body: JSON.stringify({ action: 'activate', id: data.entries[0].id }),
    });
    expect(denied.status).toBe(403);
  });
  it('compares labeled answers through the guarded memory API', async () => {
    directory = await mkdtemp(join(tmpdir(), 'cordis-memory-labels-'));
    ctx = new Context();
    ctx.plugin(MethodMemoryService); ctx.plugin(MemoryLabelModel); ctx.plugin(MemoryLearningService);
    ctx.plugin(ExperimentDashboardService, { reportsDir: directory, port: 0 });
    await ctx.start();
    ctx.methodMemory.recordEpisode({ id: 'answer', repository: 'repo', baseCommit: 'base',
      playbookVersion: ctx.methodMemory.version, createdAt: new Date().toISOString(),
      success: true, files: [], feedback: [] });
    const base = ctx.experimentDashboard.address!;
    const send = (input: unknown) => fetch(base + '/api/memory/action', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(input),
    });
    const input = { action: 'feedback', episodeId: 'answer', id: 'answer:1',
      comparison: 'exact_match', prediction: '42', reference: '42' };
    expect((await send(input)).status).toBe(200);
    expect((await send(input)).status).toBe(200);
    expect(ctx.methodMemory.episodes()[0].feedback).toHaveLength(1);
    expect(ctx.methodMemory.episodes()[0].feedback[0]).toMatchObject({ source: 'label', label: 'correct' });
    expect((await send({ ...input, id: 'bad', reference: undefined })).status).toBe(409);
    await expect((await fetch(base)).text()).resolves.toContain('id="memoryFeedback"');
  });
  it('ships executable dashboard JavaScript with file progress', () => {
    const script = DASHBOARD_HTML.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(script).toBeTruthy();
    expect(() => new Script(script!)).not.toThrow();
    expect(DASHBOARD_HTML).toContain('当前 PR 文件进度');
    expect(DASHBOARD_HTML).toContain('从上次继续');
    expect(DASHBOARD_HTML).toContain('从头开始（保留旧报告）');
    expect(DASHBOARD_HTML).toContain('id="startRun"');
    expect(DASHBOARD_HTML).toContain('id="pauseRun"');
  });

  it('sends pause/resume to a running worker without changing its report or recovery points', async () => {
    directory = await mkdtemp(join(tmpdir(), 'cordis-dashboard-control-'));
    const path = join(directory, 'control.json');
    const report = JSON.stringify({ runId: 'control', status: 'running', workerPid: process.pid, updatedAt: new Date().toISOString(), control: { supported: true }, completedPrCount: 1 });
    await writeFile(path, report);
    ctx = new Context(); ctx.plugin(ExperimentDashboardService, { reportsDir: directory, port: 0 }); await ctx.start();
    const base = ctx.experimentDashboard.address!;
    const url = `${base}/api/runs/control/control`;
    const send = (body: unknown, origin = base) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body) });
    const pause = vi.fn();
    const control = new BenchmarkRunControl(path, pause);
    try {
      expect((await send({ action: 'pause' }, 'https://external.invalid')).status).toBe(403);
      expect((await send({ action: 'delete' })).status).toBe(400);
      expect((await send({ action: 'pause' })).status).toBe(202);
      await vi.waitFor(() => expect(pause).toHaveBeenLastCalledWith(true));
      let resumed = false;
      const pending = control.waitForResume().then(() => { resumed = true; });
      expect(resumed).toBe(false);
      const projected = await fetch(`${base}/api/runs/control`).then((r) => r.json());
      expect(projected).toMatchObject({ workerAlive: true, control: { supported: true, requestedAction: 'pause' } });
      expect((await send({ action: 'resume' })).status).toBe(202);
      await pending;
      expect(pause).toHaveBeenLastCalledWith(false);
      expect(await readFile(path, 'utf8')).toBe(report);
      expect(spawn).not.toHaveBeenCalled();
    } finally { control.dispose(); }
  });

  it('starts an interrupted run through the guarded launcher and rejects duplicate clicks', async () => {
    directory = await mkdtemp(join(tmpdir(), 'cordis-dashboard-launch-'));
    await writeFile(join(directory, 'stopped.json'), JSON.stringify({ runId: 'stopped', status: 'interrupted', workerPid: 999999999, resumeIdentity: { version: 2 }, updatedAt: new Date().toISOString() }));
    const child = Object.assign(new EventEmitter(), { pid: 999999998, unref: vi.fn() }) as unknown as ChildProcess;
    vi.mocked(spawn).mockImplementation(() => { queueMicrotask(() => child.emit('spawn')); return child; });
    ctx = new Context(); ctx.plugin(ExperimentDashboardService, { reportsDir: directory, coreDir: join(directory, 'workspace/packages/core'), port: 0 }); await ctx.start();
    const base = ctx.experimentDashboard.address!;
    const send = () => fetch(`${base}/api/runs/stopped/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'start', mode: 'resume' }) });
    const started = await send();
    expect(started.status).toBe(202);
    expect(await started.json()).toMatchObject({ status: 'starting', mode: 'resume', nextRunId: 'stopped' });
    expect(spawn).toHaveBeenCalledOnce();
    expect(vi.mocked(spawn).mock.calls[0]?.[1]).toEqual(expect.arrayContaining(['--run-id', 'stopped', '--mode', 'resume']));
    expect(vi.mocked(spawn).mock.calls[0]?.[2]).toMatchObject({ windowsHide: true, env: { AACR_LLM_MAX_CONCURRENT_REQUESTS: '15' } });
    expect((await send()).status).toBe(409);
    expect(spawn).toHaveBeenCalledOnce();
    child.emit('exit', 1);
    const failed = await fetch(`${base}/api/runs/stopped`).then((r) => r.json()) as { status: string; control: { startError?: string } };
    expect(failed.status).toBe('interrupted');
    expect(failed.control.startError).toContain('启动器退出');
  });

  it('keeps historical reports readable but rejects resuming a removed experiment version', async () => {
    directory = await mkdtemp(join(tmpdir(), 'cordis-dashboard-legacy-'));
    await writeFile(join(directory, 'legacy.json'), JSON.stringify({ runId: 'legacy', status: 'interrupted', resumeIdentity: { version: 1 } }));
    ctx = new Context();
    ctx.plugin(ExperimentDashboardService, { reportsDir: directory, port: 0 });
    await ctx.start();
    const url = `${ctx.experimentDashboard.address}/api/runs/legacy`;
    const historical = await fetch(url);
    expect(historical.status).toBe(200);
    expect(await historical.json()).toMatchObject({ resumeAvailable: false });
    const resumed = await fetch(`${url}/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'start', mode: 'resume' }) });
    expect(resumed.status).toBe(409);
    expect(await resumed.text()).toContain('恢复版本不兼容');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('detects exited workers and hides obsolete concurrency when a live heartbeat is stale', async () => {
    directory = await mkdtemp(join(tmpdir(), 'cordis-dashboard-health-'));
    const path = join(directory, 'health.json');
    const report = { runId: 'health', status: 'running', workerPid: 999999999, updatedAt: new Date().toISOString(), modelConcurrency: { active: 20, waiting: 10, max: 20, peak: 20 }, activeReviews: { specialized: { variant: 'specialized', completedFiles: 3, totalFiles: 288, agentConcurrency: { active: 20, waiting: 10 } } } };
    await writeFile(path, JSON.stringify(report));
    ctx = new Context(); ctx.plugin(ExperimentDashboardService, { reportsDir: directory, port: 0 }); await ctx.start();
    const url = `${ctx.experimentDashboard.address}/api/runs/health`;
    const stopped = await fetch(url).then((response) => response.json()) as Record<string, unknown>;
    expect(stopped).toMatchObject({ status: 'interrupted', modelConcurrency: { active: 0, waiting: 0 }, activeReviews: [{ completedFiles: 3, agentConcurrency: { active: 0 } }] });
    expect(stopped.interruptionReason).toContain('进程已退出');
    await writeFile(path, JSON.stringify({ ...report, workerPid: process.pid, updatedAt: new Date(Date.now() - 20_000).toISOString() }));
    const stale = await fetch(url).then((response) => response.json()) as Record<string, unknown>;
    expect(stale.status).toBe('stalled');
    expect(stale.modelConcurrency).toBeNull();
    await writeFile(path, JSON.stringify({ ...report, workerPid: process.pid, updatedAt: new Date().toISOString() }));
    const healthy = await fetch(url).then((response) => response.json()) as Record<string, unknown>;
    expect(healthy).toMatchObject({ status: 'running', modelConcurrency: { active: 20 } });
  });
});
