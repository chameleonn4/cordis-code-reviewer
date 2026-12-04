import type { AgentContext } from '../types/agent.js';
import type {
  HarnessConfig,
  HarnessContextStrategy,
  HarnessPluginDescriptor,
} from '../types/harness.js';
import type { GitDiffInfo, GitFileChange, GitService } from '../plugins/services/git.js';
import { ContextRepository } from './repository.js';
import { addRelated, type RelatedOptions } from './related.js';
import {
  addDiff,
  addEvidence,
  addFile,
  contextDocument,
  ContextSelection,
  hunkRanges,
  targetVersion,
} from './selection.js';
import { analyzeSource } from './symbols.js';

const RELATED_DEFAULTS = {
  previousVersion: false,
  dependencies: true,
  callers: true,
  tests: true,
  configs: true,
  routes: true,
};

abstract class Policy implements HarnessContextStrategy {
  readonly descriptor: HarnessPluginDescriptor;
  constructor(id: string, defaults: Record<string, boolean>, requiredServices: string[] = []) {
    this.descriptor = {
      kind: 'context',
      id,
      version: '1.0.0',
      defaultConfig: Object.freeze({ ...defaults }),
      requiredServices,
    };
  }
  validateConfig(config: HarnessConfig): void {
    for (const key of Object.keys(config)) {
      if (!Object.hasOwn(this.descriptor.defaultConfig, key))
        throw new Error(`未知上下文配置: ${key}`);
      if (typeof config[key] !== 'boolean') throw new Error(`${key} 必须为 boolean`);
    }
  }
  abstract createFileContext(
    change: GitFileChange,
    diff: GitDiffInfo,
    config: HarnessConfig
  ): Promise<AgentContext>;
}

abstract class SingleFilePolicy extends Policy {
  constructor(
    id: string,
    previousVersion: boolean,
    private select: typeof addDiff
  ) {
    super(id, { previousVersion });
  }
  async createFileContext(
    change: GitFileChange,
    diff: GitDiffInfo,
    config: HarnessConfig
  ): Promise<AgentContext> {
    const selection = new ContextSelection();
    this.select(selection, change, diff, config.previousVersion === true);
    return Promise.resolve(contextDocument(change, diff, this.descriptor, selection));
  }
}

export class DiffOnlyPolicy extends SingleFilePolicy {
  constructor() {
    super('diff-only', true, addDiff);
  }
}

export class FilePolicy extends SingleFilePolicy {
  constructor() {
    super('file', false, addFile);
  }
}

abstract class RelatedPolicy extends Policy {
  constructor(
    id: string,
    private readonly git: GitService
  ) {
    super(id, RELATED_DEFAULTS, ['git']);
  }
  protected abstract target(
    selection: ContextSelection,
    change: GitFileChange,
    diff: GitDiffInfo,
    previousVersion: boolean
  ): void;
  protected abstract readonly evidence: boolean;
  async createFileContext(
    change: GitFileChange,
    diff: GitDiffInfo,
    config: HarnessConfig
  ): Promise<AgentContext> {
    const selection = new ContextSelection();
    this.target(selection, change, diff, config.previousVersion === true);
    const repo = new ContextRepository(this.git, diff);
    const options: RelatedOptions = {
      dependencies: config.dependencies === true,
      callers: config.callers === true,
      tests: config.tests === true,
      configs: config.configs === true,
      routes: config.routes === true,
    };
    addRelated(selection, repo, change, options, this.evidence);
    const diagnostics = [...repo.diagnostics];
    if (!analyzeSource(change.path, change.newContent ?? change.oldContent ?? '').supported)
      diagnostics.push(
        `symbol-analysis-unavailable: ${change.path}; using source line windows; related-symbol discovery supports TS/JS only`
      );
    diagnostics.push(
      'relation-scope: relative ES imports, named/default/namespace direct calls; no dynamic dispatch, package aliases or re-export traversal'
    );
    return Promise.resolve(contextDocument(change, diff, this.descriptor, selection, diagnostics));
  }
}

export class RelatedFilePolicy extends RelatedPolicy {
  protected readonly evidence = false;
  constructor(git: GitService) {
    super('related-file', git);
  }
  protected target(
    selection: ContextSelection,
    change: GitFileChange,
    diff: GitDiffInfo,
    previousVersion: boolean
  ): void {
    addFile(selection, change, diff, previousVersion);
  }
}

export class EvidenceFirstPolicy extends RelatedPolicy {
  protected readonly evidence = true;
  constructor(git: GitService) {
    super('evidence-first', git);
  }
  protected target(
    selection: ContextSelection,
    change: GitFileChange,
    diff: GitDiffInfo,
    previousVersion: boolean
  ): void {
    const headRanges = hunkRanges(change.diff, 'head');
    const lines = change.changedLines.length
      ? change.changedLines
      : headRanges.map((range) => range.startLine);
    if (change.newContent !== undefined) {
      addEvidence(
        selection,
        change.path,
        change.newContent,
        targetVersion(diff),
        lines,
        'changed-symbol',
        'Innermost declaration containing changed lines; otherwise a source line window'
      );
      if (!selection.snippets.length)
        selection.file(
          change.path,
          change.newContent,
          targetVersion(diff),
          'file',
          'empty-change-fallback',
          'No mapped change lines; use the review target'
        );
    }
    if ((previousVersion || change.type === 'deleted') && change.oldContent !== undefined) {
      const oldLines = hunkRanges(change.diff, 'base').flatMap((range) =>
        Array.from(
          { length: range.endLine - range.startLine + 1 },
          (_, offset) => range.startLine + offset
        )
      );
      addEvidence(
        selection,
        change.path,
        change.oldContent,
        { side: 'base', revision: diff.baseCommit },
        oldLines.length ? oldLines : [1],
        'previous-version',
        'Base-side evidence for the changed code'
      );
    }
  }
}
