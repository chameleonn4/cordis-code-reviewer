import { describe, expect, it } from 'vitest';
import { Context, Service } from 'cordis';
import {
  parseUnifiedDiff,
  mergeWaitIntervalsDuration,
  DualSystemOrchestratorService,
} from '../src/plugins/services/dual-system-orchestrator.js';
import { buildPrTTTAuxTasks } from '../src/context/ttt-task-builder.js';
import {
  computeCalibrationMetrics,
  computeFBeta,
  parseDedupGroups,
  parseJudgeMatch,
} from '../src/plugins/services/martian-evaluation.js';
import {
  DEFAULT_DUAL_SYSTEM_SPEC,
  shouldPromoteCandidate,
} from '../src/plugins/services/rsi-evolver.js';
import { AgentRegistry } from '../src/plugins/services/agent-registry.js';
import { EvidenceVerifierService } from '../src/plugins/services/evidence-verifier.js';
import { ReviewAggregator } from '../src/plugins/services/review-aggregator.js';
import { ReviewBrainAgent } from '../src/plugins/agents/review-brain-agent.js';
import { Sys1DecisionService } from '../src/plugins/services/sys1-decision.js';
import {
  extractDiffSymbols,
  extractImportSpecifiers,
  resolveImportedFiles,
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
});
