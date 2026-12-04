import type { ReviewMethod } from '../method-memory/catalog.v1.js';
import type { ReviewFinding } from '../types/index.js';

export interface MemoryEntry extends ReviewMethod {
  revision: number;
  kind: 'strategy' | 'failure_mode' | 'evidence_rule';
  status: 'pending' | 'active' | 'inactive';
  repository?: string;
  createdAt: string;
  updatedAt: string;
  provenance: string[];
  helpful: number;
  harmful: number;
  feedbackIds: string[];
  relations: { type: 'supplements' | 'supersedes' | 'conflicts'; id: string }[];
}
export interface Playbook {
  schemaVersion: 1;
  version: string;
  parentVersion?: string;
  createdAt: string;
  entries: MemoryEntry[];
}
type Target = { id: string; expectedRevision: number };
export type MemoryOperation =
  | { type: 'add'; entry: MemoryEntry }
  | (Target & { type: 'revise'; entry: MemoryEntry })
  | (Target & {
      type: 'recordFeedback';
      feedbackId: string;
      verdict: 'helpful' | 'harmful';
      evidence: string;
    })
  | (Target & { type: 'activate' })
  | (Target & { type: 'deactivate' })
  | (Target & { type: 'merge'; into: string; intoRevision: number });
export interface MemoryDelta {
  id: string;
  baseVersion: string;
  reason: string;
  operations: MemoryOperation[];
}
export interface LegacyEpisodeFeedback {
  id: string;
  entryId?: string;
  findingId?: string;
  source: 'human' | 'evidence';
  verdict: 'helpful' | 'harmful' | 'observed';
  evidence: string;
}
export interface LabeledFeedback {
  id: string;
  findingId?: string;
  source: 'label';
  label: 'correct' | 'incorrect';
  prediction: string;
  reference: string;
  comparison: 'exact_match' | 'dataset_label';
  evidence: string;
}
// Legacy observations remain readable but never authorize learning.
export type EpisodeFeedback = LegacyEpisodeFeedback | LabeledFeedback;
export interface ReviewEpisode {
  id: string;
  repository: string;
  baseCommit: string;
  headCommit?: string;
  playbookVersion: string;
  createdAt: string;
  success: boolean;
  files: {
    path: string;
    documentHash?: string;
    injected: { id: string; revision: number }[];
    candidates: ReviewFinding[];
    retained: string[];
    errors: string[];
  }[];
  feedback: EpisodeFeedback[];
}
export interface ReflectionCandidate {
  lesson: string;
  evidence: string;
  feedbackIds: string[];
  relatedIds: string[];
  entry: MemoryEntry;
}
export interface MemoryProposal {
  id: string;
  episodeId: string;
  status: 'pending' | 'applied' | 'rejected';
  delta: MemoryDelta;
  createdAt: string;
  reflections: ReflectionCandidate[];
}
export interface MemoryJournal {
  id: string;
  fingerprint: string;
  reason: string;
  snapshot: Playbook;
  delta?: MemoryDelta;
}
export interface MemoryState {
  schemaVersion: 1;
  history: MemoryJournal[];
  episodes: ReviewEpisode[];
  proposals: MemoryProposal[];
}
