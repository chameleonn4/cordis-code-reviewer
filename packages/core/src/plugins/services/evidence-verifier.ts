import { Context, Service } from 'cordis';
import { hasTargetEvidence, targetSnippets } from '../../context/document.js';
import type { AgentContext } from '../../types/agent.js';
import { FindingCategory, type ReviewFinding } from '../../types/index.js';
import type { RejectionReason, VerificationResult, VerificationStage } from '../../types/workflow.js';

export interface VerifyFindingOptions {
  /** Max line distance between finding range [start, end] and nearest changed/deleted line (0 = strict start-line match). */
  scopeLineTolerance?: number;
  /** Max line distance around [start, end] when matching verbatim code evidence inside the target snippet (0 = exact range). */
  evidenceLineTolerance?: number;
}

/**
 * Dual-System V3 moderate verification options:
 * Preserves strict anti-hallucination (verbatim code in target file required),
 * while allowing ±3 line tolerance for cross-line defects & deleted-guard anchors.
 */
export const RELAXED_VERIFY_OPTIONS: VerifyFindingOptions = {
  scopeLineTolerance: 3,
  evidenceLineTolerance: 3,
};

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

function evidence(
  context: AgentContext,
  finding: ReviewFinding,
  options?: VerifyFindingOptions,
): RejectionReason | undefined {
  if (finding.file !== context.filePath && finding.file !== context.relativePath) return 'file-mismatch';
  const [start, end] = lineRange(finding);
  const containsRange = targetSnippets(context).some((item) =>
    item.source.startLine <= start && end <= item.source.endLine);
  if (!containsRange) return 'line-outside-context';
  if (typeof finding.code !== 'string') return 'evidence-not-found';
  return hasTargetEvidence(context, finding.code, start, end, options?.evidenceLineTolerance ?? 0)
    ? undefined
    : 'evidence-not-found';
}

function scope(
  context: AgentContext,
  finding: ReviewFinding,
  options?: VerifyFindingOptions,
): RejectionReason | undefined {
  const changed = context.changedLines ?? [];
  const deletionAnchors = context.deletionAnchorLines ?? [];
  if (changed.length === 0 && deletionAnchors.length === 0) return undefined;

  const [start, end] = lineRange(finding);
  const tol = Math.max(0, Math.floor(options?.scopeLineTolerance ?? 0));
  if (tol === 0) {
    return changed.includes(start) || deletionAnchors.includes(start)
      ? undefined
      : 'line-not-changed';
  }
  const inWindow = (anchor: number) => anchor >= start - tol && anchor <= end + tol;
  return changed.some(inWindow) || deletionAnchors.some(inWindow)
    ? undefined
    : 'line-not-changed';
}

/** Deterministic gates shared by direct Agent calls, workflow and baselines. */
export function verifyFinding(
  context: AgentContext,
  finding: ReviewFinding,
  options?: VerifyFindingOptions,
): VerificationResult {
  const checks: VerificationStage[] = [];
  const gates: Array<[VerificationStage, () => RejectionReason | undefined]> = [
    ['structure', () => structure(finding)],
    ['evidence', () => evidence(context, finding, options)],
    ['scope', () => scope(context, finding, options)],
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
  verify(context: AgentContext, finding: ReviewFinding, options?: VerifyFindingOptions): VerificationResult {
    return verifyFinding(context, finding, options);
  }
}

export default EvidenceVerifierService;
