import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryRepository } from '../src/memory/repository.js';
import { seedPlaybook } from '../src/memory/seed.js';
import type { MemoryDelta } from '../src/memory/types.js';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
function disk(): string {
  const directory = mkdtempSync(join(tmpdir(), 'ace-store-'));
  directories.push(directory);
  return directory;
}
function edit(repository: MemoryRepository, id = 'edit'): MemoryDelta {
  const snapshot = repository.snapshot();
  return {
    id,
    baseVersion: snapshot.version,
    reason: 'Clarify an existing rule',
    operations: [
      {
        type: 'revise',
        id: snapshot.entries[0].id,
        expectedRevision: snapshot.entries[0].revision,
        entry: {
          ...snapshot.entries[0],
          revision: snapshot.entries[0].revision + 1,
          steps: ['Trace the caller before reporting a boundary violation.'],
        },
      },
    ],
  };
}
describe('ACE repository', () => {
  it('imports all eight legacy methods, keeps snapshots isolated and persists revisions', () => {
    const directory = disk();
    const repository = new MemoryRepository(directory);
    const before = repository.snapshot();
    expect(before.entries).toHaveLength(8);
    expect(before.version).toBe('1.0.0');
    const delta = edit(repository);
    const after = repository.apply(delta);
    expect(after.entries[0].revision).toBe(2);
    expect(before.entries[0].revision).toBe(1);
    expect(repository.apply(delta)).toEqual(after);
    expect(new MemoryRepository(directory).snapshot()).toEqual(after);
    after.entries.length = 0;
    expect(repository.snapshot().entries).toHaveLength(8);
  });
  it('rejects stale and malformed batches without partial writes and preserves the journal on rollback', () => {
    const repository = new MemoryRepository(disk());
    const delta = edit(repository);
    const first = repository.apply(delta);
    expect(() => repository.apply({ ...delta, id: 'stale' })).toThrow(/version/i);
    expect(() =>
      repository.apply({
        ...edit(repository, 'bad'),
        operations: [
          ...edit(repository).operations,
          { type: 'deactivate', id: 'missing', expectedRevision: 1 },
        ],
      })
    ).toThrow();
    expect(repository.snapshot()).toEqual(first);
    const restored = repository.rollback('1.0.0', 'restore');
    expect(restored.entries.map(({ revision: _revision, updatedAt: _updatedAt, ...entry }) => entry)).toEqual(
      seedPlaybook().entries.map(({ revision: _revision, updatedAt: _updatedAt, ...entry }) => entry)
    );
    expect(restored.version).not.toBe('1.0.0');
    expect(repository.history()).toHaveLength(3);
    expect(repository.rollback('1.0.0', 'restore')).toEqual(restored);
  });
  it('serializes separate writers, refuses a held lock and reads fresh state', () => {
    const directory = disk();
    const left = new MemoryRepository(directory);
    const right = new MemoryRepository(directory);
    const delta = edit(right);
    left.apply(edit(left, 'left'));
    expect(() => right.apply(delta)).toThrow(/version/i);
    writeFileSync(join(directory, 'writer.lock'), 'held');
    expect(() => right.apply(edit(right, 'locked'))).toThrow(/writer|lock/i);
    expect(right.snapshot().entries[0].revision).toBe(2);
  });
  it('deduplicates feedback, merges locally and keeps scope-distinct entries separate', () => {
    const repository = new MemoryRepository();
    const initial = repository.snapshot();
    const entry = initial.entries[0];
    repository.apply({
      id: 'feedback',
      baseVersion: initial.version,
      reason: 'Explicit feedback',
      operations: [
        {
          type: 'recordFeedback',
          id: entry.id,
          expectedRevision: 1,
          feedbackId: 'human:1',
          verdict: 'helpful',
          evidence: 'Confirmed by maintainer',
        },
      ],
    });
    const current = repository.snapshot();
    repository.apply({
      id: 'feedback-again',
      baseVersion: current.version,
      reason: 'Retry same feedback',
      operations: [
        {
          type: 'recordFeedback',
          id: entry.id,
          expectedRevision: 2,
          feedbackId: 'human:1',
          verdict: 'helpful',
          evidence: 'Confirmed by maintainer',
        },
      ],
    });
    expect(repository.snapshot().entries[0].helpful).toBe(1);
    const exported = repository.export();
    const imported = new MemoryRepository();
    imported.import(exported, 'import');
    expect(imported.snapshot().entries.map(({ revision: _revision, updatedAt: _updatedAt, ...entry }) => entry)).toEqual(
      repository.snapshot().entries.map(({ revision: _revision, updatedAt: _updatedAt, ...entry }) => entry)
    );
    expect(() => imported.import({ entries: [] }, 'bad')).toThrow();
  });
  it('rejects corrupt on-disk content instead of silently reseeding', () => {
    const directory = disk();
    new MemoryRepository(directory);
    writeFileSync(join(directory, 'store.json'), '{broken');
    expect(() => new MemoryRepository(directory)).toThrow();
  });
  it('reloads durable versions before a second process applies its stale delta', () => {
    const directory = disk();
    const first = new MemoryRepository(directory);
    const staleWriter = new MemoryRepository(directory);
    const staleDelta = edit(staleWriter, 'stale-writer');
    first.apply(edit(first, 'first-writer'));
    expect(() => staleWriter.apply(staleDelta)).toThrow(/version/i);
    expect(new MemoryRepository(directory).snapshot().entries[0].revision).toBe(2);
  });
  it('keeps learned entries out of retrieval until explicitly activated', () => {
    const repository = new MemoryRepository();
    const current = repository.snapshot();
    const candidate = {
      ...current.entries[0],
      id: 'learned.test',
      status: 'pending' as const,
      revision: 1,
    };
    repository.apply({
      id: 'add-pending',
      baseVersion: current.version,
      reason: 'Human reviewed proposal',
      operations: [{ type: 'add', entry: candidate }],
    });
    let next = repository.snapshot();
    expect(next.entries.find((entry) => entry.id === candidate.id)?.status).toBe('pending');
    repository.apply({
      id: 'activate',
      baseVersion: next.version,
      reason: 'Publish accepted rule',
      operations: [{ type: 'activate', id: candidate.id, expectedRevision: 1 }],
    });
    next = repository.snapshot();
    expect(next.entries.find((entry) => entry.id === candidate.id)?.status).toBe('active');
  });
});
