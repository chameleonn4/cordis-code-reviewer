import { Context } from 'cordis';
import { EvidenceVerifierService } from '../../src/plugins/services/evidence-verifier.js';
import { ReviewWorkflowService } from '../../src/plugins/services/review-workflow.js';

/** Keep aggregator registration explicit for configurable thresholds. */
export function installWorkflow(ctx: Context): void {
  ctx.plugin(EvidenceVerifierService);
  ctx.plugin(ReviewWorkflowService);
}
