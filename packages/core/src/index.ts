export * from './types/index.js';
export * from './types/agent.js';
export * from './types/context.js';
export * from './types/workflow.js';
export * from './types/dual-system.js';
export {
  ANTI_HALLUCINATION_ONLY_OPTIONS,
  EvidenceVerifierService,
  RELAXED_VERIFY_OPTIONS,
  verifyFinding,
  type VerifyFindingOptions,
} from './plugins/services/evidence-verifier.js';

// Cordis plugins: model providers and dual-system runtime services.
export { LLMService, type LLMConfig, type LLMProvider, type LLMReasoningEffort } from './plugins/services/llm.js';
export { JudgeLLMService } from './plugins/services/judge-llm.js';
export { CriticLLMService } from './plugins/services/critic-llm.js';
export {
  Sys1DecisionService,
  inferStage1Lang,
  stripGitDiffHeader,
  type Sys1DecisionConfig,
  type Sys1HealthStatus,
} from './plugins/services/sys1-decision.js';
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
  findingFingerprint,
  parseDedupGroups,
  parseJudgeMatch,
  computeFBeta,
  computeCalibrationMetrics,
} from './plugins/services/martian-evaluation.js';
export {
  RsiEvolverService,
  DEFAULT_DUAL_SYSTEM_SPEC,
  DEFAULT_V3_HIGH_RECALL_SPEC,
  DEFAULT_V4_HIGH_RECALL_SPEC,
  diagnoseDevReport,
  shouldPromoteCandidate,
} from './plugins/services/rsi-evolver.js';
export {
  ReviewCriticService,
  SKEPTICAL_CRITIC_SYSTEM_PROMPT,
  type ReviewCriticOptions,
  type ReviewCriticOutput,
} from './plugins/services/review-critic.js';
export {
  RepoContextRetrieverService,
  extractDiffSymbols,
  extractImportSpecifiers,
  extractBaseTypeSpecifiers,
  resolveImportedFiles,
  splitCodeIdentifiers,
  rankCandidatesBM25,
  buildPrChangeMap,
  buildHolisticPrSiblingContext,
  buildFileOutlineSnippet,
  extractFindingSymbols,
} from './plugins/services/repo-context-retriever.js';
export {
  buildPrTTTAuxTasks,
  buildPrSys1Prefix,
  buildPrSys1GatePrefix,
  extractLocalDiffHunk,
} from './context/ttt-task-builder.js';
export { renderContext, traceContext, createSourceDocument } from './context/document.js';

export { GitService, type GitFileChange, type GitDiffInfo } from './plugins/services/git.js';
export { AgentRegistry } from './plugins/services/agent-registry.js';
export {
  ReviewAggregator,
  normalizeFindingCategory,
  type ReviewAggregatorConfig,
} from './plugins/services/review-aggregator.js';

// Cordis Agent plugins (System 2 Brain).
export { BaseAgent } from './plugins/agents/base-agent.js';
export {
  ReviewBrainAgent,
  DEFAULT_BRAIN_SYSTEM_PROMPT,
  HIGH_RECALL_BRAIN_SYSTEM_PROMPT,
} from './plugins/agents/review-brain-agent.js';
