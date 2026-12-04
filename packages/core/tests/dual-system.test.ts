import { describe, expect, it } from 'vitest';
import { Context, Service } from 'cordis';
import {
  parseUnifiedDiff,
  mergeWaitIntervalsDuration,
  DualSystemOrchestratorService,
} from '../src/plugins/services/dual-system-orchestrator.js';
import { buildPrTTTAuxTasks, extractLocalDiffHunk } from '../src/context/ttt-task-builder.js';
import {
  computeCalibrationMetrics,
  computeFBeta,
  findingFingerprint,
  MartianEvaluationService,
  parseDedupGroups,
  parseJudgeMatch,
} from '../src/plugins/services/martian-evaluation.js';
import {
  DEFAULT_DUAL_SYSTEM_SPEC,
  DEFAULT_V3_HIGH_RECALL_SPEC,
  diagnoseDevReport,
  shouldPromoteCandidate,
} from '../src/plugins/services/rsi-evolver.js';
import { AgentRegistry } from '../src/plugins/services/agent-registry.js';
import { EvidenceVerifierService } from '../src/plugins/services/evidence-verifier.js';
import { ReviewAggregator } from '../src/plugins/services/review-aggregator.js';
import { ReviewBrainAgent } from '../src/plugins/agents/review-brain-agent.js';
import { ReviewCriticService } from '../src/plugins/services/review-critic.js';
import {
  Sys1DecisionService,
  inferStage1Lang,
  stripGitDiffHeader,
} from '../src/plugins/services/sys1-decision.js';
import {
  RepoContextRetrieverService,
  buildFileOutlineSnippet,
  buildHolisticPrSiblingContext,
  buildPrChangeMap,
  extractBaseTypeSpecifiers,
  extractDiffSymbols,
  extractFindingSymbols,
  extractImportSpecifiers,
  rankCandidatesBM25,
  resolveImportedFiles,
  splitCodeIdentifiers,
} from '../src/plugins/services/repo-context-retriever.js';
import type { LLMResponse } from '../src/types/index.js';
import type { AggregateMartianReport } from '../src/types/dual-system.js';

const SAMPLE_DIFF = `diff --git a/src/auth.py b/src/auth.py
index 1111111..2222222 100644
--- a/src/auth.py
+++ b/src/auth.py
@@ -10,5 +10,7 @@ def check_access(org_ctx, user):
     if not org_ctx:
         return False
-    return org_ctx.member.is_active
+    if org_ctx.token_auth:
+        return org_ctx.member.has_global_access
+    return org_ctx.member is not None and org_ctx.member.is_active
diff --git a/package-lock.json b/package-lock.json
index 3333333..4444444 100644
--- a/package-lock.json
+++ b/package-lock.json
@@ -1,2 +1,2 @@
-"version": "1.0.0"
+"version": "1.0.1"
`;

describe('Cordis × Agnes Dual-System Core', () => {
  it('parses unified diff with accurate head-side changedLines and constructs zero-leakage TTT tasks', () => {
    const diff = parseUnifiedDiff(SAMPLE_DIFF, 'pr-test');
    expect(diff.files).toHaveLength(2);
    expect(diff.files[0].path).toBe('src/auth.py');
    expect(diff.files[0].changedLines).toEqual([12, 13, 14]);

    const tasks = buildPrTTTAuxTasks(diff, 6);
    expect(tasks.length).toBeGreaterThanOrEqual(2);
    for (const t of tasks) {
      expect(t.options.length).toBeGreaterThanOrEqual(2);
      expect(t.correct_index).toBeGreaterThanOrEqual(0);
      expect(t.correct_index).toBeLessThan(t.options.length);
    }
  });

  it('validates Martian dedup group parsing, judge JSON parsing, F-beta, and calibration metrics', () => {
    expect(parseDedupGroups('{"groups": [[0, 2], [1]]}', 3)).toEqual([[0, 2], [1]]);
    expect(parseDedupGroups('{"groups": [[0, 0], [1]]}', 2)).toBeNull();
    expect(parseJudgeMatch('```json\n{"reasoning":"same null bug","match":true,"confidence":0.95}\n```')).toEqual({
      reasoning: 'same null bug',
      match: true,
      confidence: 0.95,
    });
    expect(computeFBeta(0.8, 0.4, 1.0)).toBeCloseTo((2 * 0.8 * 0.4) / 1.2, 5);

    const cal = computeCalibrationMetrics([
      { prob: 0.9, label: 1 },
      { prob: 0.8, label: 1 },
      { prob: 0.2, label: 0 },
      { prob: 0.1, label: 0 },
    ]);
    expect(cal.auroc).toBe(1);
    expect(cal.brierScore).toBeLessThan(0.05);
    expect(cal.ece).toBeLessThan(0.2);
  });

  it('enforces RSI promotion gating when Clean-PR specificity regresses or Core F1 improves', () => {
    const mk = (coreF1: number, spec: number): AggregateMartianReport => ({
      runId: 'r',
      armId: 'E4',
      armLabel: 'test',
      split: 'dev',
      specVersion: 'v0',
      specHash: 'abc',
      createdAt: new Date().toISOString(),
      prCount: 10,
      martianPrCount: 8,
      cleanPrCount: 2,
      profiles: {
        strict: { tp: 4, fp: 2, fn: 4, matchedExcluded: 0, precision: 0.6, recall: 0.5, f1: coreF1, f05: coreF1 },
        core: { tp: 4, fp: 2, fn: 4, matchedExcluded: 0, precision: 0.6, recall: 0.5, f1: coreF1, f05: coreF1 },
        all: { tp: 4, fp: 2, fn: 4, matchedExcluded: 0, precision: 0.6, recall: 0.5, f1: coreF1, f05: coreF1 },
      },
      cleanMetrics: { cleanPrCount: 2, zeroFpPrCount: Math.round(spec * 2), specificity: spec, totalCleanFp: 0, avgFpPerCleanPr: 0 },
      calibration: { sampleCount: 0, positiveCount: 0, ece: 0, brierScore: 0, auroc: null },
      efficiency: {
        totalBrainTokens: 1000, avgBrainTokensPerPr: 100, totalJudgeTokens: 0, avgNetDurationMsPerPr: 80, avgDurationMsPerPr: 100, avgExternalWaitMsPerPr: 20,
        totalFiles: 10, triageSkippedFiles: 3, triageSkipRate: 0.3, tttRunCount: 0, tttFallbackCount: 0, avgTttDurationMs: 0,
      },
      prResults: [],
    });

    expect(shouldPromoteCandidate(mk(0.4, 1.0), mk(0.45, 1.0)).promoted).toBe(true);
    expect(shouldPromoteCandidate(mk(0.4, 1.0), mk(0.50, 0.5)).promoted).toBe(false);
    expect(shouldPromoteCandidate(mk(0.4, 1.0), mk(0.401, 1.0)).promoted).toBe(false);
  });

  it('merges overlapping external 429/backoff wait intervals accurately without double-subtracting', () => {
    // Three concurrent requests waiting on overlapping 429/backoff windows: [100, 400], [200, 500], [700, 900]
    // Union = [100, 500] (400ms) + [700, 900] (200ms) = 600ms
    expect(
      mergeWaitIntervalsDuration(
        [
          [100, 400],
          [200, 500],
          [700, 900],
        ],
        0,
        1000,
      ),
    ).toBe(600);
    // Clipped to window [250, 800]: [250, 500] (250ms) + [700, 800] (100ms) = 350ms
    expect(
      mergeWaitIntervalsDuration(
        [
          [100, 400],
          [200, 500],
          [700, 900],
        ],
        250,
        800,
      ),
    ).toBe(350);
  });

  it('runs end-to-end DualSystemOrchestrator with lockfile triage skip + L1 evidence verifier', async () => {
    class MockBrainLLM extends Service {
      config = { model: 'bcilab-lite' };
      experimentSettings = { maxTokens: 4096 };
      calls = 0;
      constructor(ctx: Context) {
        super(ctx, 'llm', true);
      }
      async askDetailed(): Promise<LLMResponse> {
        this.calls++;
        return {
          model: 'bcilab-lite',
          content: JSON.stringify({
            findings: [
              {
                category: 'bug',
                severity: 'error',
                line: 13,
                endLine: 13,
                message: 'AttributeError when org_ctx.member is None for token_auth requests',
                description: 'Line 13 accesses org_ctx.member.has_global_access without checking member is not None.',
                evidence: 'return org_ctx.member.has_global_access',
                suggestion: 'Check org_ctx.member is not None before accessing has_global_access.',
                confidence: 0.9,
              },
              {
                category: 'bug',
                severity: 'warning',
                line: 99,
                message: 'Hallucinated out-of-range finding should be rejected by L1 verifier',
                evidence: 'nonexistent()',
                confidence: 0.9,
              },
            ],
          }),
          usage: { promptTokens: 200, completionTokens: 80, totalTokens: 280 },
        };
      }
    }

    const ctx = new Context();
    ctx.plugin(AgentRegistry);
    ctx.plugin(EvidenceVerifierService);
    ctx.plugin(ReviewAggregator, { minConfidence: 0 });
    ctx.plugin(MockBrainLLM);
    ctx.plugin(Sys1DecisionService, { enabled: false });
    ctx.plugin(ReviewBrainAgent);
    ctx.plugin(DualSystemOrchestratorService);
    await ctx.start();

    try {
      const diff = parseUnifiedDiff(SAMPLE_DIFF, 'pr-auth');
      const out = await ctx.dualSystemOrchestrator!.reviewPrDiff(diff, {
        prTitle: 'Token auth access check',
        spec: DEFAULT_DUAL_SYSTEM_SPEC,
      });

      // package-lock.json must be deterministically skipped by Sys1 triage
      expect(out.triageSkippedFiles).toBe(1);
      expect(out.totalFiles).toBe(2);
      // Hallucinated line 99 finding must be rejected by L1 EvidenceVerifier; real line 13 finding kept
      expect(out.findings).toHaveLength(1);
      expect(out.findings[0].file).toBe('src/auth.py');
      expect(out.findings[0].line).toBe(13);
      expect(out.brainTokens).toBe(280);
    } finally {
      await ctx.stop();
    }
  });

  it('extracts multi-language diff symbols and resolves cross-file imports deterministically', () => {
    const diff = parseUnifiedDiff(SAMPLE_DIFF, 'pr-auth');
    const authFile = diff.files[0];
    const symbols = extractDiffSymbols(authFile, 6);
    expect(symbols).toContain('check_access');

    const tsImports = extractImportSpecifiers(
      'packages/features/bookings/lib/handleNewBooking.ts',
      `import { validateAvailability } from "./availability";\nimport { CalendarService } from "@calcom/core/CalendarService";`,
    );
    expect(tsImports).toContain('./availability');
    expect(tsImports).toContain('@calcom/core/CalendarService');

    const tree = [
      'packages/features/bookings/lib/handleNewBooking.ts',
      'packages/features/bookings/lib/availability.ts',
      'packages/core/CalendarService.ts',
      'packages/core/unrelated.ts',
    ];
    const resolved = resolveImportedFiles(
      'packages/features/bookings/lib/handleNewBooking.ts',
      tsImports,
      tree,
      new Set(tree),
    );
    expect(resolved).toContain('packages/features/bookings/lib/availability.ts');
    expect(resolved).toContain('packages/core/CalendarService.ts');
  });

  it('deduplicates calibration samples by stable fingerprint after ReviewAggregator rewrites finding IDs', async () => {
    class MockJudgeLLM extends Service {
      calls = 0;
      constructor(ctx: Context) {
        super(ctx, 'llm', true);
      }
      async askDetailed(prompt: string): Promise<LLMResponse> {
        this.calls++;
        if (prompt.includes('identifying duplicate code review comments')) {
          return {
            model: 'mock-judge',
            content: JSON.stringify({ groups: [[0]] }),
            usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
          };
        }
        const isAcceptedRealBug = prompt.includes('Null dereference on member');
        return {
          model: 'mock-judge',
          content: JSON.stringify({
            reasoning: isAcceptedRealBug ? 'exact match' : 'not matching',
            match: isAcceptedRealBug,
            confidence: isAcceptedRealBug ? 0.95 : 0.9,
          }),
          usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
        };
      }
    }

    const ctx = new Context();
    ctx.plugin(MockJudgeLLM);
    ctx.plugin(ReviewAggregator, { minConfidence: 0 });
    ctx.plugin(MartianEvaluationService);
    await ctx.start();

    try {
      const acceptedRaw = {
        id: 'reviewBrainAgent-src/auth.py-13-rawid1',
        agentId: 'reviewBrainAgent',
        type: 'bug',
        severity: 'error' as const,
        file: 'src/auth.py',
        line: 13,
        startLine: 13,
        endLine: 13,
        message: 'Null dereference on member',
        code: 'return org_ctx.member.has_global_access',
        metadata: { confidence: 0.82, sys1RealBugProbability: 0.82 },
      };
      const rejectedRaw = {
        id: 'reviewBrainAgent-src/auth.py-14-rawid2',
        agentId: 'reviewBrainAgent',
        type: 'bug',
        severity: 'warning' as const,
        file: 'src/auth.py',
        line: 14,
        startLine: 14,
        endLine: 14,
        message: 'Minor speculative check',
        code: 'return org_ctx.member is not None',
        metadata: { confidence: 0.25, sys1RealBugProbability: 0.25 },
      };

      // Simulate ReviewAggregator rewriting finding IDs on accepted findings
      const aggregatedAccepted = ctx.reviewAggregator.aggregate([acceptedRaw]);
      expect(aggregatedAccepted[0].id).not.toBe(acceptedRaw.id);
      expect(findingFingerprint(aggregatedAccepted[0])).toBe(findingFingerprint(acceptedRaw));

      const evalRes = await ctx.martianEvaluation!.evaluatePr({
        entry: {
          id: 'dev-pr-cal-dedup',
          repo: 'demo/repo',
          language: 'python',
          split: 'dev',
          prTitle: 'Test cal dedup',
          url: 'https://example.com/pr/1',
          isClean: false,
          goldenComments: [
            { id: 'g1', comment: 'org_ctx.member can be None', severity: 'High', category: 'bug' },
          ],
        },
        findings: aggregatedAccepted,
        allL1Candidates: [acceptedRaw, rejectedRaw],
        brainTokens: 200,
        durationMs: 1000,
        triageSkippedFiles: 0,
        totalFiles: 1,
      });

      // Exactly 2 calibration samples (1 accepted TP + 1 rejected FP), ZERO double counting!
      expect(evalRes.calibrationSamples).toHaveLength(2);
      const accSample = evalRes.calibrationSamples!.find((s) => s.accepted);
      const rejSample = evalRes.calibrationSamples!.find((s) => !s.accepted);
      expect(accSample).toEqual({ prob: 0.82, label: 1, accepted: true, filePath: 'src/auth.py' });
      expect(rejSample).toEqual({ prob: 0.25, label: 0, accepted: false, filePath: 'src/auth.py' });
    } finally {
      await ctx.stop();
    }
  });

  it('batches L2 gate across multiple files into ONE PR-level gatePrFindings call with online TTT disabled', async () => {
    const multiFileDiff = `diff --git a/src/a.py b/src/a.py
--- a/src/a.py
+++ b/src/a.py
@@ -1,3 +1,4 @@
 def foo(x):
+    return x.bar()
     return None
diff --git a/src/b.py b/src/b.py
--- a/src/b.py
+++ b/src/b.py
@@ -1,3 +1,4 @@
 def baz(y):
+    return y.qux()
     return None
`;

    class MockMultiFileBrainLLM extends Service {
      config = { model: 'bcilab-lite' };
      experimentSettings = { maxTokens: 4096 };
      constructor(ctx: Context) {
        super(ctx, 'llm', true);
      }
      async askDetailed(prompt: string): Promise<LLMResponse> {
        const isFileA = prompt.includes('Target File: src/a.py');
        return {
          model: 'bcilab-lite',
          content: JSON.stringify({
            findings: [
              {
                category: 'bug',
                severity: 'error',
                line: 2,
                endLine: 2,
                message: isFileA ? 'x may be None in foo' : 'y may be None in baz',
                evidence: isFileA ? 'return x.bar()' : 'return y.qux()',
                confidence: 0.85,
              },
            ],
          }),
          usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
        };
      }
    }

    const triageCalls: Array<{ enableTtt?: boolean; tttTaskCount: number }> = [];
    const gatePrCalls: Array<{ findingCount: number; enableTtt?: boolean; tttTaskCount: number }> = [];

    class SpySys1Service extends Sys1DecisionService {
      override async triageFiles(_prTitle: any, diff: any, tttTasks: any = [], overrides: any = {}) {
        triageCalls.push({ enableTtt: overrides.enableTtt, tttTaskCount: tttTasks.length });
        return {
          decisions: diff.files.map((f: any) => ({
            filePath: f.path,
            riskTier: 'high' as const,
            reviewProbability: 0.9,
            contextPolicy: 'file' as const,
            entropy: 0.1,
            skipped: false,
          })),
        };
      }

      override async gatePrFindings(_prTitle: any, _diff: any, findings: any[], tttTasks: any = [], overrides: any = {}) {
        gatePrCalls.push({
          findingCount: findings.length,
          enableTtt: overrides.enableTtt,
          tttTaskCount: tttTasks.length,
        });
        const enriched = findings.map((f) => ({
          ...f,
          metadata: { ...f.metadata, confidence: 0.88, sys1RealBugProbability: 0.88 },
        }));
        return {
          decisions: enriched.map((f) => ({
            findingId: f.id,
            filePath: f.file,
            line: f.line ?? 1,
            realBugProbability: 0.88,
            entropy: 0.2,
            accepted: true,
            threshold: 0.48,
          })),
          accepted: enriched,
          rejected: [],
        };
      }
    }

    const ctx = new Context();
    ctx.plugin(AgentRegistry);
    ctx.plugin(EvidenceVerifierService);
    ctx.plugin(ReviewAggregator, { minConfidence: 0 });
    ctx.plugin(MockMultiFileBrainLLM);
    ctx.plugin(SpySys1Service, { enabled: true, enableTtt: true });
    ctx.plugin(ReviewBrainAgent);
    ctx.plugin(DualSystemOrchestratorService);
    await ctx.start();

    try {
      const diff = parseUnifiedDiff(multiFileDiff, 'pr-batch-gate');
      const out = await ctx.dualSystemOrchestrator!.reviewPrDiff(diff, {
        prTitle: 'Batch gate test',
        spec: DEFAULT_DUAL_SYSTEM_SPEC,
        sys1Overrides: { enableTtt: true },
      });

      // Triage runs ONCE without TTT
      expect(triageCalls).toHaveLength(1);
      expect(triageCalls[0].enableTtt).toBe(false);
      expect(triageCalls[0].tttTaskCount).toBe(0);

      // PR-level gatePrFindings runs ONCE across ALL 2 files with online TTT forced off in V4
      expect(gatePrCalls).toHaveLength(1);
      expect(gatePrCalls[0].findingCount).toBe(2);
      expect(gatePrCalls[0].enableTtt).toBe(false);
      expect(gatePrCalls[0].tttTaskCount).toBe(0);
      expect(out.findings).toHaveLength(2);
    } finally {
      await ctx.stop();
    }
  });

  it('splits camelCase/snake_case identifiers and ranks rare-symbol matches first via in-memory BM25', () => {
    const tokens = splitCodeIdentifiers('validateBookingAvailability org_ctx_member');
    expect(tokens).toContain('validatebookingavailability');
    expect(tokens).toContain('booking');
    expect(tokens).toContain('availability');
    expect(tokens).toContain('org_ctx_member');
    expect(tokens).toContain('member');

    const ranked = rankCandidatesBM25(
      'check_access org_ctx.member.has_global_access token_auth',
      [
        { item: 'noise-1', text: 'function renderHeader() { return getTitle(); }' },
        { item: 'exact-hit', text: 'class OrgMember { has_global_access: boolean; token_auth: boolean; }' },
        { item: 'partial', text: 'const auth = check_access(ctx);' },
      ],
      2,
    );
    expect(ranked).toHaveLength(2);
    expect(ranked[0].item).toBe('exact-hit');
    expect(ranked[0].score).toBeGreaterThan(ranked[1].score);
  });

  it('builds PR cross-file change map and extracts external symbols for gray-zone 1-hop lookup', () => {
    const multiDiff = parseUnifiedDiff(
      `diff --git a/src/auth.py b/src/auth.py
--- a/src/auth.py
+++ b/src/auth.py
@@ -1,3 +1,4 @@
 def check_access(org_ctx, user):
+    return verify_org_token(org_ctx.member)
     return False
diff --git a/src/tokens.py b/src/tokens.py
--- a/src/tokens.py
+++ b/src/tokens.py
@@ -1,3 +1,4 @@
 def verify_org_token(member):
+    return member.is_admin
     return False
`,
      'pr-map',
    );
    const map = buildPrChangeMap(multiDiff, 'src/auth.py');
    expect(map).toContain('PR Cross-File Change Map');
    expect(map).toContain('src/tokens.py');
    expect(map).toContain('verify_org_token');

    const syms = extractFindingSymbols({
      message: 'Potential crash when calling `verify_org_token` with None `org_ctx.member`',
      description: 'verify_org_token dereferences member.is_admin without guard.',
      code: 'return verify_org_token(org_ctx.member)',
    });
    expect(syms).toContain('verify_org_token');
  });

  it('exercises high-recall mode, activated full-repo rank, PR change map, and find_relevant without dead Pass-2 or Sys1 gray-zone rejudge', async () => {
    const twoFileDiff = `diff --git a/src/auth.py b/src/auth.py
--- a/src/auth.py
+++ b/src/auth.py
@@ -1,4 +1,9 @@
 def check_access(org_ctx, user):
+    token = org_ctx.token
+    flag = org_ctx.is_valid
+    extra = org_ctx.scope
+    scope = flag and extra
+    return verify_org_token(org_ctx.member, token)
     return False
diff --git a/src/tokens.py b/src/tokens.py
--- a/src/tokens.py
+++ b/src/tokens.py
@@ -1,4 +1,5 @@
 def verify_org_token(member, token):
+    return member.is_admin and token is not None
     return False
`;

    const brainPrompts: Array<{ prompt: string; system: string }> = [];
    class MockV3BrainLLM extends Service {
      config = { model: 'bcilab-lite' };
      experimentSettings = { maxTokens: 4096 };
      constructor(ctx: Context) {
        super(ctx, 'llm', true);
      }
      async askDetailed(prompt: string, system = ''): Promise<LLMResponse> {
        brainPrompts.push({ prompt, system });
        const isAuth = prompt.includes('Target File: src/auth.py');
        if (isAuth) {
          return {
            model: 'bcilab-lite',
            content: JSON.stringify({
              findings: [
                {
                  category: 'bug',
                  severity: 'error',
                  line: 6,
                  endLine: 6,
                  message: 'Null member passed to verify_org_token',
                  description: 'org_ctx.member may be None before calling verify_org_token.',
                  evidence: 'return verify_org_token(org_ctx.member, token)',
                  confidence: 0.78,
                },
              ],
            }),
            usage: { promptTokens: 130, completionTokens: 60, totalTokens: 190 },
          };
        }
        return {
          model: 'bcilab-lite',
          content: JSON.stringify({ findings: [] }),
          usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
        };
      }
    }

    let findRelCalls = 0;

    class MockV3RepoRetriever extends RepoContextRetrieverService {
      override async retrieveCandidatePoolForFile(_params: any) {
        return {
          headSnippets: [],
          candidates: [
            {
              id: 'pr-sib:0:src/tokens.py',
              path: 'src/tokens.py',
              kind: 'dependency' as const,
              symbol: 'verify_org_token',
              startLine: 1,
              endLine: 5,
              reasonCode: 'same-pr-sibling',
              reasonDetail: 'Sibling file in PR',
              summary: 'def verify_org_token(member, token): return member.is_admin',
              content: 'def verify_org_token(member, token):\n    return member.is_admin and token is not None',
              bm25Score: 3.5,
            },
          ],
          symbolsExtracted: ['verify_org_token'],
          headFileIncluded: false,
          rawCandidateCount: 1,
          retrievalMs: 1,
          diagnostics: [],
        };
      }
      override async materializeCandidates() {
        return [
          {
            id: 'dep:tokens',
            kind: 'dependency' as const,
            content: 'def verify_org_token(member, token):\n    return member.is_admin',
            symbol: 'verify_org_token',
            reason: { code: 'same-pr-sibling', detail: 'Same PR' },
            source: {
              path: 'src/tokens.py',
              side: 'head' as const,
              revision: 'refs/pr/1',
              startLine: 1,
              endLine: 2,
              contentHash: 'abc',
            },
          },
        ];
      }
    }

    class MockV3Sys1Service extends Sys1DecisionService {
      override async triageFiles(_prTitle: any, diff: any) {
        // Deliberately give low pHigh (<0.40) to verify PR-relative top-ratio activates full-repo!
        return {
          decisions: diff.files.map((f: any, idx: number) => ({
            filePath: f.path,
            riskTier: 'low' as const,
            reviewProbability: 0.9,
            highRiskProbability: idx === 0 ? 0.28 : 0.15,
            contextPolicy: 'diff-only' as const,
            entropy: 0.4,
            skipped: false,
          })),
        };
      }
      override async findRelevantSnippets(_prTitle: any, _fc: any, candidates: any[]) {
        findRelCalls++;
        return {
          selected: candidates,
          scores: candidates.map((c) => ({ id: c.id, path: c.path, prob: 0.85, kept: true })),
        };
      }
      override async gatePrFindings(_prTitle: any, _diff: any, findings: any[]) {
        const enriched = findings.map((f) => ({
          ...f,
          metadata: { ...f.metadata, confidence: 0.72, sys1RealBugProbability: 0.72 },
        }));
        return {
          decisions: enriched.map((f) => ({
            findingId: f.id,
            filePath: f.file,
            line: f.line ?? 1,
            realBugProbability: 0.72,
            entropy: 0.3,
            accepted: true,
            threshold: 0.42,
          })),
          accepted: enriched,
          rejected: [],
        };
      }
    }

    const ctx = new Context();
    ctx.plugin(AgentRegistry);
    ctx.plugin(EvidenceVerifierService);
    ctx.plugin(ReviewAggregator, { minConfidence: 0 });
    ctx.plugin(MockV3BrainLLM);
    ctx.plugin(MockV3RepoRetriever);
    ctx.plugin(MockV3Sys1Service, { enabled: true });
    ctx.plugin(ReviewBrainAgent);
    ctx.plugin(DualSystemOrchestratorService);
    await ctx.start();

    try {
      const diff = parseUnifiedDiff(twoFileDiff, 'pr-v3-routes');
      const out = await ctx.dualSystemOrchestrator!.reviewPrDiff(diff, {
        prTitle: 'V4 cleaned orchestrator routes integration',
        spec: DEFAULT_V3_HIGH_RECALL_SPEC,
        repoBarePath: 'mock-bare',
        prHeadRef: 'refs/pr/1',
        contextMode: 'auto',
        hunterMode: 'high-recall',
        enablePrChangeMap: true,
        fullRepoTopRatio: 0.5,
        enableFindRelevant: true,
      });

      // High-recall prompt must NOT contain 'Max concrete findings', MUST put target context BEFORE PR Cross-File Change Map
      expect(brainPrompts[0].prompt).not.toContain('Max concrete findings');
      expect(brainPrompts[0].prompt).toContain('PR Cross-File Change Map');
      expect(brainPrompts[0].prompt.indexOf('<source>')).toBeLessThan(
        brainPrompts[0].prompt.indexOf('PR Cross-File Change Map'),
      );
      // Top-50% relative rank activated full-repo for src/auth.py despite pHigh=0.28 < 0.40
      expect(out.fullRepoFiles).toBe(1);
      expect(findRelCalls).toBe(1);
      expect(out.findRelevantFiles).toBe(1);
      expect(out.findRelevantSnippetsKept).toBe(1);
      expect(out.findings).toHaveLength(1);
      expect(out.findings[0].metadata?.sys1RealBugProbability).toBeCloseTo(0.72, 5);
    } finally {
      await ctx.stop();
    }
  });

  it('extracts exact local diff hunk around deep lines so multi-hunk files are never gated blind', () => {
    const multiHunkDiff = parseUnifiedDiff(
      `diff --git a/src/long.ts b/src/long.ts
--- a/src/long.ts
+++ b/src/long.ts
@@ -5,3 +5,4 @@
 const header = 1;
+const topChange = 2;
 const keep = 3;
@@ -480,3 +481,4 @@
 function cancelReminders() {
+  scheduleCancelWithoutAwait();
 }
`,
      'pr-hunks',
    );
    const hunk = extractLocalDiffHunk(multiHunkDiff.files[0], 482, 500);
    expect(hunk).toContain('@@ -480,3 +481,4 @@');
    expect(hunk).toContain('scheduleCancelWithoutAwait');
    expect(hunk).not.toContain('topChange');
  });

  it('supports V4 multilingual retrieval: SCSS imports, Rails autoload, base-class extraction, file outline, and holistic PR diff', () => {
    // 1. SCSS @import / @use
    const scssSpecs = extractImportSpecifiers('app/assets/stylesheets/header.scss', `@use "./mixins";\n@import "variables";`, 48, true);
    expect(scssSpecs).toContain('./mixins');
    expect(scssSpecs).toContain('variables');

    // 2. Ruby / Rails autoloading prioritizing app/ and lib/ over spec/
    const rbSpecs = extractImportSpecifiers(
      'app/models/post.rb',
      `class Post < ActiveRecord::Base\n  include Discourse::Utils\n  def process\n    UploadCreator.new(self).create_for\n  end\nend`,
      48,
      true,
    );
    expect(rbSpecs).toContain('Discourse::Utils');
    expect(rbSpecs).toContain('UploadCreator');
    const rbTree = [
      'spec/lib/upload_creator_spec.rb',
      'lib/upload_creator.rb',
      'app/models/post.rb',
      'lib/discourse/utils.rb',
    ];
    const rbResolved = resolveImportedFiles('app/models/post.rb', rbSpecs, rbTree, new Set(rbTree), 10);
    expect(rbResolved).toContain('lib/upload_creator.rb');
    expect(rbResolved).toContain('lib/discourse/utils.rb');
    expect(rbResolved).not.toContain('spec/lib/upload_creator_spec.rb');

    // 3. Python / Java / TS base class & interface extraction
    expect(extractBaseTypeSpecifiers('api.py', 'class BrowserEndpoint(Endpoint, MixinBase):\n    pass')).toEqual(['Endpoint', 'MixinBase']);
    expect(extractBaseTypeSpecifiers('Client.java', 'public class ClientAuth extends BaseAuth implements PolicyCheck<String>, Serializable {')).toEqual(['BaseAuth', 'PolicyCheck']);
    expect(extractBaseTypeSpecifiers('Handler.ts', 'export class ApiHandler extends BaseHandler implements IHandler {')).toEqual(['BaseHandler', 'IHandler']);

    // 4. Large-file symbol outline snippet
    const outline = buildFileOutlineSnippet(
      'app/models/upload.rb',
      'class Upload\n  def resize\n  end\n  def downsize(w, h)\n  end\nend\n',
      'refs/pr/1',
    );
    expect(outline?.reason.code).toBe('file-outline');
    expect(outline?.content).toContain('L1: class Upload');
    expect(outline?.content).toContain('L4: def downsize(w, h)');

    // 5. Holistic small PR sibling diff view (2..6 files, <=24K, skips test siblings for prod target)
    const multiDiff = parseUnifiedDiff(
      `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,2 @@\n+export const x = 1;\ndiff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -1,1 +1,2 @@\n+export const y = 2;\ndiff --git a/a.test.ts b/a.test.ts\n--- a/a.test.ts\n+++ b/a.test.ts\n@@ -1,1 +1,2 @@\n+expect(x).toBe(1);\n`,
      'pr-holistic',
    );
    const holistic = buildHolisticPrSiblingContext(multiDiff, 'a.ts');
    expect(holistic).toContain('b.ts');
    expect(holistic).not.toContain('a.ts');
    expect(holistic).not.toContain('a.test.ts');
    expect(buildHolisticPrSiblingContext(multiDiff, 'a.ts', 10, 8_000, 6)).toBe('');
    expect(buildHolisticPrSiblingContext(multiDiff, 'a.ts', 24_000, 8_000, 2)).toBe('');
  });

  it('executes PR-level ReviewCriticService with 3-tier Progressive Disclosure, duplicate merge, test-file veto, and 0-call skip', async () => {
    const criticDiff = parseUnifiedDiff(
      `diff --git a/src/auth.py b/src/auth.py
--- a/src/auth.py
+++ b/src/auth.py
@@ -1,4 +1,6 @@
 def login(user):
+    token = user.session.token
+    check = user.is_active
     return token
diff --git a/tests/test_auth.py b/tests/test_auth.py
--- a/tests/test_auth.py
+++ b/tests/test_auth.py
@@ -1,2 +1,3 @@
 def test_login():
+    assert login(None) is None
`,
      'pr-critic',
    );

    let llmCalls = 0;
    class MockCriticLLM extends Service {
      config = { model: 'bcilab-flash' };
      experimentSettings = { maxTokens: 65536 };
      constructor(ctx: Context) {
        super(ctx, 'llm', true);
      }
      async askDetailed(prompt: string, system = ''): Promise<LLMResponse> {
        llmCalls++;
        if (system.includes('FINAL adversarial gatekeeper')) {
          expect(prompt).toContain('[TEST FILE]');
          return {
            model: 'bcilab-flash',
            content: JSON.stringify({
              decisions: [
                {
                  index: 0,
                  verdict: 'confirm',
                  confidence: 0.88,
                  reason: 'user.session dereferenced before null check',
                  triggerPath: 'user=None -> AttributeError',
                  mergedIntoIndex: null,
                },
                {
                  index: 1,
                  verdict: 'duplicate',
                  confidence: 0.70,
                  reason: 'Same null user root cause as #0',
                  triggerPath: '',
                  mergedIntoIndex: 0,
                },
                {
                  index: 2,
                  verdict: 'confirm',
                  confidence: 0.58,
                  reason: 'Minor warning below asymmetric warningThreshold 0.70',
                  triggerPath: 'edge case',
                  mergedIntoIndex: null,
                },
                {
                  index: 3,
                  verdict: 'reject',
                  confidence: 0.12,
                  reason: 'Test fixture nitpick',
                  triggerPath: '',
                  mergedIntoIndex: null,
                },
              ],
            }),
            usage: { promptTokens: 400, completionTokens: 120, totalTokens: 520 },
          };
        }
        // Brain hunter mock
        if (prompt.includes('Target File: src/auth.py')) {
          return {
            model: 'bcilab-flash',
            content: JSON.stringify({
              findings: [
                {
                  category: 'bug',
                  severity: 'error',
                  line: 2,
                  endLine: 2,
                  message: 'Null user dereference on user.session.token',
                  evidence: 'token = user.session.token',
                  confidence: 0.8,
                },
                {
                  category: 'bug',
                  severity: 'error',
                  line: 3,
                  endLine: 3,
                  message: 'Duplicate null user dereference on user.is_active',
                  evidence: 'check = user.is_active',
                  confidence: 0.75,
                },
                {
                  category: 'bug',
                  severity: 'warning',
                  line: 3,
                  endLine: 3,
                  message: 'Secondary warning on is_active',
                  evidence: 'check = user.is_active',
                  confidence: 0.65,
                },
              ],
            }),
            usage: { promptTokens: 200, completionTokens: 80, totalTokens: 280 },
          };
        }
        return {
          model: 'bcilab-flash',
          content: JSON.stringify({
            findings: [
              {
                category: 'test_gap',
                severity: 'warning',
                line: 2,
                endLine: 2,
                message: 'Test fixture nitpick',
                evidence: 'assert login(None) is None',
                confidence: 0.6,
              },
            ],
          }),
          usage: { promptTokens: 150, completionTokens: 50, totalTokens: 200 },
        };
      }
    }

    const ctx = new Context();
    ctx.plugin(AgentRegistry);
    ctx.plugin(EvidenceVerifierService);
    ctx.plugin(ReviewAggregator, { minConfidence: 0 });
    ctx.plugin(MockCriticLLM);
    ctx.plugin(ReviewBrainAgent);
    ctx.plugin(ReviewCriticService);
    ctx.plugin(DualSystemOrchestratorService);
    await ctx.start();

    try {
      // 0 candidates -> 0 Critic LLM calls
      const emptyRes = await ctx.reviewCritic!.critiquePrCandidates({
        prTitle: 'Empty',
        diff: criticDiff,
        candidates: [],
      });
      expect(emptyRes.criticCalls).toBe(0);
      expect(llmCalls).toBe(0);

      // End-to-end orchestrator with Critic + Layer 1 Risk Navigation + Layer 2 Inline + Layer 3 Watchlist
      const out = await ctx.dualSystemOrchestrator!.reviewPrDiff(criticDiff, {
        prTitle: 'Auth + Test',
        spec: DEFAULT_V3_HIGH_RECALL_SPEC,
        hunterMode: 'high-recall',
        enableCritic: true,
        skipSys1Gate: true,
        criticOptions: { confirmThreshold: 0.5, warningThreshold: 0.7, watchlistThreshold: 0.3 },
      });

      expect(out.prRiskNavigation?.totalChangedFiles).toBe(2);
      expect(out.errors).toEqual([]);
      expect(out.l1VerifiedCandidates).toHaveLength(4);
      expect(out.criticCalls).toBe(1);
      expect(out.criticTokens).toBe(520);
      expect(out.findings).toHaveLength(1);
      expect(out.findings[0].metadata?.criticConfidence).toBe(0.88);
      expect(out.watchlistFindings).toHaveLength(1);
      expect(out.watchlistFindings![0].metadata?.criticConfidence).toBe(0.58);
      expect(out.l1VerifiedCandidates).toHaveLength(4);
    } finally {
      await ctx.stop();
    }
  });

  it('diagnoseDevReport prioritizes high-confidence FPs, balances across repos, and attributes FN causes', () => {
    const mockReport = {
      runId: 'test-diag',
      armId: 'V4-CRITIC-DAY0',
      armLabel: 'Test',
      split: 'dev',
      createdAt: new Date().toISOString(),
      specVersion: 'spec-test',
      profiles: {
        strict: { precision: 0.4, recall: 0.4, f1: 0.4, f05: 0.4, tp: 2, fp: 3, fn: 3, matchedExcluded: 0 },
        core: { precision: 0.4, recall: 0.4, f1: 0.4, f05: 0.4, tp: 2, fp: 3, fn: 3, matchedExcluded: 0 },
        all: { precision: 0.4, recall: 0.4, f1: 0.4, f05: 0.4, tp: 2, fp: 3, fn: 3, matchedExcluded: 0 },
      },
      cleanMetrics: { totalCleanPrs: 1, zeroFpCleanPrs: 1, specificity: 1, totalCleanFp: 0 },
      calibration: { count: 0, ece: 0, brier: 0, auroc: null },
      efficiency: {
        totalBrainTokens: 0, avgBrainTokensPerPr: 0, avgBrainCallsPerPr: 0,
        avgLocalComputeMsPerPr: 0, totalJudgeTokens: 0, avgNetDurationMsPerPr: 0,
        medianNetDurationMsPerPr: 0, avgDurationMsPerPr: 0, avgExternalWaitMsPerPr: 0,
        totalFiles: 4, triageSkippedFiles: 1, triageSkipRate: 0.25,
        tttRunCount: 0, tttFallbackCount: 0, avgTttDurationMs: 0,
      },
      prResults: [
        {
          prId: 'pr-alpha-1',
          repo: 'alpha',
          language: 'typescript',
          split: 'dev',
          isClean: false,
          generatedCount: 2,
          dedupGroupCount: 2,
          goldenCount: 1,
          dedupGroups: [[0], [1]],
          candidates: [
            {
              candidateIndex: 0,
              finding: { id: 'f1', agentId: 'a', createdAt: '', file: 'a.ts', severity: 'warning', message: 'Low conf FP', description: '' },
              dedupGroupId: 0, isGroupRepresentative: true, matchedGoldenIds: [], isTruePositive: false, isMatchedExcluded: false, sys1Probability: 0.4,
            },
            {
              candidateIndex: 1,
              finding: { id: 'f2', agentId: 'a', createdAt: '', file: 'b.ts', severity: 'error', message: 'High conf FP', description: '' },
              dedupGroupId: 1, isGroupRepresentative: true, matchedGoldenIds: [], isTruePositive: false, isMatchedExcluded: false, sys1Probability: 0.95,
            },
          ],
          calibrationSamples: [],
          matchedGoldenIds: [],
          missedGoldenComments: [
            { id: 'g1', severity: 'high', category: 'bug', comment: 'Missed bug in skipped_helper.ts' },
          ],
          triageDecisions: [
            { filePath: 'src/skipped_helper.ts', riskTier: 'skip', highRiskProbability: 0.05, lowRiskProbability: 0.1, skipProbability: 0.85, calibrated: true },
          ],
          profileScores: {
            strict: { tp: 0, fp: 2, fn: 1, matchedExcluded: 0 },
            core: { tp: 0, fp: 2, fn: 1, matchedExcluded: 0 },
            all: { tp: 0, fp: 2, fn: 1, matchedExcluded: 0 },
          },
          cleanPassed: false,
          brainTokens: 0,
          brainCalls: 0,
          triageSkippedFiles: 1,
          totalFiles: 2,
          durationMs: 10,
        },
        {
          prId: 'pr-zeta-1',
          repo: 'zeta',
          language: 'python',
          split: 'dev',
          isClean: false,
          generatedCount: 1,
          dedupGroupCount: 1,
          goldenCount: 1,
          dedupGroups: [[0]],
          candidates: [
            {
              candidateIndex: 0,
              finding: { id: 'f3', agentId: 'a', createdAt: '', file: 'z.py', severity: 'error', message: 'Zeta FP', description: '' },
              dedupGroupId: 0, isGroupRepresentative: true, matchedGoldenIds: [], isTruePositive: false, isMatchedExcluded: false, sys1Probability: 0.88,
            },
          ],
          calibrationSamples: [],
          matchedGoldenIds: [],
          missedGoldenComments: [
            { id: 'g2', severity: 'high', category: 'bug', comment: 'Brain missed null check in auth.py' },
          ],
          triageDecisions: [
            { filePath: 'src/auth.py', riskTier: 'high', highRiskProbability: 0.9, lowRiskProbability: 0.08, skipProbability: 0.02, calibrated: true },
          ],
          profileScores: {
            strict: { tp: 0, fp: 1, fn: 1, matchedExcluded: 0 },
            core: { tp: 0, fp: 1, fn: 1, matchedExcluded: 0 },
            all: { tp: 0, fp: 1, fn: 1, matchedExcluded: 0 },
          },
          cleanPassed: false,
          brainTokens: 0,
          brainCalls: 0,
          triageSkippedFiles: 0,
          totalFiles: 1,
          durationMs: 10,
        },
      ],
    } as unknown as Parameters<typeof diagnoseDevReport>[0];

    const diag = diagnoseDevReport(mockReport);
    expect(diag.totalFalsePositives).toBe(3);
    expect(diag.totalMissedGoldens).toBe(2);
    expect(diag.fpByRepo).toEqual({ alpha: 2, zeta: 1 });
    expect(diag.missedAttribution).toEqual({ triageSkipped: 1, brainMissed: 1, unknown: 0 });
    // First round-robin pick from alpha is the 0.95 high-conf FP, second is from zeta
    expect(diag.topFalsePositives[0].message).toBe('High conf FP');
    expect(diag.topFalsePositives[1].repo).toBe('zeta');
    expect(diag.topMissedGoldens.find((g) => g.prId === 'pr-alpha-1')?.cause).toBe('triage_skipped');
    expect(diag.topMissedGoldens.find((g) => g.prId === 'pr-zeta-1')?.cause).toBe('brain_missed');
  });

  it('chunks mega-PR Critic candidates into batches of maxCandidatesPerBatch to prevent CoT timeouts', async () => {
    const diff = parseUnifiedDiff(
      `diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,2 @@\n+const a = 1;\n`,
      'pr-mega-critic',
    );
    const batchSizes: number[] = [];
    class MockBatchCriticLLM extends Service {
      config = { model: 'bcilab-flash' };
      experimentSettings = { maxTokens: 65536 };
      constructor(ctx: Context) {
        super(ctx, 'llm', true);
      }
      async askDetailed(prompt: string): Promise<LLMResponse> {
        const m = prompt.match(/Total L1 Candidates to Critique: (\d+)/);
        const count = Number(m?.[1] ?? 0);
        batchSizes.push(count);
        return {
          model: 'bcilab-flash',
          content: JSON.stringify({
            decisions: Array.from({ length: count }, (_, idx) => ({
              index: idx,
              verdict: idx === 0 ? 'confirm' : 'reject',
              confidence: idx === 0 ? 0.9 : 0.2,
              reason: 'batch check',
              triggerPath: idx === 0 ? 'concrete path' : '',
              mergedIntoIndex: null,
            })),
          }),
          usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
        };
      }
    }

    const ctx = new Context();
    ctx.plugin(MockBatchCriticLLM);
    ctx.plugin(ReviewCriticService);
    await ctx.start();

    const candidates = Array.from({ length: 12 }, (_, idx) => ({
      id: `cand-${idx}`,
      agentId: 'reviewBrainAgent',
      createdAt: new Date().toISOString(),
      file: 'src/app.ts',
      line: 1,
      severity: 'error' as const,
      category: 'Code Defect',
      message: `Issue ${idx}`,
      description: `Description ${idx}`,
      metadata: { confidence: 0.7 },
    }));

    const out = await ctx.reviewCritic!.critiquePrCandidates({
      prTitle: 'Mega PR',
      diff,
      candidates,
      confirmThreshold: 0.76,
      warningThreshold: 0.75,
      maxCandidatesPerBatch: 10,
    });

    expect(batchSizes).toEqual([10, 2]);
    expect(out.criticCalls).toBe(2);
    expect(out.criticTokens).toBe(240);
    expect(out.inlineFindings.map((f) => f.id)).toEqual(['cand-0', 'cand-10']);
    expect(out.rejectedFindings.length).toBe(10);
    expect(out.decisions.length).toBe(12);
    await ctx.stop();
  });

  it('formats Stage-1 CodeReviewer aligned language and header-stripped hunk accurately', () => {
    const rawDiff = [
      'diff --git a/services/auth/handler.go b/services/auth/handler.go',
      'index 1111111..2222222 100644',
      '--- a/services/auth/handler.go',
      '+++ b/services/auth/handler.go',
      '@@ -10,4 +10,5 @@ func Login() {',
      '   user := loadUser()',
      '+  if user.Token == "" { return nil }',
      ' }',
    ].join('\n');
    expect(inferStage1Lang('services/auth/handler.go', rawDiff)).toBe('go');
    expect(inferStage1Lang('app/models/topic.rb', '')).toBe('rb');
    const stripped = stripGitDiffHeader(rawDiff, 1200);
    expect(stripped.startsWith('@@ -10,4 +10,5 @@')).toBe(true);
    expect(stripped).not.toContain('diff --git');
    expect(stripped).toContain('+  if user.Token == "" { return nil }');
  });
});
