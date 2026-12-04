import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { seedPlaybook } from './seed.js';
import { parseEpisodeFeedback } from './feedback.js';
import { ensure, validateDelta, validatePlaybook, validateState } from './validation.js';
import type {
  MemoryDelta,
  MemoryJournal,
  MemoryOperation,
  MemoryState,
  Playbook,
} from './types.js';

const STORE = 'store.json';
const LOCK = 'writer.lock';
function clone<T>(value: T): T {
  return structuredClone(value);
}
function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function nextVersion(previous: string): string {
  const parts = previous.split('.');
  return (
    String(Number(parts[0] ?? 1)) +
    '.' +
    String(Number(parts[1] ?? 0)) +
    '.' +
    String(Number(parts[2] ?? 0) + 1)
  );
}
export class MemoryRepository {
  private readonly directory?: string;
  private state: MemoryState;
  constructor(directory?: string) {
    this.directory = directory;
    if (!directory) {
      const snapshot = seedPlaybook();
      this.state = {
        schemaVersion: 1,
        history: [{ id: 'seed', fingerprint: fingerprint(snapshot), reason: 'seed', snapshot }],
        episodes: [],
        proposals: [],
      };
      return;
    }
    mkdirSync(directory, { recursive: true });
    const path = join(directory, STORE);
    if (!existsSync(path)) {
      const snapshot = seedPlaybook();
      this.state = {
        schemaVersion: 1,
        history: [{ id: 'seed', fingerprint: fingerprint(snapshot), reason: 'seed', snapshot }],
        episodes: [],
        proposals: [],
      };
      this.persist();
    } else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(path, 'utf8'));
      } catch (error) {
        throw new Error('Cannot read memory store: ' + String(error));
      }
      validateState(parsed);
      this.state = parsed;
    }
  }
  snapshot(): Playbook {
    this.refresh();
    return clone(this.current().snapshot);
  }
  history(): MemoryJournal[] {
    return this.readCollection('history');
  }
  episodes(): MemoryState['episodes'] {
    return this.readCollection('episodes');
  }
  proposals(): MemoryState['proposals'] {
    return this.readCollection('proposals');
  }
  recordEpisode(episode: MemoryState['episodes'][number]): void {
    this.withLock(() => {
      this.reload();
      if (!this.state.episodes.some((item) => item.id === episode.id)) {
        this.state.episodes.push(clone(episode));
        this.persist();
      }
    });
  }
  recordFeedback(
    episodeId: string,
    feedback: MemoryState['episodes'][number]['feedback'][number]
  ): void {
    this.withLock(() => {
      this.reload();
      const episode = this.state.episodes.find((item) => item.id === episodeId);
      ensure(episode, 'unknown episode ' + episodeId);
      if (episode.feedback.some((item) => item.id === feedback.id)) return;
      episode.feedback.push(clone(parseEpisodeFeedback(feedback)));
      this.persist();
    });
  }
  replaceEpisode(episode: MemoryState['episodes'][number]): void {
    this.withLock(() => {
      this.reload();
      const index = this.state.episodes.findIndex((item) => item.id === episode.id);
      ensure(index >= 0, 'unknown episode ' + episode.id);
      this.state.episodes[index] = clone(episode);
      this.persist();
    });
  }
  recordProposal(proposal: MemoryState['proposals'][number]): void {
    this.withLock(() => {
      this.reload();
      const existing = this.state.proposals.find((item) => item.id === proposal.id);
      if (!existing) {
        this.state.proposals.push(clone(proposal));
        this.persist();
      }
    });
  }
  updateProposal(id: string, status: 'applied' | 'rejected'): void {
    this.withLock(() => {
      this.reload();
      const proposal = this.state.proposals.find((item) => item.id === id);
      ensure(proposal, 'unknown proposal ' + id);
      proposal.status = status;
      this.persist();
    });
  }
  export(): Playbook {
    return this.snapshot();
  }
  import(playbook: unknown, reason: string): Playbook {
    validatePlaybook(playbook);
    const current = this.snapshot();
    const operations: MemoryOperation[] = playbook.entries.flatMap((entry): MemoryOperation[] => {
      const existing = current.entries.find((item) => item.id === entry.id);
      return existing
        ? [
            {
              type: 'revise' as const,
              id: entry.id,
              expectedRevision: existing.revision,
              entry: { ...entry, revision: existing.revision + 1 },
            },
          ]
        : [{ type: 'add' as const, entry }];
    });
    const delta: MemoryDelta = {
      id: 'import:' + fingerprint(playbook).slice(0, 12),
      baseVersion: current.version,
      reason,
      operations,
    };
    return this.apply(delta);
  }
  apply(deltaInput: unknown): Playbook {
    validateDelta(deltaInput);
    const delta = clone(deltaInput);
    let result: Playbook | undefined;
    this.withLock(() => {
      this.reload();
      const current = this.current().snapshot;
      const same = this.state.history.find((item) => item.id === delta.id);
      if (same) {
        result = clone(same.snapshot);
        return;
      }
      ensure(
        delta.baseVersion === current.version,
        'version conflict: expected ' + delta.baseVersion + ', current ' + current.version
      );
      const byId = new Map(clone(current.entries).map((entry) => [entry.id, entry]));
      const now = new Date().toISOString();
      for (const operation of delta.operations) applyOperation(operation, byId, now);
      const snapshot: Playbook = {
        schemaVersion: 1,
        version: nextVersion(current.version),
        parentVersion: current.version,
        createdAt: now,
        entries: [...byId.values()],
      };
      validatePlaybook(snapshot);
      this.state.history.push({
        id: delta.id,
        fingerprint: fingerprint(snapshot),
        reason: delta.reason,
        snapshot: clone(snapshot),
        delta,
      });
      this.persist();
      result = snapshot;
    });
    return clone(result!);
  }
  rollback(version: string, reason: string): Playbook {
    const target = this.state.history.find((item) => item.snapshot.version === version);
    ensure(target, 'unknown rollback version ' + version);
    const current = this.snapshot();
    const operations: MemoryOperation[] = target.snapshot.entries.flatMap(
      (entry): MemoryOperation[] => {
        const existing = current.entries.find((item) => item.id === entry.id);
        if (!existing)
          return [
            {
              type: 'add' as const,
              entry: {
                ...entry,
                revision: entry.revision + 1,
                updatedAt: new Date().toISOString(),
              },
            },
          ];
        return [
          {
            type: 'revise' as const,
            id: entry.id,
            expectedRevision: existing.revision,
            entry: {
              ...entry,
              revision: existing.revision + 1,
              updatedAt: new Date().toISOString(),
            },
          },
        ];
      }
    );
    operations.push(
      ...current.entries
        .filter((entry) => !target.snapshot.entries.some((item) => item.id === entry.id))
        .map((entry) => ({
          type: 'deactivate' as const,
          id: entry.id,
          expectedRevision: entry.revision,
        }))
    );
    return this.apply({
      id: 'rollback:' + version,
      baseVersion: current.version,
      reason,
      operations,
    });
  }
  private current(): MemoryJournal {
    return this.state.history[this.state.history.length - 1];
  }
  private readCollection<K extends 'history' | 'episodes' | 'proposals'>(key: K): MemoryState[K] {
    this.refresh();
    return clone(this.state[key]);
  }
  private reload(): void {
    if (!this.directory) return;
    const parsed: unknown = JSON.parse(readFileSync(join(this.directory, STORE), 'utf8'));
    validateState(parsed);
    this.state = parsed;
  }
  private refresh(): void {
    if (!this.directory) return;
    const path = join(this.directory, STORE);
    if (!existsSync(path)) return;
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    validateState(parsed);
    this.state = parsed;
  }
  private persist(): void {
    if (!this.directory) return;
    const temp = join(this.directory, STORE + '.tmp');
    writeFileSync(temp, JSON.stringify(this.state, null, 2), 'utf8');
    renameSync(temp, join(this.directory, STORE));
  }
  private withLock(action: () => void): void {
    if (!this.directory) {
      action();
      return;
    }
    const path = join(this.directory, LOCK);
    if (existsSync(path)) throw new Error('Memory writer lock is held');
    writeFileSync(path, String(process.pid), { flag: 'wx' });
    try {
      action();
    } finally {
      try {
        unlinkSync(path);
      } catch {
        /* already removed */
      }
    }
  }
}

function applyOperation(
  operation: MemoryDelta['operations'][number],
  entries: Map<string, import('./types.js').MemoryEntry>,
  now: string
): void {
  if (operation.type === 'add') {
    ensure(!entries.has(operation.entry.id), 'duplicate entry ' + operation.entry.id);
    entries.set(operation.entry.id, clone(operation.entry));
    return;
  }
  const target = entries.get(operation.id);
  ensure(target, 'unknown entry ' + operation.id);
  ensure(target.revision === operation.expectedRevision, 'revision conflict on ' + operation.id);
  if (operation.type === 'revise') {
    ensure(operation.entry.id === target.id, 'entry ID cannot change');
    entries.set(operation.id, {
      ...clone(operation.entry),
      revision: target.revision + 1,
      createdAt: target.createdAt,
      updatedAt: now,
    });
  } else if (operation.type === 'recordFeedback') {
    ensure(
      operation.evidence.trim().length > 0 && operation.feedbackId.length > 0,
      'feedback requires evidence and ID'
    );
    if (!target.feedbackIds.includes(operation.feedbackId)) {
      target.feedbackIds.push(operation.feedbackId);
      target[operation.verdict] += 1;
      target.revision += 1;
      target.updatedAt = now;
    }
  } else if (operation.type === 'deactivate') {
    target.status = 'inactive';
    target.revision += 1;
    target.updatedAt = now;
  } else if (operation.type === 'activate') {
    target.status = 'active';
    target.revision += 1;
    target.updatedAt = now;
  } else {
    ensure(operation.id !== operation.into, 'cannot merge an entry into itself');
    const into = entries.get(operation.into);
    ensure(into && into.revision === operation.intoRevision, 'merge target conflict');
    into.provenance.push(...target.provenance.filter((item) => !into.provenance.includes(item)));
    into.revision += 1;
    into.updatedAt = now;
    entries.delete(target.id);
  }
}
