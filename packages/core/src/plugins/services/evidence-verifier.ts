import { Context, Service } from 'cordis';
import { hasTargetEvidence, targetSnippets } from '../../context/document.js';
import type { AgentContext } from '../../types/agent.js';
import { FindingCategory, type ReviewFinding } from '../../types/index.js';
import type { RejectionReason, VerificationResult, VerificationStage } from '../../types/workflow.js';

function lineRange(finding: ReviewFinding): [number, number] {
  const start = finding.startLine ?? finding.line ?? 0;
  return [start, finding.endLine ?? finding.line ?? start];
}

function invalidRange(finding: ReviewFinding): RejectionReason | undefined {
  const [start, end] = lineRange(finding);
  if (!Number.isInteger(start) || start < 1) return 'invalid-line';
  if (!Number.isInteger(end) || end < start) return 'invalid-range';
  if (finding.line !== undefined && finding.line !== start) return 'invalid-line';
  return undefined;
}

function invalidConfidence(finding: ReviewFinding): RejectionReason | undefined {
  const confidence = finding.metadata?.confidence;
  if (confidence === undefined) return undefined;
  return typeof confidence === 'number' && Number.isFinite(confidence) && confidence >= 0 && confidence <= 1
    ? undefined : 'invalid-confidence';
}

function structure(finding: ReviewFinding): RejectionReason | undefined {
  if (typeof finding.message !== 'string' || !finding.message.trim()) return 'invalid-message';
  if (!['critical', 'error', 'warning', 'info'].includes(finding.severity)) return 'invalid-severity';
  if (finding.category !== undefined && !Object.values(FindingCategory).includes(finding.category)) return 'invalid-category';
  const invalid = invalidRange(finding);
  if (invalid) return invalid;
  return invalidConfidence(finding);
}

function evidence(context: AgentContext, finding: ReviewFinding): RejectionReason | undefined {
  if (finding.file !== context.filePath && finding.file !== context.relativePath) return 'file-mismatch';
  const [start, end] = lineRange(finding);
  const containsRange = targetSnippets(context).some((item) =>
    item.source.startLine <= start && end <= item.source.endLine);
  if (!containsRange) return 'line-outside-context';
  if (typeof finding.code !== 'string') return 'evidence-not-found';
  return hasTargetEvidence(context, finding.code, start, end) ? undefined : 'evidence-not-found';
}

function scope(context: AgentContext, finding: ReviewFinding): RejectionReason | undefined {
  if (!context.changedLines?.length) return undefined;
  return context.changedLines.includes(lineRange(finding)[0]) ? undefined : 'line-not-changed';
}

/** Deterministic gates shared by direct Agent calls, workflow and baselines. */
export function verifyFinding(context: AgentContext, finding: ReviewFinding): VerificationResult {
  const checks: VerificationStage[] = [];
  const gates: Array<[VerificationStage, () => RejectionReason | undefined]> = [
    ['structure', () => structure(finding)],
    ['evidence', () => evidence(context, finding)],
    ['scope', () => scope(context, finding)],
  ];
  for (const [stage, gate] of gates) {
    const reason = gate();
    if (reason) return { status: 'rejected', stage, reason, checks };
    checks.push(stage);
  }
  return { status: 'verified', checks };
}

declare module 'cordis' {
  interface Context { evidenceVerifier: EvidenceVerifierService; }
}

export class EvidenceVerifierService extends Service {
  static [Service.provide] = 'evidenceVerifier';
  constructor(ctx: Context) { super(ctx, {}); }
  verify(context: AgentContext, finding: ReviewFinding): VerificationResult {
    return verifyFinding(context, finding);
  }
}

export default EvidenceVerifierService;
