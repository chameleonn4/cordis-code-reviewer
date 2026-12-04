import { targetCode } from '../../context/document.js';
import { Context, Service } from 'cordis';
import { extname, resolve } from 'node:path';
import type { AgentContext } from '../../types/agent.js';
import { FindingCategory } from '../../types/index.js';
import { MemoryRepository } from '../../memory/repository.js';
import type {
  MemoryDelta,
  MemoryEntry,
  Playbook,
  ReviewEpisode,
  MemoryProposal,
} from '../../memory/types.js';
import { validateEntry } from '../../memory/validation.js';

export interface MethodMemoryConfig {
  maxMethodsPerAgent?: number;
  maxPromptCharacters?: number;
  storageDirectory?: string;
}
export interface MethodSearchResult {
  catalogVersion: string;
  methods: MemoryEntry[];
  selectionReasons?: Record<string, string[]>;
  truncated?: boolean;
}
declare module 'cordis' {
  interface Context {
    methodMemory: MethodMemoryService;
  }
}
const EXTENSION_LANGUAGE: Record<string, string> = {
  '.c': 'C',
  '.h': 'C',
  '.cc': 'C++',
  '.cpp': 'C++',
  '.hpp': 'C++',
  '.cs': 'C#',
  '.go': 'Go',
  '.java': 'Java',
  '.js': 'JavaScript',
  '.jsx': 'JavaScript',
  '.php': 'PHP',
  '.py': 'Python',
  '.rs': 'Rust',
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
};
/** Mutable implementation with immutable per-review snapshots and bounded legacy lookup. */
export class MethodMemoryService extends Service<MethodMemoryConfig> {
  static [Service.provide] = 'methodMemory';
  private readonly repository: MemoryRepository;
  constructor(ctx: Context, config: MethodMemoryConfig = {}) {
    super(ctx, { maxMethodsPerAgent: 5, maxPromptCharacters: 12000, ...config });
    this.repository = new MemoryRepository(
      config.storageDirectory ? resolve(config.storageDirectory) : undefined
    );
  }
  get version(): string {
    return this.snapshot().version;
  }
  snapshot(): Playbook {
    return this.repository.snapshot();
  }
  history() {
    return this.repository.history();
  }
  proposals() {
    return this.repository.proposals();
  }
  episodes() {
    return this.repository.episodes();
  }
  recordEpisode(episode: ReviewEpisode): void {
    this.repository.recordEpisode(episode);
  }
  recordFeedback(episodeId: string, feedback: ReviewEpisode['feedback'][number]): void {
    this.repository.recordFeedback(episodeId, feedback);
  }
  replaceEpisode(episode: ReviewEpisode): void {
    this.repository.replaceEpisode(episode);
  }
  recordProposal(proposal: MemoryProposal): void {
    this.repository.recordProposal(proposal);
  }
  updateProposal(id: string, status: 'applied' | 'rejected'): void {
    this.repository.updateProposal(id, status);
  }
  apply(delta: MemoryDelta): Playbook {
    return this.repository.apply(delta);
  }
  rollback(version: string): Playbook {
    return this.repository.rollback(version, 'Restore prior playbook content');
  }
  setEntryStatus(id: string, status: 'active' | 'inactive'): Playbook {
    const snapshot = this.snapshot();
    const entry = snapshot.entries.find((item) => item.id === id);
    if (!entry) throw new Error('Unknown memory entry: ' + id);
    return this.apply({
      id: 'status:' + id + ':' + status + ':' + snapshot.version,
      baseVersion: snapshot.version,
      reason: 'Set memory entry status to ' + status,
      operations: [
        {
          type: status === 'active' ? 'activate' : 'deactivate',
          id,
          expectedRevision: entry.revision,
        },
      ],
    });
  }
  export(): Playbook {
    return this.repository.export();
  }
  import(playbook: unknown): Playbook {
    return this.repository.import(playbook, 'Import playbook');
  }
  findApplicable(
    context: AgentContext,
    category: FindingCategory,
    bound?: Playbook
  ): MethodSearchResult {
    const playbook = bound ?? this.snapshot();
    const ranked = this.rankApplicable(context, category, playbook);
    const { chosen, truncated } = chooseMethods(
      ranked,
      this.config.maxMethodsPerAgent!,
      this.config.maxPromptCharacters!
    );
    return {
      catalogVersion: playbook.version,
      methods: chosen.map(({ entry }) => structuredClone(entry)),
      selectionReasons: Object.fromEntries(
        chosen.map(({ entry, score }) => [
          entry.id,
          [
            score
              ? 'matched scoped path/code/file conditions'
              : 'unconditional category and language match',
          ],
        ])
      ),
      truncated,
    };
  }
  private rankApplicable(
    context: AgentContext,
    category: FindingCategory,
    playbook: Playbook
  ): { entry: MemoryEntry; score: number }[] {
    const language = EXTENSION_LANGUAGE[extname(context.relativePath).toLowerCase()] ?? 'unknown';
    const path = context.relativePath.toLowerCase();
    const changedPaths = (context.repository?.changedFiles ?? [context.relativePath]).map((item) =>
      item.toLowerCase()
    );
    const code = targetCode(context).toLowerCase();
    const ranked = playbook.entries
      .filter((entry) =>
        matchesMemoryScope(entry, category, language, context.repository?.repositoryPath)
      )
      .map((entry) => ({ entry, score: this.score(entry, path, code, changedPaths) }))
      .filter(({ entry, score }) => score > 0 || hasNoConditions(entry))
      .sort(
        (left, right) => right.score - left.score || left.entry.id.localeCompare(right.entry.id)
      );
    return ranked;
  }
  findAllApplicable(context: AgentContext, bound?: Playbook): MethodSearchResult {
    const playbook = bound ?? this.snapshot();
    const results = Object.values(FindingCategory).map((category) =>
      this.findApplicable(context, category, playbook)
    );
    const selectionReasons = results.reduce<Record<string, string[]>>((reasons, result) => {
      Object.assign(reasons, result.selectionReasons ?? {});
      return reasons;
    }, {});
    return {
      catalogVersion: playbook.version,
      methods: results.flatMap((result) => result.methods),
      selectionReasons,
      truncated: results.some((result) => result.truncated),
    };
  }
  private score(entry: MemoryEntry, path: string, code: string, changedPaths: string[]): number {
    let score = 0;
    if ((entry.conditions.pathAny ?? []).some((term) => path.includes(term.toLowerCase())))
      score += 3;
    if ((entry.conditions.changedCodeAny ?? []).some((term) => code.includes(term.toLowerCase())))
      score += 2;
    if (
      (entry.conditions.changedFilesAny ?? []).some((term) =>
        changedPaths.some((item) => item.includes(term.toLowerCase()))
      )
    )
      score += 1;
    return score;
  }
  validateCandidate(value: unknown): MemoryEntry {
    validateEntry(value);
    return structuredClone(value);
  }
}
function matchesMemoryScope(
  entry: MemoryEntry,
  category: FindingCategory,
  language: string,
  repository?: string
): boolean {
  return (
    entry.status === 'active' &&
    entry.category === category &&
    (entry.languages.includes('*') || entry.languages.includes(language)) &&
    (!entry.repository || entry.repository === repository)
  );
}
function hasNoConditions(entry: MemoryEntry): boolean {
  return (
    !entry.conditions.pathAny?.length &&
    !entry.conditions.changedCodeAny?.length &&
    !entry.conditions.changedFilesAny?.length
  );
}
function chooseMethods(
  ranked: { entry: MemoryEntry; score: number }[],
  maxCount: number,
  maxCharacters: number
): { chosen: { entry: MemoryEntry; score: number }[]; truncated: boolean } {
  const chosen: { entry: MemoryEntry; score: number }[] = [];
  let size = 0;
  let truncated = false;
  for (const item of ranked) {
    const cost = JSON.stringify(item.entry).length;
    if (chosen.length >= maxCount || size + cost > maxCharacters) {
      truncated = true;
      break;
    }
    chosen.push(item);
    size += cost;
  }
  return { chosen, truncated };
}
export default MethodMemoryService;
