import type { AgentAnalysisOutput, AgentContext, LLMCallMetrics } from '../../types/agent.js';
import type { LLMResponse, ReviewFinding } from '../../types/index.js';
import { AgentAnalysisError } from './base-agent.js';
import { CategoryAgent } from './category-agent.js';
import type {} from '../services/method-memory.js';

interface LLMCategoryFinding {
  methodId?: string;
  category: string;
  type?: string;
  severity: ReviewFinding['severity'];
  message: string;
  description?: string;
  line: number;
  endLine?: number;
  evidence: string;
  suggestion?: string;
  confidence?: number;
}

interface LLMCategoryResponse {
  findings: LLMCategoryFinding[];
}

/** Shared LLM execution and validation for the four category specialists. */
export abstract class LLMCategoryAgent extends CategoryAgent {
  static inject = { llm: { required: true }, methodMemory: { required: false } };
  protected abstract readonly focus: string;
  protected async analyze(context: AgentContext): Promise<ReviewFinding[]> {
    return (await this.analyzeWithMetrics(context)).findings;
  }

  protected async analyzeWithMetrics(context: AgentContext): Promise<AgentAnalysisOutput> {
    const methodMemory = this.ctx.get('methodMemory') as typeof this.ctx.methodMemory | undefined;
    const memory = methodMemory?.findApplicable(context, this.category);
    const hasApplicableMethods = Boolean(memory?.methods.length);
    const promptVersion = hasApplicableMethods ? 'category-specialists-with-method.v4' : 'category-specialists-no-method.v1';
    const methodText = memory?.methods.map((method) =>
      `Method ID: ${method.id} (v${method.version})\nSteps:\n${method.steps.map((step) => `- ${step}`).join('\n')}\nRequired evidence:\n${method.requiredEvidence.map((item) => `- ${item}`).join('\n')}\nDo not report when:\n${method.falsePositives.map((item) => `- ${item}`).join('\n')}\nSource: ${method.source.title} (${method.source.url})`,
    ).join('\n\n') ?? '';
    const methodGuidance = hasApplicableMethods
      ? `Apply only the provided review methods. A finding must cite exactly one applicable methodId and must be supported by current code evidence; methods are procedures, not pre-decided findings.`
      : `Use general code review reasoning for this category. Do not cite or invent method IDs.`;
    const system = `You are a code review specialist for ${this.category}.\n${this.focus}\n\n${methodGuidance} Do not force findings. Return JSON only: {"findings":[{"methodId":"optional; cite one supplied method ID when methods are provided","category":"${this.category}","type":"short subtype","severity":"critical|error|warning|info","message":"...","description":"...","line":1,"endLine":1,"evidence":"verbatim source code","suggestion":"...","confidence":0.0}]}. Line numbers refer to the new file. Evidence must occur in the supplied code input. If no issue exists, return {"findings":[]}.`;
    const contextBody = context.contextLevel === 'diff'
      ? `Diff only:\n\`\`\`diff\n${context.diff ?? context.content}\n\`\`\``
      : `New file content:\n\`\`\`\n${context.content}\n\`\`\`\n\nOld file content:\n\`\`\`\n${context.oldContent ?? ''}\n\`\`\`\n\nDiff:\n\`\`\`diff\n${context.diff ?? ''}\n\`\`\``;
    const repoContext = context.repositoryContext?.relatedFiles?.length
      ? `\n\nRelated repository files at ${context.repositoryContext.headCommit ?? context.repositoryContext.baseCommit}:\n${context.repositoryContext.relatedFiles.map((file) => `\nFile: ${file.path}\n\`\`\`\n${file.content}\n\`\`\``).join('\n')}`
      : '';
    const methodSection = hasApplicableMethods
      ? `Method catalog version: ${memory?.catalogVersion}\nApplicable methods:\n${methodText}\n\n`
      : '';
    const prompt = `${methodSection}Category: ${this.category}\nFile: ${context.relativePath}\nChange type: ${context.changeType ?? 'unknown'}\nChanged lines: ${context.changedLines?.join(', ') || 'not provided'}\nContext level: ${context.contextLevel ?? 'file'}\n\n${contextBody}${repoContext}`;
    const llmMetrics: LLMCallMetrics[] = [];
    let findings: ReviewFinding[] | undefined;
    let parseError: unknown;
    for (let attempt = 0; attempt < 2 && !findings; attempt++) {
      const callStartedAt = Date.now();
      const requestPrompt = attempt === 0
        ? prompt
        : `${prompt}\n\nYour previous response did not match the required JSON object. Return only one valid JSON object with the exact requested schema.`;
      let response: LLMResponse;
      try {
        response = await this.ctx.llm.askDetailed(requestPrompt, system, {
          responseFormat: { type: 'json_object' },
        });
      } catch (error) {
        llmMetrics.push({
          model: this.ctx.llm.config.model ?? 'unknown',
          durationMs: Date.now() - callStartedAt,
          promptVersion,
          methodCatalogVersion: memory?.catalogVersion,
        });
        throw new AgentAnalysisError(
          error instanceof Error ? error.message : String(error),
          llmMetrics
        );
      }
      llmMetrics.push({
        model: response.model,
          finishReason: response.finishReason,
          contentLength: response.content.length,
          reasoningContentLength: response.reasoningContentLength,
          refusalPresent: response.refusalPresent,
        promptTokens: response.usage?.promptTokens,
        completionTokens: response.usage?.completionTokens,
        totalTokens: response.usage?.totalTokens,
        durationMs: Date.now() - callStartedAt,
        estimatedCostUsd: response.estimatedCostUsd,
        rateLimitRetries: response.rateLimitRetries,
        rateLimitWaitMs: response.rateLimitWaitMs,
        transientRetries: response.transientRetries,
        transientWaitMs: response.transientWaitMs,
        promptVersion,
        methodCatalogVersion: memory?.catalogVersion,
      });
      try {
        findings = this.parseFindings(response.content, context);
      } catch (error) {
        parseError = error;
      }
    }
    if (!findings)
      throw new AgentAnalysisError(
        parseError instanceof Error ? parseError.message : String(parseError),
        llmMetrics
      );
    return {
      findings,
      llmMetrics,
    };
  }

  private parseFindings(response: string, context: AgentContext): ReviewFinding[] {
    const match = response.match(/\{[\s\S]*\}/);
    if (!match) {
      const preview = response.trim().replace(/\s+/g, ' ').slice(0, 160);
      throw new Error(
        preview
          ? `LLM category response is missing a JSON object (preview: ${preview})`
          : 'LLM category response content is empty',
      );
    }
    const parsed = JSON.parse(match[0]) as LLMCategoryResponse;
    if (!Array.isArray(parsed.findings)) throw new Error('LLM category response findings must be an array');
    const validSeverities = new Set<ReviewFinding['severity']>(['critical', 'error', 'warning', 'info']);
    const methodMemory = this.ctx.get('methodMemory') as typeof this.ctx.methodMemory | undefined;
    const methods = methodMemory?.findApplicable(context, this.category);
    const methodIds = new Set(methods?.methods.map((method) => method.id) ?? []);
    const normalizedContent = context.content.replace(/\s+/g, ' ').trim();

    return parsed.findings.flatMap((finding) => {
      if (!finding || typeof finding.message !== 'string' || !Number.isInteger(finding.line) || finding.line < 1) return [];
      if (finding.category !== this.category) return [];
      if (methods?.methods.length && !methodIds.has(finding.methodId ?? '')) return [];
      if (!validSeverities.has(finding.severity)) return [];
      if (
        !Number.isFinite(finding.confidence) ||
        (finding.confidence ?? -1) < 0 ||
        (finding.confidence ?? 2) > 1
      ) return [];
      const evidence = typeof finding.evidence === 'string' ? finding.evidence : '';
      if (evidence.length < 5 || !normalizedContent.includes(evidence.replace(/\s+/g, ' ').trim())) return [];
      if (!this.inChangedScope(context, finding.line)) return [];
      return [this.finding(context, {
        type: finding.type ?? this.category,
        severity: finding.severity,
        line: finding.line,
        endLine: finding.endLine ?? finding.line,
        message: finding.message,
        description: finding.description,
        code: evidence,
        suggestion: finding.suggestion,
        metadata: {
          confidence: finding.confidence,
          source: 'llm',
          ...(methods && finding.methodId && methodIds.has(finding.methodId) ? { methodId: finding.methodId } : {}),
          ...(methods ? { methodCatalogVersion: methods.catalogVersion } : {}),
        },
      })];
    });
  }
}
