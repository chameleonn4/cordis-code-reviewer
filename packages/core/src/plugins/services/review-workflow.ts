import { Context, Service } from 'cordis';
import type { AgentContext } from '../../types/agent.js';
import type { ReviewFinding } from '../../types/index.js';
import type { FindingDecision, WorkflowResult } from '../../types/workflow.js';
import type {} from './evidence-verifier.js';
import type {} from './review-aggregator.js';

export { EvidenceVerifierService } from './evidence-verifier.js';
export const REVIEW_WORKFLOW_VERSION = 'deterministic-review.v1';

declare module 'cordis' {
  interface Context { reviewWorkflow: ReviewWorkflowService; }
}

/** Fixed gates; the Cordis service can be replaced without changing Agents. */
export class ReviewWorkflowService extends Service {
  static [Service.provide] = 'reviewWorkflow';
  static inject = ['evidenceVerifier', 'reviewAggregator'];
  constructor(ctx: Context) { super(ctx, {}); }

  run(context: AgentContext, candidates: ReviewFinding[]): WorkflowResult {
    const decisions: FindingDecision[] = [];
    const accepted: Array<{ finding: ReviewFinding; candidateIndex: number; checks: FindingDecision['checks'] }> = [];
    candidates.forEach((candidate, candidateIndex) => {
      const finding = structuredClone(candidate);
      const verification = this.ctx.evidenceVerifier.verify(context, finding);
      if (verification.status === 'rejected') {
        decisions.push({ ...verification, candidateIndex, finding });
      } else {
        accepted.push({ finding, candidateIndex, checks: verification.checks });
      }
    });
    const aggregated = this.ctx.reviewAggregator.aggregateDetailed(accepted.map((item) => item.finding));
    for (const decision of aggregated.decisions) {
      const source = accepted[decision.inputIndex];
      decisions.push({ ...source, ...decision });
    }
    decisions.sort((left, right) => left.candidateIndex - right.candidateIndex);
    return {
      version: REVIEW_WORKFLOW_VERSION,
      semanticVerification: 'not-run',
      findings: aggregated.findings,
      decisions,
      rejected: decisions.filter((item): item is Extract<FindingDecision, { status: 'rejected' }> => item.status === 'rejected'),
    };
  }
}

export default ReviewWorkflowService;
