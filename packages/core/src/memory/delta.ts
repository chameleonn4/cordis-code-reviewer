import type { MemoryEntry } from './types.js';

function normalized(entry: MemoryEntry): string {
  return [
    entry.category,
    ...entry.languages,
    ...entry.steps,
    ...entry.requiredEvidence,
    ...entry.falsePositives,
  ]
    .join(' ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
export function findDuplicate(
  candidate: MemoryEntry,
  entries: readonly MemoryEntry[]
): MemoryEntry | undefined {
  const text = normalized(candidate);
  return entries.find(
    (entry) =>
      entry.category === candidate.category &&
      entry.repository === candidate.repository &&
      normalized(entry) === text
  );
}
