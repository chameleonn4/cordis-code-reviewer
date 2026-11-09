import { Context, Service } from 'cordis';
import { extname } from 'node:path';
import type { AgentContext } from '../../types/agent.js';
import { FindingCategory } from '../../types/index.js';
import { METHOD_CATALOG_VERSION, REVIEW_METHODS, type ReviewMethod } from '../../method-memory/catalog.v1.js';

export interface MethodMemoryConfig {
  maxMethodsPerAgent?: number;
}

export interface MethodSearchResult {
  catalogVersion: string;
  methods: ReviewMethod[];
}

declare module 'cordis' {
  interface Context { methodMemory: MethodMemoryService; }
}

const EXTENSION_LANGUAGE: Record<string, string> = {
  '.c': 'C', '.h': 'C', '.cc': 'C++', '.cpp': 'C++', '.hpp': 'C++',
  '.cs': 'C#', '.go': 'Go', '.java': 'Java', '.js': 'JavaScript', '.jsx': 'JavaScript',
  '.php': 'PHP', '.py': 'Python', '.rs': 'Rust', '.ts': 'TypeScript', '.tsx': 'TypeScript',
};

/** Read-only, versioned code-review method library. */
export class MethodMemoryService extends Service<MethodMemoryConfig> {
  static [Service.provide] = 'methodMemory';

  constructor(ctx: Context, config: MethodMemoryConfig = {}) {
    super(ctx, { maxMethodsPerAgent: 5, ...config });
    this.validateCatalog();
  }

  get version(): string { return METHOD_CATALOG_VERSION; }

  findApplicable(context: AgentContext, category: FindingCategory): MethodSearchResult {
    const language = EXTENSION_LANGUAGE[extname(context.relativePath).toLowerCase()] ?? 'unknown';
    const path = context.relativePath.toLowerCase();
    const changedPaths = (context.repositoryContext?.changedFiles ?? [context.relativePath]).map((item) => item.toLowerCase());
    const code = `${context.content}\n${context.diff ?? ''}`.toLowerCase();
    const candidates = REVIEW_METHODS
      .filter((method) => method.category === category)
      .filter((method) => method.languages.includes('*') || method.languages.includes(language))
      .map((method) => ({ method, score: this.score(method, path, code, changedPaths) }))
      .filter(({ method, score }) => score > 0 || (!method.conditions.pathAny?.length && !method.conditions.changedCodeAny?.length && !method.conditions.changedFilesAny?.length))
      .sort((left, right) => right.score - left.score || left.method.id.localeCompare(right.method.id))
      .slice(0, this.config.maxMethodsPerAgent)
      .map(({ method }) => ({
        ...method,
        languages: [...method.languages],
        conditions: {
          changedCodeAny: method.conditions.changedCodeAny ? [...method.conditions.changedCodeAny] : undefined,
          pathAny: method.conditions.pathAny ? [...method.conditions.pathAny] : undefined,
          changedFilesAny: method.conditions.changedFilesAny ? [...method.conditions.changedFilesAny] : undefined,
        },
        steps: [...method.steps],
        requiredEvidence: [...method.requiredEvidence],
        falsePositives: [...method.falsePositives],
        source: { ...method.source },
      }));
    return { catalogVersion: METHOD_CATALOG_VERSION, methods: candidates };
  }

  findAllApplicable(context: AgentContext): MethodSearchResult {
    const methods = Object.values(FindingCategory).flatMap((category) =>
      this.findApplicable(context, category).methods,
    );
    return { catalogVersion: METHOD_CATALOG_VERSION, methods };
  }

  private score(method: ReviewMethod, path: string, code: string, changedPaths: string[]): number {
    let score = 0;
    const pathTerms = method.conditions.pathAny ?? [];
    const codeTerms = method.conditions.changedCodeAny ?? [];
    const changedFileTerms = method.conditions.changedFilesAny ?? [];
    if (pathTerms.some((term) => path.includes(term.toLowerCase()))) score += 3;
    if (codeTerms.some((term) => code.includes(term.toLowerCase()))) score += 2;
    if (changedFileTerms.some((term) => changedPaths.some((changedPath) => changedPath.includes(term.toLowerCase())))) score += 1;
    return score;
  }

  private validateCatalog(): void {
    const ids = new Set<string>();
    for (const method of REVIEW_METHODS) {
      if (!method.id || ids.has(method.id)) throw new Error(`方法库包含缺失或重复的 ID: ${method.id}`);
      ids.add(method.id);
      if (!method.steps.length || !method.requiredEvidence.length || !method.falsePositives.length || !method.source.url || !method.version) {
        throw new Error(`方法定义字段不完整: ${method.id}`);
      }
    }
  }
}

export default MethodMemoryService;
