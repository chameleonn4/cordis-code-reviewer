import { canResumeBenchmark } from '../../types/benchmark-variants.js';
import { Service, type Context } from 'cordis';
import { createServer, type Server } from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { DASHBOARD_HTML } from './dashboard-html.js';
import { readRunControl, requestRunControl } from '../services/benchmark-control.js';
import type {} from '../services/method-memory.js';
import type {} from '../services/memory-learning.js';

export interface ExperimentDashboardConfig {
  reportsDir?: string;
  port?: number;
  coreDir?: string;
}

interface RunReport {
  runId?: unknown;
  split?: unknown;
  status?: unknown;
  interruptionReason?: unknown;
  startedAt?: unknown;
  completedAt?: unknown;
  updatedAt?: unknown;
  selectedPrCount?: unknown;
  completedPrCount?: unknown;
  progressEvents?: unknown;
  activeReview?: unknown;
  activeReviews?: unknown;
  modelConcurrency?: unknown;
  recovery?: unknown;
  resumeIdentity?: unknown;
  workerPid?: unknown;
  codeCacheManifestSha256?: unknown;
  experimentSettings?: unknown;
  contextPolicy?: unknown;
  findingConfidenceThreshold?: unknown;
  semanticJudge?: unknown;
  variants?: unknown;
  control?: unknown;
}

declare module 'cordis' {
  interface Context {
    experimentDashboard: ExperimentDashboardService;
  }
}

const RUN_ID = /^[A-Za-z0-9._-]+$/;
type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

/** Local experiment dashboard with cooperative pause/resume and checkpoint restart. */
export class ExperimentDashboardService extends Service<ExperimentDashboardConfig> {
  static [Service.provide] = 'experimentDashboard';
  static inject = {
    methodMemory: { required: false },
    memoryLearning: { required: false },
  };

  private server?: Server;
  private launching = false;
  private launches = new Map<string, { pid?: number; alive: boolean; logFile: string; error?: string }>();

  constructor(ctx: Context, config: ExperimentDashboardConfig = {}) {
    super(ctx, {
      reportsDir: '../../benchmark-results/runs',
      port: 4178,
      coreDir: process.cwd(),
      ...config,
    });
  }

  get address(): string | undefined {
    const address = this.server?.address();
    if (!address || typeof address === 'string') return undefined;
    return `http://127.0.0.1:${address.port}`;
  }

  protected async start(): Promise<void> {
    if (!Number.isInteger(this.config.port) || this.config.port! < 0 || this.config.port! > 65535) {
      throw new Error('实验面板端口必须是 0 到 65535 之间的整数');
    }
    this.server = createServer((request, response) => {
      void this.handleRequest(request, response).catch((error: unknown) => {
        this.logger.warn(
          '实验面板请求失败: %s',
          error instanceof Error ? error.message : String(error)
        );
        if (!response.headersSent) this.sendJson(response, 500, { error: '读取实验报告失败' });
        else response.destroy();
      });
    });
    await new Promise<void>((resolveListen, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.config.port, '127.0.0.1', () => {
        this.server!.off('error', reject);
        resolveListen();
      });
    });
    this.logger.info('实验面板已启动: %s', this.address);
  }

  protected async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server?.listening) return;
    await new Promise<void>((resolveClose, reject) => {
      server.close((error) => (error ? reject(error) : resolveClose()));
    });
  }

  private async handleRequest(
    request: import('node:http').IncomingMessage,
    response: import('node:http').ServerResponse
  ): Promise<void> {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"
    );
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/api/memory') {
      if (!this.ctx.methodMemory) { this.sendJson(response, 404, { error: '方法记忆服务未启用' }); return; }
      this.sendJson(response, 200, {
        version: this.ctx.methodMemory.version,
        entries: this.ctx.methodMemory.snapshot().entries,
        proposals: this.ctx.methodMemory.proposals(),
        episodes: this.ctx.methodMemory.episodes().map(({ id, repository, playbookVersion, createdAt, feedback }) => ({ id, repository, playbookVersion, createdAt, feedback })),
      });
      return;
    }
    if (url.pathname === '/api/memory/action' && request.method === 'POST') {
      if ((request.headers.origin && request.headers.origin !== this.address) || request.headers['sec-fetch-site'] === 'cross-site') {
        this.sendJson(response, 403, { error: '仅允许本地面板管理记忆' }); return;
      }
      if (!request.headers['content-type']?.startsWith('application/json')) {
        this.sendJson(response, 415, { error: '记忆操作必须使用 JSON' }); return;
      }
      let body = '';
      for await (const chunk of request) {
        body += String(chunk);
        if (body.length > 16_384) { this.sendJson(response, 413, { error: '记忆操作过长' }); return; }
      }
      let input: JsonRecord | undefined;
      try { input = asRecord(JSON.parse(body)); } catch { /* invalid JSON */ }
      if (!input || !this.ctx.methodMemory) { this.sendJson(response, 400, { error: '无效的记忆操作' }); return; }
      try {
        if (input.action === 'apply' && typeof input.id === 'string' && this.ctx.memoryLearning) this.ctx.memoryLearning.applyProposal(input.id);
        else if (input.action === 'reject' && typeof input.id === 'string' && this.ctx.memoryLearning) this.ctx.memoryLearning.rejectProposal(input.id);
        else if (input.action === 'activate' && typeof input.id === 'string') this.ctx.methodMemory.setEntryStatus(input.id, 'active');
        else if (input.action === 'deactivate' && typeof input.id === 'string') this.ctx.methodMemory.setEntryStatus(input.id, 'inactive');
        else if (input.action === 'rollback' && typeof input.version === 'string') this.ctx.methodMemory.rollback(input.version);
        else if (input.action === 'feedback' && this.ctx.memoryLearning
          && typeof input.episodeId === 'string' && typeof input.id === 'string') {
          await this.ctx.memoryLearning.addLabeledFeedback(input.episodeId, input);
        } else { this.sendJson(response, 400, { error: '不支持的记忆操作' }); return; }
        this.sendJson(response, 200, { version: this.ctx.methodMemory.version });
      } catch (error) {
        this.sendJson(response, 409, { error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    const controlMatch = /^\/api\/runs\/([^/]+)\/control$/.exec(url.pathname);
    if (controlMatch && request.method === 'POST') {
      // Browser writes require JSON and a matching origin; GET endpoints never change state.
      if ((request.headers.origin && request.headers.origin !== this.address) || request.headers['sec-fetch-site'] === 'cross-site') {
        this.sendJson(response, 403, { error: '仅允许本地面板控制实验' }); return;
      }
      if (!request.headers['content-type']?.startsWith('application/json')) {
        this.sendJson(response, 415, { error: '控制指令必须使用 JSON' }); return;
      }
      let body = '';
      for await (const chunk of request) {
        body += String(chunk);
        if (body.length > 1024) { this.sendJson(response, 413, { error: '控制指令过长' }); return; }
      }
      let input: JsonRecord | undefined;
      try { input = asRecord(JSON.parse(body)); } catch { /* invalid JSON */ }
      if (!input || !['pause', 'resume', 'start'].includes(String(input.action)) || (input.mode !== undefined && !['resume', 'fresh'].includes(String(input.mode)))) {
        this.sendJson(response, 400, { error: '无效的实验控制指令' }); return;
      }
      const runId = decodeURIComponent(controlMatch[1]);
      const run = await this.readRun(runId);
      if (!run) { this.sendJson(response, 404, { error: '运行报告不存在' }); return; }
      const projected = this.projectRun(run);
      const reportPath = resolve(process.cwd(), this.config.reportsDir!, `${runId}.json`);
      const alive = projected.workerAlive === true;
      if (input.action === 'pause' || input.action === 'resume') {
        if (!alive || asRecord(run.control)?.supported !== true || run.status === 'completed') {
          this.sendJson(response, 409, { error: '此运行当前不可暂停或继续；已退出的实验请点击开始' }); return;
        }
        const control = requestRunControl(reportPath, input.action);
        this.sendJson(response, 202, { control }); return;
      }
      if (alive || this.launching || [...this.launches.values()].some((launch) => launch.alive)) {
        this.sendJson(response, 409, { error: '已有实验正在运行或启动，请勿重复启动' }); return;
      }
      const mode = input.mode === 'fresh' ? 'fresh' : 'resume';
      if (mode === 'resume' && !canResumeBenchmark(run.resumeIdentity)) {
        this.sendJson(response, 409, { error: '此旧运行的恢复版本不兼容，请选择从头开始' }); return;
      }
      if (mode === 'resume' && run.status === 'completed') {
        this.sendJson(response, 409, { error: '此运行已经完成，请选择从头开始' }); return;
      }
      this.launching = true;
      try {
        const directory = resolve(this.config.coreDir!, '../../logs');
        mkdirSync(directory, { recursive: true });
        const logFile = resolve(directory, `${runId}-dashboard-${Date.now()}.log`);
        const fd = openSync(logFile, 'a');
        const nextRunId = mode === 'fresh' ? `${runId}-restart-${Date.now()}` : runId;
        const launch = { alive: true, logFile } as { pid?: number; alive: boolean; logFile: string; error?: string };
        this.launches.set(runId, launch);
        try {
          const child = spawn(process.execPath, ['--import', 'tsx', resolve(this.config.coreDir!, 'scripts/restart-benchmark.ts'), '--run-id', runId, '--mode', mode, '--next-run-id', nextRunId], {
            cwd: this.config.coreDir, windowsHide: true, detached: true,
            stdio: ['ignore', fd, fd], env: { ...process.env, AACR_LLM_MAX_CONCURRENT_REQUESTS: '15' },
          });
          child.once('exit', (code) => {
            launch.alive = false;
            if (code !== 0) launch.error = `启动器退出（${code ?? '被终止'}），请查看日志：${logFile}`;
          });
          child.once('error', () => { launch.alive = false; launch.error = '启动实验进程失败，请查看启动日志'; });
          await new Promise<void>((resolveStart, reject) => { child.once('spawn', resolveStart); child.once('error', reject); });
          launch.pid = child.pid;
          child.unref();
        } catch (error) {
          launch.alive = false;
          launch.error = '启动实验进程失败，请查看启动日志';
          throw error;
        } finally { closeSync(fd); }
        this.sendJson(response, 202, { status: 'starting', logFile, mode, nextRunId });
      } finally { this.launching = false; }
      return;
    }
    if (request.method !== 'GET') {
      response.setHeader('Allow', 'GET');
      this.sendJson(response, 405, { error: '只支持 GET 请求' });
      return;
    }

    if (url.pathname === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(DASHBOARD_HTML);
      return;
    }
    if (url.pathname === '/api/runs') {
      this.sendJson(response, 200, { runs: await this.listRuns() });
      return;
    }
    const runMatch = /^\/api\/runs\/([^/]+)$/.exec(url.pathname);
    if (runMatch) {
      const run = await this.readRun(decodeURIComponent(runMatch[1]));
      if (!run) {
        this.sendJson(response, 404, { error: '运行报告不存在' });
        return;
      }
      this.sendJson(response, 200, this.projectRun(run));
      return;
    }
    const prMatch = /^\/api\/runs\/([^/]+)\/pr$/.exec(url.pathname);
    if (prMatch) {
      const run = await this.readRun(decodeURIComponent(prMatch[1]));
      if (!run) {
        this.sendJson(response, 404, { error: '运行报告不存在' });
        return;
      }
      const variantName = url.searchParams.get('variant');
      const prUrl = url.searchParams.get('pr');
      const variants = this.getVariants(run);
      const variant = variants.find((item) => item.name === variantName);
      const result = variant?.pullRequests.find((item) => item.githubPrUrl === prUrl);
      if (!result) {
        this.sendJson(response, 404, { error: '实验臂或 PR 结果不存在' });
        return;
      }
      this.sendJson(response, 200, {
        success: result.success === true,
        findings: Array.isArray(result.findings) ? result.findings : [],
        errors: Array.isArray(result.errors)
          ? result.errors.map((item) => ({ error: asRecord(item)?.error }))
          : [],
      });
      return;
    }
    this.sendJson(response, 404, { error: '路径不存在' });
  }

  private async listRuns(): Promise<Record<string, unknown>[]> {
    const directory = resolve(process.cwd(), this.config.reportsDir!);
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const runs = await Promise.all(
      entries
        .filter((entry) => entry.isFile() && /^[A-Za-z0-9._-]+\.json$/.test(entry.name))
        .map(async (entry) => {
          try {
            const report = JSON.parse(
              await readFile(resolve(directory, entry.name), 'utf8')
            ) as RunReport;
            const runId = entry.name.slice(0, -5);
            if (report.runId !== runId) return undefined;
            return this.projectRun(report);
          } catch {
            return undefined;
          }
        })
    );
    return runs
      .filter((run): run is Record<string, unknown> => run !== undefined)
      .sort((left, right) =>
        String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? ''))
      );
  }

  private async readRun(runId: string): Promise<RunReport | undefined> {
    if (!RUN_ID.test(runId)) return undefined;
    try {
      const report = JSON.parse(
        await readFile(resolve(process.cwd(), this.config.reportsDir!, `${runId}.json`), 'utf8')
      ) as RunReport;
      return report.runId === runId ? report : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError)
        return undefined;
      throw error;
    }
  }

  private getVariants(report: RunReport): Array<{
    name: string;
    summary: JsonRecord;
    pullRequests: JsonRecord[];
  }> {
    if (!report.variants || typeof report.variants !== 'object' || Array.isArray(report.variants))
      return [];
    return Object.entries(report.variants).map(([name, value]) => {
      const variant = asRecord(value) ?? {};
      return {
        name,
        summary: asRecord(variant.summary) ?? {},
        pullRequests: Array.isArray(variant.pullRequests)
          ? variant.pullRequests.map(asRecord).filter((item): item is JsonRecord => !!item)
          : [],
      };
    });
  }

  private projectRun(report: RunReport): Record<string, unknown> {
    let workerAlive: boolean | undefined;
    if (typeof report.workerPid === 'number' && Number.isInteger(report.workerPid) && report.workerPid > 0) {
      try { process.kill(report.workerPid, 0); workerAlive = true; } catch (error) {
        workerAlive = (error as NodeJS.ErrnoException).code !== 'ESRCH';
      }
    }
    const heartbeatAgeMs = typeof report.updatedAt === 'string' ? Date.now() - Date.parse(report.updatedAt) : undefined;
    const stale = ['running', 'pausing', 'paused'].includes(String(report.status)) && workerAlive !== undefined && (workerAlive === false || (heartbeatAgeMs !== undefined && heartbeatAgeMs > 15_000));
    if (stale) {
      const stopped = workerAlive === false;
      const resetActive = (raw: unknown) => {
        const item = asRecord(raw);
        return item ? { ...item, agentConcurrency: stopped ? { active: 0, waiting: 0, peak: asRecord(item.agentConcurrency)?.peak } : undefined, judgeConcurrency: stopped ? { active: 0, waiting: 0, peak: asRecord(item.judgeConcurrency)?.peak } : undefined } : raw;
      };
      report = { ...report, status: stopped ? 'interrupted' : 'stalled',
        interruptionReason: stopped ? '实验进程已退出；显示最后保存的文件进度，可从恢复点继续。' : '心跳超过 15 秒未更新；并发数据已过期，正在等待进程恢复更新。',
        modelConcurrency: stopped ? { ...asRecord(report.modelConcurrency), active: 0, waiting: 0 } : undefined,
        activeReviews: Object.fromEntries(Object.entries(asRecord(report.activeReviews) ?? {}).map(([key, value]) => [key, resetActive(value)])),
      };
    }
    const variants = this.getVariants(report);
    const settings = asRecord(report.experimentSettings);
    const observedModels = new Set<string>();
    for (const variant of variants) {
      for (const pr of variant.pullRequests) {
        const metrics = asRecord(pr.modelMetrics);
        if (Array.isArray(metrics?.models)) {
          for (const model of metrics.models) {
            if (typeof model === 'string' && model.trim()) observedModels.add(model);
          }
        }
        if (Array.isArray(pr.modelCalls)) {
          for (const call of pr.modelCalls) {
            const model = asRecord(call)?.model;
            if (typeof model === 'string' && model.trim()) observedModels.add(model);
          }
        }
      }
    }
    const models = [...observedModels].sort();
    const configuredModel = typeof settings?.model === 'string' ? settings.model : undefined;
    const active = asRecord(report.activeReview);
    const projectActive = (value: unknown) => {
      const item = asRecord(value);
      const projectConcurrency = (raw: unknown) => { const counts = asRecord(raw); return counts ? { active: counts.active, waiting: counts.waiting, peak: counts.peak } : null; };
      return item ? { githubPrUrl: item.githubPrUrl, variant: item.variant, stage: item.stage, totalFiles: item.totalFiles, completedFiles: item.completedFiles, failedFiles: item.failedFiles, activeFiles: Array.isArray(item.activeFiles) ? item.activeFiles.filter((path) => typeof path === 'string') : [], updatedAt: item.updatedAt, agentConcurrency: projectConcurrency(item.agentConcurrency), judgeConcurrency: projectConcurrency(item.judgeConcurrency) } : null;
    };
    const concurrency = asRecord(report.modelConcurrency);
    const launch = this.launches.get(String(report.runId));
    let requested: ReturnType<typeof readRunControl>;
    try { requested = readRunControl(resolve(process.cwd(), this.config.reportsDir!, `${String(report.runId)}.json`)); } catch { /* last acknowledged control still applies */ }
    return {
      runId: report.runId,
      split: report.split,
      status: launch?.alive && workerAlive !== true ? 'starting' : report.status,
      workerAlive,
      control: {
        supported: asRecord(report.control)?.supported === true,
        requestedAction: requested?.action,
        requestedAt: requested?.requestedAt,
        acknowledgedAt: asRecord(report.control)?.requestedAt,
        startError: launch?.error,
        logFile: launch?.logFile,
      },
      interruptionReason:
        typeof report.interruptionReason === 'string' ? report.interruptionReason : undefined,
      startedAt: report.startedAt,
      completedAt: report.completedAt,
      updatedAt: report.updatedAt,
      selectedPrCount: report.selectedPrCount,
      completedPrCount: report.completedPrCount,
      resumeAvailable: canResumeBenchmark(report.resumeIdentity),
      recovery: (() => { const value = asRecord(report.recovery); return value ? { enabled: value.enabled, resumed: value.resumed, replayedCalls: value.replayedCalls, savedCalls: value.savedCalls } : undefined; })(),
      codeSource: typeof report.codeCacheManifestSha256 === 'string' ? 'local-git-cache' : undefined,
      activeReviews: Object.values(asRecord(report.activeReviews) ?? {}).map(projectActive).filter(Boolean),
      modelConcurrency: concurrency ? { active: concurrency.active, waiting: concurrency.waiting, max: concurrency.max, peak: concurrency.peak, cooldownUntil: concurrency.cooldownUntil } : null,
      activeReview: active ? {
        githubPrUrl: active.githubPrUrl, variant: active.variant, stage: active.stage,
        totalFiles: active.totalFiles, completedFiles: active.completedFiles, failedFiles: active.failedFiles,
        activeFiles: Array.isArray(active.activeFiles) ? active.activeFiles.filter((path) => typeof path === 'string') : [],
        updatedAt: active.updatedAt,
      } : null,
      contextPolicy: report.contextPolicy,
      findingConfidenceThreshold: report.findingConfidenceThreshold,
      semanticJudge: report.semanticJudge,
      models: models.length ? models : configuredModel ? [configuredModel] : [],
      modelIdentitySource: models.length ? 'observed' : configuredModel ? 'configured' : 'unknown',
      experimentSettings: settings
        ? {
            model: settings.model,
            thinking: settings.thinking,
            temperature: settings.temperature,
            maxTokens: settings.maxTokens,
            agentConcurrency: settings.agentConcurrency,
            maxConcurrentRequests: settings.maxConcurrentRequests,
            variantExecution: settings.variantExecution,
          }
        : undefined,
      progressEvents: Array.isArray(report.progressEvents)
        ? report.progressEvents.map((value) => {
            const event = asRecord(value) ?? {};
            return {
              at: event.at,
              status: event.status,
              completedPrCount: event.completedPrCount,
              failedPrCount: event.failedPrCount,
              rateLimitWaitMs: event.rateLimitWaitMs,
            };
          })
        : [],
      variants: variants.map(({ name, summary, pullRequests }) => ({
        name,
        summary,
        pullRequests: pullRequests.map((pr) => ({
          githubPrUrl: pr.githubPrUrl,
          success: pr.success,
          score: this.projectScore(pr.score),
          findingCount: pr.findingCount,
          durationMs: pr.durationMs,
        })),
      })),
    };
  }

  private projectScore(value: unknown): JsonRecord | undefined {
    const score = asRecord(value);
    if (!score) return undefined;
    const result: JsonRecord = {};
    for (const key of [
      'expectedFindings',
      'generatedFindings',
      'locationMatches',
      'categoryLocationMatches',
      'locationPrecision',
      'locationRecall',
      'categoryAndLocationPrecision',
      'categoryAndLocationRecall',
    ]) {
      if (typeof score[key] === 'number') result[key] = score[key];
    }
    const semantic = asRecord(score.semanticScore);
    if (semantic) {
      const safeSemantic: JsonRecord = {};
      for (const key of [
        'precision',
        'recall',
        'balancedScore',
        'expectedFindings',
        'generatedFindings',
      ]) {
        if (typeof semantic[key] === 'number') safeSemantic[key] = semantic[key];
      }
      result.semanticScore = safeSemantic;
    }
    return result;
  }

  private sendJson(
    response: import('node:http').ServerResponse,
    status: number,
    body: unknown
  ): void {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(body));
  }
}

export default ExperimentDashboardService;
