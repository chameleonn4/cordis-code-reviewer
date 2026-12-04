import { posix } from 'node:path';
import type { GitFileChange } from '../plugins/services/git.js';
import { ContextRepository } from './repository.js';
import { ContextSelection, addEvidence, fileRole } from './selection.js';
import { enclosingSymbols, type SourceAnalysis } from './symbols.js';

export interface RelatedOptions {
  dependencies: boolean;
  callers: boolean;
  tests: boolean;
  configs: boolean;
  routes: boolean;
}
type RelatedKind = 'dependency' | 'caller' | 'test' | 'config' | 'route';
interface RelatedCandidate {
  path: string;
  kind: RelatedKind;
  detail: string;
  lines?: number[];
}

function calledLines(
  analysis: SourceAnalysis,
  locals: Array<{ local: string; imported: string }>,
  names: Set<string>
): number[] {
  return analysis.calls
    .filter((call) =>
      locals.some((binding) => {
        if (binding.imported === '*')
          return call.receiver === binding.local && names.has(call.name);
        return (
          !call.receiver &&
          call.name === binding.local &&
          (binding.imported === 'default' || names.has(binding.imported))
        );
      })
    )
    .map((call) => call.line);
}

function roleEnabled(role: ReturnType<typeof fileRole>, options: RelatedOptions): boolean {
  return { source: true, test: options.tests, config: options.configs, route: options.routes }[
    role
  ];
}

function relevantConfig(path: string, target: string): boolean {
  const directory = posix.dirname(path);
  return directory === '.' || target.startsWith(directory + '/');
}

function sameTestName(path: string, target: string): boolean {
  const stem = posix.basename(target).replace(/\.[^.]+$/, '');
  return (
    posix.basename(path).replace(/[.-](test|spec)\.[^.]+$/, '') === stem &&
    (posix.dirname(path) === posix.dirname(target) || path.includes('/__tests__/'))
  );
}

function supportingCandidate(
  path: string,
  target: string,
  references: number
): RelatedCandidate | undefined {
  const role = fileRole(path);
  if (role === 'test' && (references || sameTestName(path, target)))
    return { path, kind: role, detail: `Test imports or names the review target ${target}` };
  if (role === 'route' && references)
    return { path, kind: role, detail: `Route imports the review target ${target}` };
  return undefined;
}

function reverseCandidate(
  repo: ContextRepository,
  path: string,
  target: string,
  names: Set<string>,
  options: RelatedOptions
): RelatedCandidate | undefined {
  const role = fileRole(path);
  if (!roleEnabled(role, options)) return undefined;
  if (role === 'config')
    return relevantConfig(path, target)
      ? { path, kind: role, detail: `Ancestor configuration for ${target}` }
      : undefined;
  if (!/\.[cm]?[jt]sx?$/.test(path)) return undefined;
  const analysis = readAnalysis(repo, path);
  if (!analysis) return undefined;
  const references = analysis.imports.filter(
    (item) => repo.resolveImport(path, item.specifier) === target
  );
  const supporting = supportingCandidate(path, target, references.length);
  if (supporting) return supporting;
  if (!options.callers) return undefined;
  const lines = references.flatMap((item) => calledLines(analysis, item.bindings, names));
  return lines.length
    ? { path, kind: 'caller', detail: `Direct calls to changed symbols in ${target}`, lines }
    : undefined;
}

function readAnalysis(repo: ContextRepository, path: string): SourceAnalysis | undefined {
  const content = repo.read(path);
  return content === undefined ? undefined : repo.analyze(path, content);
}

function dependencyCandidate(
  repo: ContextRepository,
  from: string,
  specifier: string,
  options: RelatedOptions
): RelatedCandidate | undefined {
  const path = repo.resolveImport(from, specifier);
  if (!path || path === from) return undefined;
  const role = fileRole(path);
  if (!roleEnabled(role, options)) return undefined;
  return {
    path,
    kind: role === 'source' ? 'dependency' : role,
    detail: `${from} directly imports ${specifier}`,
  };
}

function dependencyCandidates(
  repo: ContextRepository,
  change: GitFileChange,
  options: RelatedOptions
): RelatedCandidate[] {
  if (!options.dependencies) return [];
  const content = change.newContent ?? change.oldContent ?? '';
  return repo.analyze(change.path, content).imports.flatMap((reference) => {
    const item = dependencyCandidate(repo, change.path, reference.specifier, options);
    return item ? [item] : [];
  });
}

function candidates(
  repo: ContextRepository,
  change: GitFileChange,
  options: RelatedOptions
): RelatedCandidate[] {
  const content = change.newContent ?? change.oldContent ?? '';
  const analysis = repo.analyze(change.path, content);
  const symbols = enclosingSymbols(analysis, change.changedLines);
  const names = new Set((symbols.length ? symbols : analysis.symbols).map((item) => item.name));
  const dependencies = dependencyCandidates(repo, change, options);
  repo.prepareSources();
  const reverse = repo
    .files()
    .filter((path) => path !== change.path)
    .map((path) => reverseCandidate(repo, path, change.path, names, options));
  const ordered = [
    ...dependencies,
    ...reverse.filter((item): item is RelatedCandidate => item !== undefined),
  ];
  const rank: Record<RelatedKind, number> = {
    dependency: 0,
    caller: 1,
    test: 2,
    config: 3,
    route: 4,
  };
  return ordered.sort((a, b) => rank[a.kind] - rank[b.kind] || a.path.localeCompare(b.path, 'en'));
}

function addLocalCallers(
  selection: ContextSelection,
  repo: ContextRepository,
  change: GitFileChange
): void {
  if (change.newContent === undefined) return;
  const analysis = repo.analyze(change.path, change.newContent);
  const names = new Set(enclosingSymbols(analysis, change.changedLines).map((item) => item.name));
  const lines = analysis.calls
    .filter((call) => !call.receiver && names.has(call.name))
    .map((call) => call.line);
  addEvidence(
    selection,
    change.path,
    change.newContent,
    repo.version,
    lines,
    'local-caller',
    'Direct same-file calls to changed declarations',
    'caller'
  );
}

export function addRelated(
  selection: ContextSelection,
  repo: ContextRepository,
  change: GitFileChange,
  options: RelatedOptions,
  evidence: boolean
): void {
  if (evidence && options.callers) addLocalCallers(selection, repo, change);
  for (const item of candidates(repo, change, options)) {
    const content = repo.read(item.path);
    if (content === undefined) continue;
    if (evidence && item.lines?.length) {
      addEvidence(
        selection,
        item.path,
        content,
        repo.version,
        item.lines,
        'direct-caller',
        item.detail,
        item.kind
      );
    } else {
      selection.file(
        item.path,
        content,
        repo.version,
        item.kind,
        `related-${item.kind}`,
        item.detail
      );
    }
  }
}
