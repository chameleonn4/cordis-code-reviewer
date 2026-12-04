import { afterEach, describe, expect, it } from 'vitest';
import { Context, Service } from 'cordis';
import { AgentManager } from '../src/plugins/services/agent-manager.js';
import { AgentRegistry } from '../src/plugins/services/agent-registry.js';
import { GitService } from '../src/plugins/services/git.js';
import { installHarness } from './helpers/harness.js';
import { ReviewAggregator } from '../src/plugins/services/review-aggregator.js';
import { EvidenceVerifierService, ReviewWorkflowService } from '../src/plugins/services/review-workflow.js';
import { BaseAgent } from '../src/plugins/agents/base-agent.js';
import type { AgentContext, AgentConfig } from '../src/types/agent.js';
import type { GitDiffInfo } from '../src/plugins/services/git.js';
import type { ReviewFinding } from '../src/types/index.js';

class CaptureAgent extends BaseAgent {
  static [Service.provide] = 'captureAgent';
  lastContext?: AgentContext;
  candidates: ReviewFinding[] = [];

  constructor(ctx: Context, config?: Partial<AgentConfig>) {
    super(ctx, {
      id: 'captureAgent',
      name: 'Capture Agent',
      description: 'test agent',
      ...config,
    });
  }

  protected analyze(context: AgentContext): Promise<ReviewFinding[]> {
    this.lastContext = context;
    return Promise.resolve(this.candidates);
  }
}

class FailingAgent extends BaseAgent {
  static [Service.provide] = 'failingAgent';

  constructor(ctx: Context) {
    super(ctx, {
      id: 'failingAgent',
      name: 'Failing Agent',
      description: 'failure propagation test',
    });
  }

  protected analyze(): Promise<ReviewFinding[]> {
    return Promise.reject(new Error('deliberate test failure'));
  }
}

describe('AgentManager - PR 文件变更调度', () => {
  let ctx: Context | undefined;

  afterEach(async () => {
    await ctx?.stop();
    ctx = undefined;
  });

  it('将 GitFileChange 转换为带 diff 元数据的 AgentContext 并聚合结果', async () => {
    ctx = new Context();
    ctx.plugin(AgentRegistry);
    ctx.plugin(GitService, { repoPath: process.cwd() });
    installHarness(ctx);
    ctx.plugin(ReviewAggregator);
    ctx.plugin(EvidenceVerifierService);
    ctx.plugin(ReviewWorkflowService);
    ctx.plugin(CaptureAgent);
    ctx.plugin(AgentManager, { defaultConcurrency: 1 });
    await ctx.start();

    const diff: GitDiffInfo = {
      repositoryPath: '/tmp/repository',
      baseCommit: 'base-sha',
      headCommit: 'head-sha',
      totalAdditions: 1,
      totalDeletions: 1,
      files: [{
        path: 'src/example.ts',
        type: 'modified',
        oldContent: 'const value = 1;\n',
        newContent: 'const value = 2;\n',
        diff: '@@ -1 +1 @@\n-const value = 1;\n+const value = 2;\n',
        additions: 1,
        deletions: 1,
        changedLines: [1],
      }],
    };

    const result = await ctx.agentManager.reviewPullRequest(diff);
    const agent = (ctx as Context & { captureAgent: CaptureAgent }).captureAgent;
    expect(result.success).toBe(true);
    expect(result.files).toHaveLength(1);
    expect(result.files[0].path).toBe('src/example.ts');
    expect(result.findings).toHaveLength(0);
    expect(agent.lastContext).toMatchObject({
      filePath: 'src/example.ts',
      policy: { id: 'file', version: '1.0.0' },
      snippets: [{ kind: 'file', content: 'const value = 2;', source: { side: 'head', startLine: 1, endLine: 1, revision: 'head-sha' } }],
      changeType: 'modified',
      changedLines: [1],
      additions: 1,
      deletions: 1,
    });
    expect(agent.lastContext?.repository).toMatchObject({
      baseCommit: 'base-sha',
      headCommit: 'head-sha',
    });
  });

  it('在 PR 结果中保留失败 Agent 的错误和文件路径', async () => {
    ctx = new Context();
    ctx.plugin(AgentRegistry);
    ctx.plugin(GitService, { repoPath: process.cwd() });
    installHarness(ctx);
    ctx.plugin(ReviewAggregator);
    ctx.plugin(EvidenceVerifierService);
    ctx.plugin(ReviewWorkflowService);
    ctx.plugin(FailingAgent);
    ctx.plugin(AgentManager, { defaultConcurrency: 1 });
    await ctx.start();

    const result = await ctx.agentManager.reviewPullRequest({
      repositoryPath: '/tmp/repository',
      baseCommit: 'base-sha',
      headCommit: 'head-sha',
      totalAdditions: 1,
      totalDeletions: 0,
      files: [{
        path: 'src/failing.ts',
        type: 'added',
        newContent: 'const value = 1;\n',
        diff: '@@ -0,0 +1 @@\n+const value = 1;\n',
        additions: 1,
        deletions: 0,
        changedLines: [1],
      }],
    });

    expect(result.success).toBe(false);
    expect(result.errors).toEqual([
      { path: 'src/failing.ts', error: 'failingAgent: deliberate test failure' },
    ]);
  });

  it('runs the shared workflow for plugin candidates and keeps rejection decisions in the file report', async () => {
    ctx = new Context();
    ctx.plugin(AgentRegistry);
    ctx.plugin(GitService);
    installHarness(ctx);
    ctx.plugin(ReviewAggregator);
    ctx.plugin(EvidenceVerifierService);
    ctx.plugin(ReviewWorkflowService);
    ctx.plugin(CaptureAgent);
    ctx.plugin(AgentManager, { defaultConcurrency: 2 });
    await ctx.start();
    const agent = ctx.get('captureAgent') as CaptureAgent;
    const good: ReviewFinding = {
      id: 'good', agentId: 'captureAgent', type: 'bug', severity: 'warning',
      message: 'Value is incorrect.', file: 'src/example.ts', line: 1, code: 'const value = 2;',
    };
    agent.candidates = [good, { ...good, id: 'bad', code: 'invented code' }];
    const result = await ctx.agentManager.reviewPullRequest({
      repositoryPath: '/fixture', baseCommit: 'base', headCommit: 'head',
      totalAdditions: 1, totalDeletions: 0, files: [{
        path: 'src/example.ts', type: 'added', newContent: 'const value = 2;',
        diff: '@@ -0,0 +1 @@\n+const value = 2;', additions: 1, deletions: 0, changedLines: [1],
      }],
    });
    expect(result.success).toBe(true);
    expect(result.findings).toHaveLength(1);
    expect(result.files[0].workflow?.rejected).toHaveLength(1);
    expect(result.files[0].workflow?.rejected?.[0]).toMatchObject({
      status: 'rejected', reason: 'evidence-not-found', finding: { id: 'bad' },
    });
    expect(result.files[0].results[0].findings).toHaveLength(1);
    expect(result.files[0].results[0].candidates).toHaveLength(2);
  });
});
