import type { AgentContext } from '../../types/agent.js';
import { FindingCategory, type ReviewFinding } from '../../types/index.js';
import { BaseAgent } from './base-agent.js';

export abstract class CategoryAgent extends BaseAgent {
  protected abstract readonly category: FindingCategory;

  protected inChangedScope(context: AgentContext, line: number): boolean {
    return !context.changedLines || context.changedLines.length === 0 || context.changedLines.includes(line);
  }

  protected finding(
    context: AgentContext,
    data: Omit<ReviewFinding, 'id' | 'agentId' | 'file' | 'category'> & { line: number; endLine?: number },
  ): ReviewFinding {
    return {
      ...data,
      id: `${this.id}:${context.relativePath}:${data.line}:${data.message}`,
      agentId: this.id,
      file: context.filePath,
      category: this.category,
      startLine: data.line,
      endLine: data.endLine ?? data.line,
    };
  }

  protected changedLines(context: AgentContext): Array<[number, string]> {
    return context.content.split('\n').map((line, index) => [index + 1, line] as [number, string]).filter(([line]) => this.inChangedScope(context, line));
  }
}
