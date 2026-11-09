import { config } from 'dotenv';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { Context } from 'cordis';
import type { ReviewBaselineVariant } from '../src/plugins/services/review-baseline.js';
import { configureOfficialLoader, createRuntimeLoaderConfig, getLoaderService, stopOfficialLoader } from './official-loader.js';
import type { GitService } from '../src/plugins/services/git.js';
import type { AgentManager } from '../src/plugins/services/agent-manager.js';
import type { ReviewBaselineService } from '../src/plugins/services/review-baseline.js';
import type { ContextProvider } from '../src/plugins/services/context-provider.js';
import type { ReviewAggregator } from '../src/plugins/services/review-aggregator.js';
import type { LLMService } from '../src/plugins/services/llm.js';
import type { LLMCallMetrics } from '../src/types/agent.js';
import type { ReviewFinding } from '../src/types/index.js';
import type {
  AacrCategoryScore,
  AacrEvaluationService,
  AacrFindingScore,
  AacrReferenceFinding,
} from '../src/plugins/services/aacr-evaluation.js';

config({ path: resolve(process.cwd(), '../../.env') });

type Variant = 'specialized' | 'specialized-no-method' | ReviewBaselineVariant;
type SplitName = 'development' | 'validation' | 'test';
type TunableSplit = Exclude<SplitName, 'test'>;

interface SplitPr {
  githubPrUrl: string;
  repository: string;
  sourceCommit: string;
  targetCommit: string;
  language: string;
  referenceFile: string;
  referenceSha256: string;
}

interface SplitReferences {
  format: 'aacr-pr-references-v1';
  split: SplitName;
  githubPrUrl: string;
  sourceCommit: string;
  targetCommit: string;
  references: RawComment[];
}

interface RawComment {
  path?: string;
  note?: string;
  category?: string;
  context?: string;
  from_line?: number | null;
  to_line?: number | null;
  side?: string;
}

interface ModelMetrics {
  models?: string[];
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  usageUnavailableCalls?: number;
  estimatedCostUsd?: number;
  costUnavailableCalls?: number;
  rateLimitRetries?: number;
  rateLimitWaitMs?: number;
  transientRetries?: number;
  transientWaitMs?: number;
  llmDurationMs?: number;
}

interface BenchmarkResult {
  githubPrUrl: string;
  repository?: string;
  language?: string;
  sourceCommit?: string;
  targetCommit?: string;
  success?: boolean;
  durationMs?: number;
  promptVersion?: string;
  methodologyEnabled?: boolean;
  variantOrder?: Variant[];
  methodCatalogVersions?: string[];
  findings?: ReviewFinding[];
  findingCount?: number;
  modelMetrics?: ModelMetrics;
  modelCalls?: LLMCallMetrics[];
  score?: AacrFindingScore;
  errors?: Array<{ error?: string }>;
}

interface Options {
  split: TunableSplit;
  limit?: number;
  offset: number;
  prUrl?: string;
  variants: Variant[];
  dryRun: boolean;
  runId: string;
  configPath: string;
  semanticJudge: boolean;
  thinking?: 'enabled' | 'disabled';
  temperature?: number;
  maxTokens?: number;
  minConfidence?: number;
}

const ROOT = resolve(process.cwd(), '../..');
const SPLIT_PATH = resolve(ROOT, 'benchmark-results/aacr-pr-split.json');
const RECORDS_DIR = resolve(ROOT, 'benchmark-results/aacr-pr-split-records');
const CODE_CACHE_ROOT = resolve(ROOT, 'benchmark-results/aacr-code-cache');
const REPO_CACHE = resolve(CODE_CACHE_ROOT, 'repositories');
const CACHE_MANIFEST_DIR = resolve(CODE_CACHE_ROOT, 'manifests');
const OUTPUT_DIR = resolve(ROOT, 'benchmark-results/runs');
const SPECIALIZED_PROMPT_VERSION = 'specialized-four-category-with-method.v4';

interface CachedPullRequest {
  githubPrUrl: string;
  repository: string;
  sourceCommit: string;
  targetCommit: string;
  complete: boolean;
}

interface CodeCacheManifest {
  format: 'aacr-code-cache-v1';
  split: SplitName;
  status: 'complete' | 'incomplete';
  pullRequests: CachedPullRequest[];
}

const codeCacheManifests = new Map<SplitName, CodeCacheManifest>();

function parseArgs(argv: string[]): Options {
  if (argv[0] === '--') argv = argv.slice(1);
  const options: Options = {
    split: 'development',
      variants: [
        'specialized',
        'specialized-no-method',
        'single-model',
        'single-model-no-method',
        'four-generic-calls',
        'four-generic-calls-no-method',
      ],
    offset: 0,
    dryRun: false,
    runId: new Date().toISOString().replace(/[:.]/g, '-'),
    configPath: resolve(process.cwd(), 'cordis.yml'),
    semanticJudge: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--split') {
      const value = argv[++index];
      if (value !== 'development' && value !== 'validation')
        throw new Error('--split 只支持 development 或 validation；test 必须通过冻结后的最终测试流程运行');
      options.split = value;
    } else if (arg === '--limit') {
      const value = Number(argv[++index]);
      if (!Number.isInteger(value) || value < 1) throw new Error('--limit 必须是正整数');
      options.limit = value;
    } else if (arg === '--offset') {
      const value = Number(argv[++index]);
      if (!Number.isInteger(value) || value < 0) throw new Error('--offset 必须是非负整数');
      options.offset = value;
    } else if (arg === '--pr-url') {
      const value = argv[++index];
      if (!value || !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/.test(value))
        throw new Error('--pr-url 必须是完整 GitHub PR URL');
      options.prUrl = value;
    } else if (arg === '--variant') {
      const value = argv[++index];
      if (!['all', 'specialized', 'specialized-no-method', 'single-model', 'single-model-no-method', 'four-generic-calls', 'four-generic-calls-no-method'].includes(value ?? '')) {
        throw new Error('--variant 必须选择 all 或任一带/不带方法库的实验臂');
      }
      options.variants =
        value === 'all'
          ? [
              'specialized',
              'specialized-no-method',
              'single-model',
              'single-model-no-method',
              'four-generic-calls',
              'four-generic-calls-no-method',
            ]
          : [value as Variant];
    } else if (arg === '--run-id') {
      const value = argv[++index];
      if (!value || !/^[A-Za-z0-9._-]+$/.test(value))
        throw new Error('--run-id 仅允许字母、数字、点、下划线和连字符');
      options.runId = value;
    } else if (arg === '--config') {
      options.configPath = resolve(argv[++index] ?? '');
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--semantic-judge') {
      options.semanticJudge = true;
    } else if (arg === '--temperature') {
      const value = Number(argv[++index]);
      if (!Number.isFinite(value) || value < 0 || value > 2)
        throw new Error('--temperature 必须是 0 到 2 之间的数字');
      options.temperature = value;
    } else if (arg === '--thinking') {
      const value = argv[++index];
      if (value !== 'enabled' && value !== 'disabled')
        throw new Error('--thinking 必须是 enabled 或 disabled');
      options.thinking = value;
    } else if (arg === '--max-tokens') {
      const value = Number(argv[++index]);
      if (!Number.isInteger(value) || value < 1)
        throw new Error('--max-tokens 必须是正整数');
      options.maxTokens = value;
    } else if (arg === '--min-confidence') {
      const value = Number(argv[++index]);
      if (!Number.isFinite(value) || value < 0 || value > 1)
        throw new Error('--min-confidence 必须是 0 到 1 之间的数字');
      options.minConfidence = value;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        '用法: pnpm benchmark:aacr -- [--split development|validation] [--limit N] [--offset N] [--pr-url <GitHub PR URL>] [--variant all|specialized|specialized-no-method|single-model|single-model-no-method|four-generic-calls|four-generic-calls-no-method] [--thinking enabled|disabled] [--temperature N] [--max-tokens N] [--min-confidence N] [--run-id ID] [--config <cordis.yml>] [--semantic-judge] [--dry-run]'
      );
      console.log('该入口不支持最终测试集；test 只能通过冻结后的单次最终流程运行。');
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return options;
}

function usesMethodology(variant: Variant): boolean {
  return !variant.endsWith('-no-method');
}

function randomizedVariantOrder(variants: Variant[], seed: string): Variant[] {
  const result = [...variants];
  let state = createHash('sha256').update(seed).digest().readUInt32LE(0) || 1;
  const random = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
  for (let index = result.length - 1; index > 0; index--) {
    const swapIndex = Math.floor(random() * (index + 1));
    [result[index], result[swapIndex]] = [result[swapIndex]!, result[index]!];
  }
  return result;
}

function hashFile(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function codeFingerprint(): { algorithm: 'sha256'; files: string[]; digest: string } {
  const roots = [
    'packages/core/src',
    'packages/core/scripts',
    'packages/core/tests',
    'scripts',
    'patches',
  ];
  const explicitFiles = [
    '.allowed-builds',
    '.npmrc',
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'packages/core/package.json',
    'packages/core/cordis.yml',
    'docs/aacr-experiment-protocol.md',
    'docs/aacr-evaluation-split.md',
    'docs/实验设计与后续开发路线图.md',
    'docs/review-agent-architecture.md',
    'docs/development-plan.md',
  ];
  const files = new Set(explicitFiles);
  const visit = (directory: string): void => {
    for (const entry of readdirSync(resolve(ROOT, directory), { withFileTypes: true })) {
      const relativePath = `${directory}/${entry.name}`;
      if (entry.isDirectory()) visit(relativePath);
      else if (/\.(?:[cm]?[jt]sx?|mjs|json|ya?ml|py)$/i.test(entry.name)) files.add(relativePath);
    }
  };
  for (const root of roots) visit(root);
  const orderedFiles = [...files].sort();
  const hash = createHash('sha256');
  for (const file of orderedFiles) {
    hash.update(file).update('\0').update(readFileSync(resolve(ROOT, file))).update('\0');
  }
  return { algorithm: 'sha256', files: orderedFiles, digest: hash.digest('hex') };
}

function splitSourceHashes(): Record<string, string> {
  const split = JSON.parse(readFileSync(SPLIT_PATH, 'utf8')) as {
    source: { sha256: Record<string, string> };
  };
  return split.source.sha256;
}

function loadSplitPrs(splitName: TunableSplit): SplitPr[] {
  const split = JSON.parse(readFileSync(SPLIT_PATH, 'utf8')) as {
    format: string;
    source: { sha256: Record<string, string> };
    recordsDirectory: string;
    splits: Record<SplitName, { pullRequests: SplitPr[] }>;
  };
  if (split.format !== 'aacr-pr-split-v2')
    throw new Error(`不支持的 split 清单格式: ${split.format}`);
  if (split.recordsDirectory !== 'aacr-pr-split-records')
    throw new Error(`AACR split records 目录无效: ${split.recordsDirectory}`);

  // Only the selected split's metadata is loaded; references stay on disk until review completes.
  const pullRequests = split.splits[splitName].pullRequests;
  for (const pr of pullRequests) {
    if (!pr.referenceFile.startsWith(`${splitName}/`))
      throw new Error(`${splitName} PR 引用了其他 split 的标注文件: ${pr.githubPrUrl}`);
  }
  return pullRequests;
}

function getReferences(pr: SplitPr, splitName: TunableSplit): RawComment[] {
  const relativePath = pr.referenceFile.replace(/\\/g, '/');
  const path = resolve(RECORDS_DIR, relativePath);
  const fromSplitRoot = relative(resolve(RECORDS_DIR, splitName), path);
  if (
    !relativePath.startsWith(`${splitName}/`) ||
    fromSplitRoot === '..' ||
    fromSplitRoot.startsWith(`..${sep}`) ||
    isAbsolute(fromSplitRoot)
  )
    throw new Error(`${splitName} PR 标注路径越界: ${pr.githubPrUrl}`);
  const content = readFileSync(path);
  if (createHash('sha256').update(content).digest('hex') !== pr.referenceSha256)
    throw new Error(`开发集 PR 标注哈希不匹配: ${pr.githubPrUrl}`);
  const record = JSON.parse(content.toString('utf8')) as SplitReferences;
  if (
    record.format !== 'aacr-pr-references-v1' ||
    record.split !== splitName ||
    record.githubPrUrl !== pr.githubPrUrl ||
    record.sourceCommit !== pr.sourceCommit ||
    record.targetCommit !== pr.targetCommit
  ) {
    throw new Error(`${splitName} PR 标注文件与清单不一致: ${pr.githubPrUrl}`);
  }
  return record.references.filter((reference) => reference.path && reference.note?.trim());
}

function repoPathFor(repository: string): string {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))
    throw new Error(`仓库名无效: ${repository}`);
  return resolve(REPO_CACHE, repository.replace('/', '__') + '.git');
}

function gitAt(path: string, args: string[], offline = false): string {
  return execFileSync('git', args, {
    cwd: path,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: offline ? { ...process.env, GIT_NO_LAZY_FETCH: '1' } : process.env,
  });
}

function loadCodeCacheManifest(splitName: SplitName): CodeCacheManifest {
  const cached = codeCacheManifests.get(splitName);
  if (cached) return cached;
  const manifestPath = resolve(CACHE_MANIFEST_DIR, splitName + '.json');
  if (!existsSync(manifestPath))
    throw new Error('缺少 ' + splitName + ' 代码缓存清单；先运行 pnpm cache:aacr');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as CodeCacheManifest;
  if (
    manifest.format !== 'aacr-code-cache-v1' ||
    manifest.split !== splitName ||
    manifest.status !== 'complete'
  ) {
    throw new Error(splitName + ' 代码缓存未完整，拒绝开始评测');
  }
  codeCacheManifests.set(splitName, manifest);
  return manifest;
}

function ensureRepository(pr: SplitPr, splitName: SplitName): string {
  const manifest = loadCodeCacheManifest(splitName);
  const cachedPr = manifest.pullRequests.find((item) => item.githubPrUrl === pr.githubPrUrl);
  if (
    !cachedPr ||
    !cachedPr.complete ||
    cachedPr.repository !== pr.repository ||
    cachedPr.sourceCommit !== pr.sourceCommit ||
    cachedPr.targetCommit !== pr.targetCommit
  ) {
    throw new Error(splitName + ' 缓存清单未包含该 PR 的完整代码: ' + pr.githubPrUrl);
  }

  const path = repoPathFor(pr.repository);
  const remote = 'https://github.com/' + pr.repository + '.git';
  if (!existsSync(path)) throw new Error('缺少本地 bare cache: ' + path);
  if (gitAt(path, ['rev-parse', '--is-bare-repository'], true).trim() !== 'true')
    throw new Error('代码缓存不是 bare repository: ' + path);
  const currentRemote = gitAt(path, ['remote', 'get-url', 'origin'], true).trim();
  if (currentRemote !== remote)
    throw new Error('仓库缓存 origin 不匹配 ' + pr.repository + ': ' + currentRemote);

  for (const commit of [pr.sourceCommit, pr.targetCommit]) {
    if (!/^[0-9a-f]{7,40}$/i.test(commit)) throw new Error('提交号无效: ' + pr.githubPrUrl);
    gitAt(path, ['cat-file', '-e', commit + '^{commit}'], true);
  }
  return path;
}

function summarizeResults(results: BenchmarkResult[]) {
  const summarize = (items: BenchmarkResult[]) => {
    const scoredItems = items.filter((item) => item.success === true && item.score);
    const expected = scoredItems.reduce((sum, item) => sum + (item.score?.expectedFindings ?? 0), 0);
    const generated = scoredItems.reduce((sum, item) => sum + (item.score?.generatedFindings ?? 0), 0);
    const locationMatches = scoredItems.reduce(
      (sum, item) => sum + (item.score?.locationMatches ?? 0),
      0
    );
    const categoryLocationMatches = scoredItems.reduce(
      (sum, item) => sum + (item.score?.categoryLocationMatches ?? 0),
      0
    );
    return {
      prCount: items.length,
      failedPrCount: items.filter((item) => !item.success).length,
      evaluatedPrCount: scoredItems.length,
      expectedFindings: expected,
      generatedFindings: generated,
      locationMatches,
      categoryLocationMatches,
      byCategory: Object.fromEntries(
        [...new Set(scoredItems.flatMap((item) => Object.keys(item.score?.byCategory ?? {})))]
          .sort()
          .map((category) => {
            const categoryItems = scoredItems
              .map((item) => item.score?.byCategory?.[category])
              .filter((item): item is AacrCategoryScore => Boolean(item));
            const categoryExpected = categoryItems.reduce(
              (sum, item) => sum + item.expectedFindings,
              0
            );
            const categoryGenerated = categoryItems.reduce(
              (sum, item) => sum + item.generatedFindings,
              0
            );
            const categoryMatches = categoryItems.reduce((sum, item) => sum + item.matches, 0);
            return [
              category,
              {
                expectedFindings: categoryExpected,
                generatedFindings: categoryGenerated,
                matches: categoryMatches,
                precision: categoryGenerated ? categoryMatches / categoryGenerated : 0,
                recall: categoryExpected ? categoryMatches / categoryExpected : 0,
              },
            ];
          })
      ),
      byReferenceContext: Object.fromEntries(
        [
          ...new Set(
            scoredItems.flatMap((item) => Object.keys(item.score?.byReferenceContext ?? {}))
          ),
        ]
          .sort()
          .map((context) => {
            const contextScores = scoredItems
              .map((item) => item.score?.byReferenceContext?.[context])
              .filter((item): item is NonNullable<typeof item> => Boolean(item));
            const expectedFindings = contextScores.reduce(
              (sum, item) => sum + item.expectedFindings,
              0
            );
            const locationMatches = contextScores.reduce(
              (sum, item) => sum + item.locationMatches,
              0
            );
            const categoryLocationMatches = contextScores.reduce(
              (sum, item) => sum + item.categoryLocationMatches,
              0
            );
            return [
              context,
              {
                expectedFindings,
                locationMatches,
                categoryLocationMatches,
                locationRecall: expectedFindings ? locationMatches / expectedFindings : 0,
                categoryAndLocationRecall: expectedFindings
                  ? categoryLocationMatches / expectedFindings
                  : 0,
              },
            ];
          })
      ),
      locationPrecision: generated ? locationMatches / generated : 0,
      locationRecall: expected ? locationMatches / expected : 0,
      categoryAndLocationPrecision: generated ? categoryLocationMatches / generated : 0,
      categoryAndLocationRecall: expected ? categoryLocationMatches / expected : 0,
      semanticScore: null,
      totalDurationMs: items.reduce((sum, item) => sum + (item.durationMs ?? 0), 0),
      totalRateLimitRetries: items.reduce(
        (sum, item) => sum + (item.modelMetrics?.rateLimitRetries ?? 0),
        0
      ),
      totalRateLimitWaitMs: items.reduce(
        (sum, item) => sum + (item.modelMetrics?.rateLimitWaitMs ?? 0),
        0
      ),
      totalTransientRetries: items.reduce(
        (sum, item) => sum + (item.modelMetrics?.transientRetries ?? 0),
        0
      ),
      totalTransientWaitMs: items.reduce(
        (sum, item) => sum + (item.modelMetrics?.transientWaitMs ?? 0),
        0
      ),
      totalPromptTokens: items.every((item) => item.modelMetrics?.promptTokens !== undefined)
        ? items.reduce((sum, item) => sum + (item.modelMetrics?.promptTokens ?? 0), 0)
        : null,
      totalCompletionTokens: items.every(
        (item) => item.modelMetrics?.completionTokens !== undefined
      )
        ? items.reduce((sum, item) => sum + (item.modelMetrics?.completionTokens ?? 0), 0)
        : null,
      totalEstimatedCostUsd: items.every(
        (item) => item.modelMetrics?.estimatedCostUsd !== undefined
      )
        ? items.reduce((sum, item) => sum + (item.modelMetrics?.estimatedCostUsd ?? 0), 0)
        : null,
      semantic: (() => {
        const semantic = scoredItems.map((item) => item.score?.semanticScore ?? null);
        if (!scoredItems.length || semantic.some((score) => score === null)) return null;
        const scores = semantic.filter(
          (score): score is NonNullable<typeof score> => score !== null
        );
        const expectedSemantic = scores.reduce((sum, score) => sum + score.expectedFindings, 0);
        const generatedSemantic = scores.reduce((sum, score) => sum + score.generatedFindings, 0);
        const matchedSemantic = scores.reduce(
          (sum, score) => sum + score.matchedGeneratedFindings,
          0
        );
        const coveredSemantic = scores.reduce(
          (sum, score) => sum + score.coveredReferenceFindings,
          0
        );
        const semanticPrecision = generatedSemantic ? matchedSemantic / generatedSemantic : 0;
        const semanticRecall = expectedSemantic ? coveredSemantic / expectedSemantic : 0;
        return {
          mode: 'llm-as-judge',
          promptVersion: 'aacr-file-level-semantic.v1',
          models: [...new Set(scores.map((score) => score.model))].sort(),
          expectedFindings: expectedSemantic,
          generatedFindings: generatedSemantic,
          matchedGeneratedFindings: matchedSemantic,
          coveredReferenceFindings: coveredSemantic,
          precision: semanticPrecision,
          recall: semanticRecall,
          balancedScore:
            semanticPrecision + semanticRecall
              ? (2 * semanticPrecision * semanticRecall) / (semanticPrecision + semanticRecall)
              : 0,
          judgeCalls: scores.reduce((sum, score) => sum + score.judgeCalls, 0),
          durationMs: scores.reduce((sum, score) => sum + score.durationMs, 0),
          usageUnavailableCalls: scores.reduce(
            (sum, score) => sum + score.usageUnavailableCalls,
            0
          ),
          rateLimitRetries: scores.reduce((sum, score) => sum + score.rateLimitRetries, 0),
          rateLimitWaitMs: scores.reduce((sum, score) => sum + score.rateLimitWaitMs, 0),
          transientRetries: scores.reduce((sum, score) => sum + score.transientRetries, 0),
          transientWaitMs: scores.reduce((sum, score) => sum + score.transientWaitMs, 0),
          totalTokens: scores.every((score) => score.totalTokens !== undefined)
            ? scores.reduce((sum, score) => sum + (score.totalTokens ?? 0), 0)
            : null,
          estimatedCostUsd: scores.every((score) => score.estimatedCostUsd !== undefined)
            ? scores.reduce((sum, score) => sum + (score.estimatedCostUsd ?? 0), 0)
            : null,
        };
      })(),
    };
  };
  const byLanguage: Record<string, ReturnType<typeof summarize>> = {};
  const languages = [
    ...new Set(
      results.map((item) => item.language).filter((value): value is string => Boolean(value))
    ),
  ].sort();
  for (const language of languages) {
    byLanguage[language] = summarize(results.filter((item) => item.language === language));
  }
  return { overall: summarize(results), byLanguage };
}

interface ReviewRuntime {
  git: GitService;
  contextProvider: ContextProvider;
  agentManager: AgentManager;
  reviewBaseline: ReviewBaselineService;
  aacrEvaluation: AacrEvaluationService;
  reviewAggregator: ReviewAggregator;
  llm: LLMService;
}

function createReviewRuntime(ctx: Context): ReviewRuntime {
  return {
    git: getLoaderService<GitService>(ctx, 'git'),
    contextProvider: getLoaderService<ContextProvider>(ctx, 'contextProvider'),
    agentManager: getLoaderService<AgentManager>(ctx, 'agentManager'),
    reviewBaseline: getLoaderService<ReviewBaselineService>(ctx, 'reviewBaseline'),
    aacrEvaluation: getLoaderService<AacrEvaluationService>(ctx, 'aacrEvaluation'),
    reviewAggregator: getLoaderService<ReviewAggregator>(ctx, 'reviewAggregator'),
    llm: getLoaderService<LLMService>(ctx, 'llm'),
  };
}

async function runVariant(
  runtime: ReviewRuntime,
  variant: Variant,
  pr: SplitPr,
  repositoryPath: string
) {
  const diff = await runtime.git.getDiff(pr.sourceCommit, pr.targetCommit, repositoryPath);
  if (variant === 'specialized' || variant === 'specialized-no-method') {
    const result = await runtime.agentManager.reviewPullRequest(diff);
    return {
      findings: result.findings,
      success: result.success,
      durationMs: result.duration,
      modelMetrics: result.experiment,
      modelCalls: result.files.flatMap((file) =>
        file.results.flatMap((agentResult) => agentResult.llmMetrics ?? []),
      ),
      errors: result.errors,
      promptVersion: usesMethodology(variant)
        ? SPECIALIZED_PROMPT_VERSION
        : 'specialized-four-category-no-method.v1',
      methodologyEnabled: usesMethodology(variant),
      methodCatalogVersions: result.experiment.methodCatalogVersions,
    };
  }
  const result = await runtime.reviewBaseline.run(diff, variant);
  return {
    findings: result.findings,
    success: result.success,
    durationMs: result.durationMs,
    modelMetrics: {
      models: [...new Set(result.calls.map((call) => call.model))],
      promptTokens: result.promptTokens,
      completionTokens: result.completionTokens,
      totalTokens: result.totalTokens,
      usageUnavailableCalls: result.usageUnavailableCalls,
      estimatedCostUsd: result.estimatedCostUsd,
      costUnavailableCalls: result.costUnavailableCalls,
      llmDurationMs: result.calls.reduce((sum, call) => sum + call.durationMs, 0),
      rateLimitRetries: result.calls.reduce((sum, call) => sum + (call.rateLimitRetries ?? 0), 0),
      rateLimitWaitMs: result.calls.reduce((sum, call) => sum + (call.rateLimitWaitMs ?? 0), 0),
      transientRetries: result.calls.reduce((sum, call) => sum + (call.transientRetries ?? 0), 0),
      transientWaitMs: result.calls.reduce((sum, call) => sum + (call.transientWaitMs ?? 0), 0),
    },
    modelCalls: result.calls,
    errors: result.errors,
    promptVersion: result.promptVersion,
    methodologyEnabled: usesMethodology(variant),
    methodCatalogVersions: result.methodCatalogVersion ? [result.methodCatalogVersion] : [],
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.thinking !== undefined)
    process.env.AACR_LLM_THINKING = options.thinking;
  if (options.temperature !== undefined)
    process.env.AACR_LLM_TEMPERATURE = String(options.temperature);
  if (options.maxTokens !== undefined)
    process.env.AACR_LLM_MAX_TOKENS = String(options.maxTokens);
  if (options.minConfidence !== undefined)
    process.env.AACR_MIN_CONFIDENCE = String(options.minConfidence);
  const allPrs = loadSplitPrs(options.split);
  const selectedPrs = options.prUrl
    ? allPrs.filter((pr) => pr.githubPrUrl === options.prUrl)
    : allPrs;
  if (options.prUrl && !selectedPrs.length)
    throw new Error(`PR 不在 ${options.split} 内，拒绝读取其参考标签: ${options.prUrl}`);
  const prs = selectedPrs.slice(options.offset, options.offset + (options.limit ?? selectedPrs.length));
  if (options.dryRun) {
    console.log(
      JSON.stringify(
        {
          split: options.split,
          prCount: prs.length,
          offset: options.offset,
          variants: options.variants,
          labelContentPassedToReview: false,
        },
        null,
        2
      )
    );
    return;
  }

  mkdirSync(OUTPUT_DIR, { recursive: true });
  const output = resolve(OUTPUT_DIR, `${options.runId}.json`);
  if (existsSync(output)) throw new Error(`运行报告已存在，请使用新的 --run-id: ${output}`);
  const { default: Loader } = await import('@cordisjs/loader');
  const methodRuntimeConfig = createRuntimeLoaderConfig(options.configPath);
  const noMethodRuntimeConfig = createRuntimeLoaderConfig(options.configPath, ['methodMemory']);
  process.env.CORDIS_REVIEW_REPO = REPO_CACHE;
  process.env.CORDIS_GIT_OFFLINE = '1';
  const ctx = new Context();
  const noMethodCtx = new Context();
  const report: Record<string, unknown> = {
    format: `aacr-${options.split}-run-v2`,
    runId: options.runId,
    split: options.split,
    sourceSplitSha256: hashFile(SPLIT_PATH),
    sourceDataSha256: splitSourceHashes(),
    selectedReferenceSha256: createHash('sha256')
      .update(prs.map((pr) => pr.referenceSha256).join('\n'))
      .digest('hex'),
    codeCacheManifestSha256: hashFile(
      resolve(CACHE_MANIFEST_DIR, options.split + '.json')
    ),
    gitRevision: (() => {
      try {
        return gitAt(ROOT, ['rev-parse', 'HEAD']).trim();
      } catch {
        return null;
      }
    })(),
    codeFingerprint: codeFingerprint(),
    command: process.argv.slice(2),
    offset: options.offset,
    startedAt: new Date().toISOString(),
    selectedPrCount: prs.length,
    selectedPrUrls: prs.map((pr) => pr.githubPrUrl),
    configPath: options.configPath,
    configSha256: hashFile(options.configPath),
    generatedNoMethodConfigSha256: hashFile(noMethodRuntimeConfig.path),
    disabledPluginIds: ['methodMemory'],
    contextLevel: 'file',
    semanticJudge: options.semanticJudge,
    variants: {},
  };
  const variantResults: Record<Variant, BenchmarkResult[]> = {
    specialized: [],
    'specialized-no-method': [],
    'single-model': [],
    'single-model-no-method': [],
    'four-generic-calls': [],
    'four-generic-calls-no-method': [],
  };
  let completedPrCount = 0;
  const writeCheckpoint = (status: 'running' | 'completed'): void => {
    report.status = status;
    report.completedPrCount = completedPrCount;
    report.variants = Object.fromEntries(
      options.variants.map((variant) => [
        variant,
        {
          summary: summarizeResults(variantResults[variant]),
          pullRequests: variantResults[variant],
        },
      ])
    );
    const updatedAt = new Date().toISOString();
    report.updatedAt = updatedAt;
    const completedResults = Object.values(variantResults).flat();
    const failedPrCount = completedResults.filter((result) => result.success === false).length;
    const rateLimitWaitMs = completedResults.reduce(
      (sum, result) =>
        sum +
        (result.modelMetrics?.rateLimitWaitMs ?? 0) +
        (result.score?.semanticScore?.rateLimitWaitMs ?? 0),
      0
    );
    const progressEvents = Array.isArray(report.progressEvents)
      ? (report.progressEvents as Array<Record<string, unknown>>)
      : [];
    progressEvents.push({
      at: updatedAt,
      status,
      completedPrCount,
      failedPrCount,
      rateLimitWaitMs,
    });
    report.progressEvents = progressEvents;
    if (status === 'completed') report.completedAt = report.updatedAt;
    const temporaryOutput = `${output}.${process.pid}.tmp`;
    writeFileSync(temporaryOutput, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    renameSync(temporaryOutput, output);
  };

  try {
    ctx.plugin(Loader, { name: 'cordis', filename: methodRuntimeConfig.path });
    configureOfficialLoader(ctx);
    await ctx.start();
    noMethodCtx.plugin(Loader, { name: 'cordis', filename: noMethodRuntimeConfig.path });
    configureOfficialLoader(noMethodCtx);
    await noMethodCtx.start();
    const runtime = createReviewRuntime(ctx);
    const noMethodRuntime = createReviewRuntime(noMethodCtx);
    try {
      getLoaderService(ctx, 'methodMemory');
    } catch {
      throw new Error('带方法实验臂要求配置文件装载 methodMemory 插件');
    }
    try {
      getLoaderService(noMethodCtx, 'methodMemory');
      throw new Error('无方法实验臂仍装载了 methodMemory，拒绝开始不公平对照');
    } catch (error) {
      if (error instanceof Error && error.message.includes('仍装载了')) throw error;
    }
    report.contextLevel = runtime.contextProvider.config.contextLevel ?? 'file';
    report.findingConfidenceThreshold = runtime.reviewAggregator.config.minConfidence ?? 0.5;
    report.experimentSettings = {
      ...runtime.llm.experimentSettings,
      minConfidence: report.findingConfidenceThreshold,
      semanticJudge: options.semanticJudge,
    };
    report.methodologyProfiles = {
      enabled: { methodMemoryLoaded: true, configSha256: hashFile(methodRuntimeConfig.path) },
      disabled: {
        methodMemoryLoaded: false,
        disabledPluginIds: ['methodMemory'],
        configSha256: hashFile(noMethodRuntimeConfig.path),
      },
    };
    writeCheckpoint('running');
    for (const pr of prs) {
      console.log(`[${options.split}] ${pr.githubPrUrl}`);
      try {
        const repositoryPath = ensureRepository(pr, options.split);
        const variantOrder = randomizedVariantOrder(options.variants, `${options.runId}:${pr.githubPrUrl}`);
        const pending: Array<{ variant: Variant; variantOrder: Variant[]; result: Awaited<ReturnType<typeof runVariant>> }> = [];
        for (const variant of variantOrder) {
          // Review APIs receive only commits and repository code. Reference comments are read after this returns.
          const selectedRuntime = usesMethodology(variant) ? runtime : noMethodRuntime;
          const result = await runVariant(selectedRuntime, variant, pr, repositoryPath);
          pending.push({ variant, variantOrder, result });
        }
        const references = getReferences(pr, options.split);
        for (const { variant, result } of pending) {
          const score = result.success
            ? await runtime.aacrEvaluation.evaluate(
                result.findings,
                references.map<AacrReferenceFinding>((reference) => ({
                  path: reference.path ?? '',
                  category: reference.category,
                  context: reference.context,
                  fromLine: reference.from_line,
                  toLine: reference.to_line,
                  text: reference.note ?? '',
                })),
                repositoryPath,
                options.semanticJudge
              )
            : undefined;
          variantResults[variant].push({
            githubPrUrl: pr.githubPrUrl,
            repository: pr.repository,
            language: pr.language,
            sourceCommit: pr.sourceCommit,
            targetCommit: pr.targetCommit,
            success: result.success,
            durationMs: result.durationMs,
            promptVersion: result.promptVersion,
            methodologyEnabled: result.methodologyEnabled,
            variantOrder,
            methodCatalogVersions: result.methodCatalogVersions ?? [],
            modelMetrics: result.modelMetrics,
            modelCalls: result.modelCalls,
            findings: result.findings,
            findingCount: result.findings.length,
            score,
            errors: result.errors,
          });
        }
      } catch (error) {
        const errorText = error instanceof Error ? error.message : String(error);
        for (const variant of options.variants)
          variantResults[variant].push({
            githubPrUrl: pr.githubPrUrl,
            success: false,
            errors: [{ error: errorText }],
          });
      }
      completedPrCount++;
      writeCheckpoint('running');
    }
  } finally {
    try {
      await ctx.stop();
    } finally {
      try {
        await stopOfficialLoader(ctx);
      } finally {
        try {
          await noMethodCtx.stop();
        } finally {
          try {
            await stopOfficialLoader(noMethodCtx);
          } finally {
            methodRuntimeConfig.dispose();
            noMethodRuntimeConfig.dispose();
          }
        }
      }
    }
  }
  writeCheckpoint('completed');
  console.log(`评测结果已写入 ${output}`);
  if (options.semanticJudge)
    console.log('评测裁判已启用，检查每条 PR 的 semanticJudgeErrors；有错误的 PR 不计入语义汇总。');
  else console.log('未启用 LLM 语义裁判；当前只有位置/类别诊断，没有 AACR 官方语义分数。');
  if (Object.values(variantResults).flat().some((result) => result.success === false)) {
    process.exitCode = 1;
    console.error('至少一个 PR 审查失败；结果文件已保留失败详情。');
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
