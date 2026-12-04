import type { EpisodeFeedback, LabeledFeedback, LegacyEpisodeFeedback } from './types.js';
import { ensure, isRecord } from './validation.js';

function isLabel(value: unknown): value is LabeledFeedback['label'] {
  return value === 'correct' || value === 'incorrect';
}
function validateLabelAnswers(value: Record<string, unknown>): void {
  ensure(typeof value.prediction === 'string', 'Labeled feedback requires a model prediction');
  ensure(typeof value.reference === 'string', 'Labeled feedback requires a ground-truth reference');
  ensure(
    value.comparison === 'exact_match' || value.comparison === 'dataset_label',
    'Labeled feedback requires an exact_match or dataset_label comparison'
  );
  ensure(value.entryId === undefined, 'Answer correctness does not establish method helpfulness');
}
function validateIdentity(value: Record<string, unknown>): void {
  ensure(typeof value.id === 'string' && value.id.trim().length > 0, 'Feedback requires an ID');
  ensure(value.findingId === undefined || typeof value.findingId === 'string', 'Invalid finding ID');
  ensure(value.evidence === undefined || typeof value.evidence === 'string', 'Invalid feedback evidence');
}
export function parseLabeledFeedback(value: unknown): LabeledFeedback {
  ensure(isRecord(value), 'Invalid labeled feedback');
  validateIdentity(value);
  validateLabelAnswers(value);
  ensure(value.source === undefined || value.source === 'label', 'Invalid labeled feedback source');
  const label = comparisonLabel(value);
  return {
    id: String(value.id), source: 'label', label,
    ...(typeof value.findingId === 'string' ? { findingId: value.findingId } : {}),
    prediction: String(value.prediction), reference: String(value.reference),
    comparison: value.comparison as LabeledFeedback['comparison'],
    evidence: typeof value.evidence === 'string' && value.evidence.trim()
      ? value.evidence : `Ground-truth ${String(value.comparison)} comparison: ${label}`,
  };
}
function comparisonLabel(value: Record<string, unknown>): LabeledFeedback['label'] {
  if (value.comparison === 'dataset_label') {
    ensure(isLabel(value.label), 'Dataset feedback requires an explicit correct/incorrect label');
    return value.label;
  }
  const label = value.prediction === value.reference ? 'correct' : 'incorrect';
  ensure(value.label === undefined || value.label === label, 'Label conflicts with exact answer comparison');
  return label;
}
export function parseEpisodeFeedback(value: unknown): EpisodeFeedback {
  ensure(isRecord(value), 'Invalid episode feedback');
  if (value.source === 'label') return parseLabeledFeedback(value);
  validateIdentity(value);
  ensure(value.source === 'human' || value.source === 'evidence', 'Unknown feedback source');
  ensure(['helpful', 'harmful', 'observed'].includes(String(value.verdict)), 'Invalid legacy feedback verdict');
  ensure(typeof value.evidence === 'string', 'Legacy feedback requires evidence');
  return value as unknown as LegacyEpisodeFeedback;
}
export function isLabeledFeedback(feedback: EpisodeFeedback): feedback is LabeledFeedback {
  return feedback.source === 'label';
}
