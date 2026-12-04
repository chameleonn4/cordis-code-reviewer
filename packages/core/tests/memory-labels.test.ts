import { afterEach, describe, expect, it } from 'vitest';
import { Context, Service } from 'cordis';
import { MethodMemoryService } from '../src/plugins/services/method-memory.js';
import { MemoryLearningService } from '../src/plugins/services/memory-learning.js';
import type { ReviewEpisode } from '../src/memory/types.js';

class LabelModel extends Service {
  static [Service.provide] = 'llm';
  calls: Array<{ input: unknown; instruction: string }> = [];
  constructor(ctx: Context) { super(ctx, 'llm', true); }
  askDetailed(input: string, instruction: string): Promise<{ content: string; model: string }> {
    this.calls.push({ input: JSON.parse(input) as unknown, instruction });
    return Promise.resolve({ content: '{"lessons":[]}', model: 'mock' });
  }
}
describe('ACE labeled answer feedback', () => {
  let ctx: Context;
  afterEach(async () => { await ctx?.stop(); });
  async function setup(mode: 'disabled' | 'propose' = 'propose') {
    ctx = new Context();
    ctx.plugin(MethodMemoryService); ctx.plugin(LabelModel); ctx.plugin(MemoryLearningService, { mode });
    await ctx.start();
    const episode: ReviewEpisode = {
      id: 'labeled-episode', repository: 'repo', baseCommit: 'base',
      playbookVersion: ctx.methodMemory.version, createdAt: '2026-11-12T00:00:00Z',
      success: true, files: [], feedback: [],
    };
    ctx.methodMemory.recordEpisode(episode);
    return { episode, model: ctx.llm as unknown as LabelModel };
  }
  it.each([['42', '42', 'correct'], ['41', '42', 'incorrect'], ['', '42', 'incorrect']])(
    'compares %j with ground truth %j to learn from %s', async (prediction, reference, label) => {
      const { model } = await setup();
      const before = ctx.methodMemory.snapshot();
      await ctx.memoryLearning.addLabeledFeedback('labeled-episode', {
        id: 'answer:1', comparison: 'exact_match', prediction, reference,
      });
      expect(ctx.methodMemory.episodes()[0].feedback[0]).toMatchObject({
        id: 'answer:1', source: 'label', label, prediction, reference, comparison: 'exact_match',
      });
      expect(model.calls).toHaveLength(1);
      expect(model.calls[0].instruction).toContain('ground-truth');
      expect(ctx.methodMemory.snapshot()).toEqual(before);
    }
  );
  it('accepts a supplied dataset correctness label for non-exact answers without a written reason', async () => {
    const { model } = await setup();
    await ctx.memoryLearning.addLabeledFeedback('labeled-episode', {
      id: 'dataset:1', comparison: 'dataset_label', prediction: 'Equivalent review finding',
      reference: 'Reference finding', label: 'correct',
    });
    expect(model.calls).toHaveLength(1);
    expect(ctx.methodMemory.episodes()[0].feedback[0]).toMatchObject({ label: 'correct' });
  });
  it.each([
    { comparison: 'exact_match', prediction: 'x' },
    { comparison: 'dataset_label', prediction: 'x', reference: 'y' },
    { comparison: 'exact_match', prediction: 'x', reference: 'y', label: 'correct' },
    { comparison: 'dataset_label', prediction: 'x', reference: 'y', label: 'observed' },
    { comparison: 'exact_match', prediction: 'x', reference: 'x', source: 'evidence' },
    { comparison: 'exact_match', prediction: 'x', reference: 'x', entryId: 'seed-entry' },
  ])('rejects unsupported label input before persisting: %j', async (input) => {
    const { model } = await setup();
    await expect(ctx.memoryLearning.addLabeledFeedback('labeled-episode', { id: 'bad', ...input })).rejects.toThrow();
    expect(ctx.methodMemory.episodes()[0].feedback).toEqual([]);
    expect(model.calls).toEqual([]);
  });
  it('does not learn from a legacy human helpful/harmful verdict without a correctness label', async () => {
    const { episode, model } = await setup();
    await ctx.memoryLearning.learn({ ...episode, id: 'legacy', feedback: [
      { id: 'old', source: 'human', verdict: 'helpful', evidence: 'Human confirmed this method.' },
    ] });
    expect(model.calls).toEqual([]);
  });
  it('imports exact answer comparisons through the same path and deduplicates replay', async () => {
    const { episode, model } = await setup();
    const input = { ...episode, id: 'dataset-episode', feedback: [
      { id: 'dataset:answer', source: 'label', comparison: 'exact_match', prediction: 'a', reference: 'b' },
    ] };
    await expect(ctx.memoryLearning.importEpisodes([input])).resolves.toBe(1);
    await expect(ctx.memoryLearning.importEpisodes([input])).resolves.toBe(1);
    expect(model.calls).toHaveLength(1);
    expect(ctx.methodMemory.episodes().find(item => item.id === input.id)?.feedback).toHaveLength(1);
  });
  it('rejects a replay that reuses a feedback ID for a different answer', async () => {
    await setup();
    const input = { id: 'same', comparison: 'exact_match', prediction: 'a', reference: 'b' };
    await ctx.memoryLearning.addLabeledFeedback('labeled-episode', input);
    await expect(ctx.memoryLearning.addLabeledFeedback('labeled-episode', { ...input, prediction: 'b' })).rejects.toThrow(/conflict/i);
    expect(ctx.methodMemory.episodes()[0].feedback).toHaveLength(1);
  });
  it('validates the entire imported batch before archiving any episode', async () => {
    const { episode } = await setup();
    await expect(ctx.memoryLearning.importEpisodes([
      { ...episode, id: 'valid-first' },
      { ...episode, id: 'invalid-second', feedback: [{ id: 'bad', source: 'label', comparison: 'dataset_label' }] },
    ])).rejects.toThrow();
    expect(ctx.methodMemory.episodes().map(item => item.id)).toEqual(['labeled-episode']);
  });
  it('archives valid labels without learning when explicitly disabled', async () => {
    const { model } = await setup('disabled');
    await ctx.memoryLearning.addLabeledFeedback('labeled-episode', {
      id: 'disabled', comparison: 'exact_match', prediction: 'a', reference: 'b',
    });
    expect(ctx.methodMemory.episodes()[0].feedback).toHaveLength(1);
    expect(model.calls).toEqual([]);
  });
  it('validates feedback references for direct learning and imports before archiving', async () => {
    const { episode, model } = await setup();
    const input = { ...episode, id: 'bad-reference', feedback: [{
      id: 'bad', source: 'label' as const, findingId: 'missing',
      comparison: 'exact_match' as const, prediction: 'a', reference: 'a', label: 'correct' as const, evidence: '',
    }] };
    await expect(ctx.memoryLearning.learn(input)).rejects.toThrow(/finding/i);
    await expect(ctx.memoryLearning.importEpisodes([input])).rejects.toThrow(/finding/i);
    expect(ctx.methodMemory.episodes()).toHaveLength(1);
    expect(model.calls).toEqual([]);
  });
  it('filters legacy observations from Reflector context and provenance', async () => {
    const { episode, model } = await setup();
    await ctx.memoryLearning.learn({ ...episode, id: 'mixed', feedback: [
      { id: 'human-only', source: 'human', verdict: 'helpful', evidence: 'Unsupported human assertion' },
      { id: 'label-only', source: 'label', comparison: 'exact_match', prediction: 'a', reference: 'b', label: 'incorrect', evidence: '' },
    ] });
    const { input } = model.calls[0] as { input: { episode: ReviewEpisode } };
    expect(input.episode.feedback.map((item: { id: string }) => item.id)).toEqual(['label-only']);
    expect(ctx.methodMemory.episodes().find(item => item.id === 'mixed')?.feedback).toHaveLength(2);
  });
});
