import type { LLMResponse } from '../../types/index.js';

export function assertCompleteReviewResponse(response: LLMResponse): void {
  const details = `finish_reason=${response.finishReason ?? 'unknown'}, contentLength=${response.content.length}, reasoningLength=${response.reasoningContentLength ?? 0}, completionTokens=${response.usage?.completionTokens ?? 'unknown'}`;
  if (!response.content.trim()) throw new Error(`模型返回空审查内容（${details}）`);
  if (response.finishReason === 'length') throw new Error(`模型输出达到长度上限，审查 JSON 可能被截断（${details}）`);
  if (response.refusalPresent) throw new Error(`模型拒绝返回审查结果（${details}）`);
}

export function reviewRetryPrompt(prompt: string, response?: LLMResponse): string {
  return `${prompt}\n\nThe previous response was ${!response?.content.trim() ? 'empty' : response.finishReason === 'length' ? 'truncated at the output limit' : 'invalid JSON'}. Return only one complete JSON object with the exact requested schema. Do not include reasoning, markdown, or commentary. Keep descriptions and source evidence concise so the entire JSON fits the output budget. Report only findings supported by changed code; when no finding is supported, return {"findings":[]}.`;
}

export function reviewRetryTokens(response: LLMResponse | undefined, configuredMax: number | undefined): number | undefined {
  return response?.finishReason === 'length' && configuredMax ? Math.min(configuredMax * 2, 131072) : undefined;
}
