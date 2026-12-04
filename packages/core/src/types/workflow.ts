import type { ReviewFinding } from './index.js';

export type VerificationStage = 'structure' | 'evidence' | 'scope';
export type RejectionReason =
  | 'invalid-message' | 'invalid-severity' | 'invalid-category'
  | 'invalid-line' | 'invalid-range' | 'invalid-confidence'
  | 'file-mismatch' | 'line-outside-context' | 'evidence-not-found'
  | 'line-not-changed';

export type VerificationResult =
  | { status: 'verified'; checks: VerificationStage[] }
  | { status: 'rejected'; stage: VerificationStage; reason: RejectionReason; checks: VerificationStage[] };

export type FindingDecision = {
  candidateIndex: number;
  finding: ReviewFinding;
  checks: VerificationStage[];
} & (
  | { status: 'rejected'; stage: VerificationStage; reason: RejectionReason }
  | { status: 'filtered'; reason: 'low-confidence' }
  | { status: 'merged'; mergedInto: string }
  | { status: 'finalized'; findingId: string }
);

/** Per-call data only: no review state is stored on a shared service. */
export interface WorkflowResult {
  version: string;
  semanticVerification: 'not-run';
  findings: ReviewFinding[];
  decisions: FindingDecision[];
  rejected: Extract<FindingDecision, { status: 'rejected' }>[];
}
