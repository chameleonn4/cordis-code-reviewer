import { FindingCategory } from '../types/index.js';
import type { MemoryDelta, MemoryEntry, MemoryState, Playbook } from './types.js';

export function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('Invalid memory data: ' + message);
}
export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
export function validateEntry(value: unknown): asserts value is MemoryEntry {
  ensure(isRecord(value), 'entry must be an object');
  const entry = value as unknown as MemoryEntry;
  validateEntryIdentity(entry);
  validateEntryCollections(entry);
  validateEntryProvenance(entry);
  validateEntryFeedback(entry);
}
function validateEntryIdentity(entry: MemoryEntry): void {
  ensure(typeof entry.id === 'string' && entry.id.length > 0, 'entry id is required');
  ensure(
    Object.values(FindingCategory).includes(entry.category),
    'unknown category on ' + entry.id
  );
  ensure(
    ['strategy', 'failure_mode', 'evidence_rule'].includes(entry.kind),
    'unknown kind on ' + entry.id
  );
  ensure(['pending', 'active', 'inactive'].includes(entry.status), 'unknown status on ' + entry.id);
  ensure(Number.isInteger(entry.revision) && entry.revision > 0, 'invalid revision on ' + entry.id);
}
function validateEntryCollections(entry: MemoryEntry): void {
  const arrays = [
    'steps',
    'requiredEvidence',
    'falsePositives',
    'languages',
    'provenance',
    'feedbackIds',
    'relations',
  ];
  ensure(
    arrays.every((key) => Array.isArray((entry as unknown as Record<string, unknown>)[key])),
    'invalid arrays on ' + entry.id
  );
  ensure(
    entry.steps.length > 0 && entry.requiredEvidence.length > 0 && entry.falsePositives.length > 0,
    'incomplete method ' + entry.id
  );
}
function validateEntryProvenance(entry: MemoryEntry): void {
  ensure(
    Boolean(
      entry.source?.title &&
      entry.source?.url &&
      entry.version &&
      entry.createdAt &&
      entry.updatedAt
    ),
    'incomplete provenance on ' + entry.id
  );
}
function validateEntryFeedback(entry: MemoryEntry): void {
  ensure(
    Number.isInteger(entry.helpful) &&
      entry.helpful >= 0 &&
      Number.isInteger(entry.harmful) &&
      entry.harmful >= 0,
    'invalid feedback count on ' + entry.id
  );
}
export function validatePlaybook(value: unknown): asserts value is Playbook {
  ensure(
    isRecord(value) &&
      value.schemaVersion === 1 &&
      typeof value.version === 'string' &&
      Array.isArray(value.entries),
    'invalid playbook'
  );
  const ids = new Set<string>();
  for (const entry of value.entries) {
    validateEntry(entry);
    ensure(!ids.has(entry.id), 'duplicate entry id ' + entry.id);
    ids.add(entry.id);
  }
}
export function validateDelta(value: unknown): asserts value is MemoryDelta {
  ensure(
    isRecord(value) &&
      typeof value.id === 'string' &&
      value.id &&
      typeof value.baseVersion === 'string' &&
      typeof value.reason === 'string' &&
      value.reason &&
      Array.isArray(value.operations),
    'invalid delta'
  );
  ensure(value.operations.length > 0, 'delta must contain operations');
  value.operations.forEach(validateOperation);
}
function validateOperation(value: unknown): void {
  ensure(isRecord(value), 'operation must be an object');
  ensure(
    ['add', 'revise', 'recordFeedback', 'activate', 'deactivate', 'merge'].includes(
      String(value.type)
    ),
    'unknown operation'
  );
  if (value.type === 'add' || value.type === 'revise') validateEntry(value.entry);
  if (value.type !== 'add') validateOperationTarget(value);
}
function validateOperationTarget(operation: Record<string, unknown>): void {
  ensure(
    typeof operation.id === 'string' &&
      Number.isInteger(operation.expectedRevision) &&
      Number(operation.expectedRevision) > 0,
    'invalid operation target'
  );
}
export function validateState(value: unknown): asserts value is MemoryState {
  ensure(
    isRecord(value) &&
      value.schemaVersion === 1 &&
      Array.isArray(value.history) &&
      value.history.length > 0 &&
      Array.isArray(value.episodes) &&
      Array.isArray(value.proposals),
    'invalid memory state'
  );
  for (const journal of value.history) {
    ensure(isRecord(journal), 'invalid journal entry');
    validatePlaybook(journal.snapshot);
  }
}
