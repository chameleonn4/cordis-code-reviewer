export * from './types/index.js';
export * from './types/agent.js';
export * from './types/harness.js';
export * from './types/workflow.js';
export * from './types/dual-system.js';
export { EvidenceVerifierService, verifyFinding } from './plugins/services/evidence-verifier.js';
export { ReviewWorkflowService, REVIEW_WORKFLOW_VERSION } from './plugins/services/review-workflow.js';

// Cordis plugins: model providers and dual-system runtime services.
export { LLMService, type LLMConfig, type LLMProvider } from './plugins/services/llm.js';
export { JudgeLLMService } from './plugins/services/judge-llm.js';
export { Sys1DecisionService, type Sys1DecisionConfig, type Sys1HealthStatus } from './plugins/services/sys1-decision.js';
export {
  DualSystemOrchestratorService,
  parseUnifiedDiff,
  mergeWaitIntervalsDuration,
  type DualSystemReviewOptions,
  type DualSystemReviewOutput,
} from './plugins/services/dual-system-orchestrator.js';
export {
  MartianEvaluationService,
  MARTIAN_PROFILE_CATEGORIES,
  parseDedupGroups,
  parseJudgeMatch,
  computeFBeta,
  computeCalibrationMetrics,
} from './plugins/services/martian-evaluation.js';
export {
  RsiEvolverService,
  DEFAULT_DUAL_SYSTEM_SPEC,
  diagnoseDevReport,
  shouldPromoteCandidate,
} from './plugins/services/rsi-evolver.js';
export { buildPrTTTAuxTasks, buildPrSys1Prefix } from './context/ttt-task-builder.js';

export { DatabaseService, type DatabaseConfig } from './plugins/services/database.js';
export { GitService, type GitFileChange, type GitDiffInfo } from './plugins/services/git.js';
export { AgentRegistry } from './plugins/services/agent-registry.js';
export { AgentManager } from './plugins/services/agent-manager.js';
export { AgentPool } from './plugins/services/agent-pool.js';
export { ContextProvider } from './plugins/services/context-provider.js';
export { HarnessRegistryService } from './plugins/harness/harness-registry.js';
export { HarnessLifecycleService } from './plugins/harness/harness-lifecycle.js';
export { HarnessRuntimeService, type HarnessRuntimeConfig } from './plugins/harness/harness-runtime.js';
export * from './types/context.js';
export { DiffOnlyPolicy, FilePolicy, RelatedFilePolicy, EvidenceFirstPolicy } from './context/policies.js';
export { renderContext, traceContext, createSourceDocument } from './context/document.js';
export {
  ReviewAggregator,
  normalizeFindingCategory,
  type ReviewAggregatorConfig,
} from './plugins/services/review-aggregator.js';
export {
  MethodMemoryService,
  type MethodMemoryConfig,
  type MethodSearchResult,
} from './plugins/services/method-memory.js';
export {
  METHOD_CATALOG_VERSION,
  REVIEW_METHODS,
  type ReviewMethod,
} from './method-memory/catalog.v1.js';
export { MemoryLearningService, type MemoryLearningConfig, type LearningMode } from './plugins/services/memory-learning.js';
export type { MemoryEntry, Playbook, MemoryDelta, MemoryOperation, ReviewEpisode, EpisodeFeedback, LabeledFeedback, MemoryProposal } from './memory/types.js';
export {
  ReviewBaselineService,
  type BaselineRunResult,
  type ReviewBaselineVariant,
} from './plugins/services/review-baseline.js';
export {
  ExperimentDashboardService,
  type ExperimentDashboardConfig,
} from './plugins/dashboard/experiment-dashboard.js';

// Cordis Agent plugins (System 2 Brain).
export { BaseAgent } from './plugins/agents/base-agent.js';
export { ReviewBrainAgent, DEFAULT_BRAIN_SYSTEM_PROMPT } from './plugins/agents/review-brain-agent.js';
