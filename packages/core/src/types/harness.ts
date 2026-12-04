import type { AgentContext } from './agent.js';
import type { GitDiffInfo, GitFileChange } from '../plugins/services/git.js';

export type HarnessPluginKind = 'context';
export type HarnessConfig = Readonly<Record<string, unknown>>;

export interface HarnessPluginRef {
  id: string;
  version: string;
  config: HarnessConfig;
}

export interface HarnessSpec {
  schemaVersion: 1;
  id: string;
  context: HarnessPluginRef;
}

export interface HarnessPluginDescriptor {
  kind: HarnessPluginKind;
  id: string;
  version: string;
  description?: string;
  defaultConfig: HarnessConfig;
  requiredServices?: string[];
}

export interface HarnessContextStrategy {
  descriptor: HarnessPluginDescriptor;
  validateConfig(config: HarnessConfig): void;
  createFileContext(
    change: GitFileChange,
    diff: GitDiffInfo,
    config: HarnessConfig
  ): Promise<AgentContext>;
}

export interface ResolvedHarness {
  schemaVersion: 1;
  specId: string;
  context: HarnessPluginRef;
  identityHash: string;
}

/** A PR owns one binding until all file and model work has settled. */
export interface BoundHarness {
  readonly snapshot: ResolvedHarness;
  createFileContext(change: GitFileChange, diff: GitDiffInfo): Promise<AgentContext>;
  release(): void;
}
