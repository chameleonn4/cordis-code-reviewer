import { Service, type Context } from 'cordis';
import { createServer, type Server } from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DASHBOARD_HTML } from './dashboard-html.js';

export interface ExperimentDashboardConfig {
  reportsDir?: string;
  port?: number;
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
  experimentSettings?: unknown;
  contextLevel?: unknown;
  findingConfidenceThreshold?: unknown;
  semanticJudge?: unknown;
  variants?: unknown;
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

/** Serves a local, read-only view of benchmark checkpoint reports. */
export class ExperimentDashboardService extends Service<ExperimentDashboardConfig> {
  static [Service.provide] = 'experimentDashboard';

  private server?: Server;

  constructor(ctx: Context, config: ExperimentDashboardConfig = {}) {
    super(ctx, {
      reportsDir: '../../benchmark-results/runs',
      port: 4178,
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
    this.logger.info('只读实验面板已启动: %s', this.address);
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
    if (request.method !== 'GET') {
      response.setHeader('Allow', 'GET');
      this.sendJson(response, 405, { error: '只支持 GET 请求' });
      return;
    }

    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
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
    return {
      runId: report.runId,
      split: report.split,
      status: report.status,
      interruptionReason:
        typeof report.interruptionReason === 'string' ? report.interruptionReason : undefined,
      startedAt: report.startedAt,
      completedAt: report.completedAt,
      updatedAt: report.updatedAt,
      selectedPrCount: report.selectedPrCount,
      completedPrCount: report.completedPrCount,
      contextLevel: report.contextLevel,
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
