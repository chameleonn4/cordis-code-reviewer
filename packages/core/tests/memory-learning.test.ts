import { afterEach, describe, expect, it } from 'vitest';
import { Context, Service } from 'cordis';
import { MethodMemoryService } from '../src/plugins/services/method-memory.js';
import { MemoryLearningService } from '../src/plugins/services/memory-learning.js';
import type { ReviewEpisode } from '../src/memory/types.js';

class LearningModel extends Service {
  static [Service.provide] = 'llm';
  calls: string[] = [];
  responses: string[] = [];
  constructor(ctx: Context) {
    super(ctx, 'llm', true);
  }
  askDetailed(prompt: string): Promise<{ content: string; model: string }> {
    this.calls.push(prompt);
    return Promise.resolve({ content: this.responses.shift() ?? '{}', model: 'mock' });
  }
}
function episode(version: string, feedback: ReviewEpisode['feedback'] = []): ReviewEpisode {
  return {
    id: 'episode-one',
    repository: 'repo',
    baseCommit: 'base',
    headCommit: 'head',
    playbookVersion: version,
    createdAt: '2026-11-12T00:00:00.000Z',
    success: true,
    files: [],
    feedback,
  };
}
describe('ACE memory learning', () => {
  let ctx: Context | undefined;
  afterEach(async () => {
    await ctx?.stop();
    ctx = undefined;
  });
  async function setup(): Promise<LearningModel> {
    ctx = new Context();
    ctx.plugin(MethodMemoryService);
    ctx.plugin(LearningModel);
    ctx.plugin(MemoryLearningService);
    await ctx.start();
    return ctx.llm as unknown as LearningModel;
  }
  it('stores an unlabelled PR episode without calling a model or changing the playbook', async () => {
    const model = await setup();
    const before = ctx!.methodMemory.snapshot();
    await ctx!.memoryLearning.learn(episode(before.version));
    expect(model.calls).toEqual([]);
    expect(ctx!.methodMemory.snapshot()).toEqual(before);
    expect(ctx!.methodMemory.episodes()).toHaveLength(1);
    expect(ctx!.methodMemory.proposals()).toEqual([]);
  });
  it('does not learn from automatic evidence observations', async () => {
    const model = await setup();
    const before = ctx!.methodMemory.snapshot();
    const automatic = episode(before.version, [
      {
        id: 'evidence:1',
        source: 'evidence',
        verdict: 'observed',
        evidence: 'A static check observed this pattern.',
      },
    ]);
    await ctx!.memoryLearning.learn(automatic);
    expect(model.calls).toEqual([]);
    expect(ctx!.methodMemory.snapshot()).toEqual(before);
    expect(ctx!.methodMemory.episodes()).toHaveLength(1);
  });
  it('requires labeled feedback to reference a finding in the episode before persisting it', async () => {
    const model = await setup();
    const snapshot = ctx!.methodMemory.snapshot();
    ctx!.methodMemory.recordEpisode({
      ...episode(snapshot.version),
      files: [
        {
          path: 'src/a.ts',
          injected: [{ id: snapshot.entries[0].id, revision: 1 }],
          candidates: [{ id: 'finding-1' } as never],
          retained: [],
          errors: [],
        },
      ],
    });
    await expect(
      ctx!.memoryLearning.addLabeledFeedback('episode-one', {
        id: 'bad',
        findingId: 'unknown',
        comparison: 'exact_match', prediction: 'x', reference: 'x',
      })
    ).rejects.toThrow(/finding/i);
    expect(ctx!.methodMemory.episodes()[0].feedback).toEqual([]);
    expect(model.calls).toEqual([]);
  });
  it('archives dataset PR episodes without feedback and does not ask Reflector or Curator', async () => {
    const model = await setup();
    const before = ctx!.methodMemory.snapshot();
    const count = await ctx!.memoryLearning.importEpisodes([episode(before.version)]);
    expect(count).toBe(1);
    expect(model.calls).toEqual([]);
    expect(ctx!.methodMemory.snapshot()).toEqual(before);
  });
  it('imports labeled PR answers and keeps legacy feedback as archive-only observations', async () => {
    const model = await setup();
    const snapshot = ctx!.methodMemory.snapshot();
    const pr = {
      ...episode(snapshot.version, [
        {
          id: 'dataset:feedback-1',
          findingId: 'finding-1',
          source: 'label', comparison: 'dataset_label', label: 'incorrect',
          prediction: 'A false positive', reference: 'The caller already handles this.',
          evidence: 'Dataset answer comparison.',
        },
      ]),
      files: [
        {
          path: 'src/a.ts',
          injected: [],
          candidates: [{ id: 'finding-1' } as never],
          retained: [],
          errors: [],
        },
      ],
    };
    model.responses.push(JSON.stringify({ lessons: [] }));
    await expect(ctx!.memoryLearning.importEpisodes([pr])).resolves.toBe(1);
    expect(ctx!.methodMemory.episodes()[0].feedback).toHaveLength(1);
    expect(model.calls).toHaveLength(1);
    await expect(ctx!.memoryLearning.importEpisodes([pr])).resolves.toBe(1);
    expect(model.calls).toHaveLength(1);

    const untrusted = {
      ...pr,
      id: 'episode-untrusted',
      feedback: [{ id: 'observation', source: 'evidence', verdict: 'observed', evidence: 'Static observation.' }],
    };
    await expect(ctx!.memoryLearning.importEpisodes([untrusted])).resolves.toBe(1);
    expect(model.calls).toHaveLength(1);
  });
  it('trusts duplicate curation only for the deterministic matching entry', async () => {
    const model = await setup();
    const snapshot = ctx!.methodMemory.snapshot();
    const existing = snapshot.entries[0];
    const secondFinding = {
      lesson: 'A separate lesson that the curator will ignore.',
      evidence: 'human correction',
      category: existing.category,
      languages: existing.languages,
      conditions: existing.conditions,
      steps: ['Check a separate condition.'],
      requiredEvidence: ['Changed condition'],
      falsePositives: ['Condition is unchanged'],
      relatedIds: [],
    };
    ctx!.methodMemory.recordEpisode({
      ...episode(snapshot.version, [
        { id: 'label:duplicate', source: 'label', comparison: 'exact_match', prediction: 'x', reference: 'x', label: 'correct', evidence: 'Compared.' },
      ]),
    });
    model.responses.push(
      JSON.stringify({
        lessons: [
          {
            lesson: 'Same normalized rule.',
            evidence: 'human correction',
            category: existing.category,
            languages: existing.languages,
            conditions: existing.conditions,
            steps: existing.steps,
            requiredEvidence: existing.requiredEvidence,
            falsePositives: existing.falsePositives,
            relatedIds: [],
          },
          secondFinding,
        ],
      }),
      JSON.stringify({
        decisions: [
          { index: 0, action: 'duplicate', existingId: 'wrong-id', reason: 'bad model ID' },
          { index: 0, action: 'duplicate', existingId: existing.id, reason: 'same rule' },
          { index: 0, action: 'add', reason: 'still a duplicate' },
          { index: 1, action: 'ignore', reason: 'unsupported' },
        ],
      })
    );
    const proposal = await ctx!.memoryLearning.learn(ctx!.methodMemory.episodes()[0]);
    expect(proposal?.delta.operations).toHaveLength(1);
    ctx!.memoryLearning.applyProposal(proposal!.id);
    const updated = ctx!.methodMemory.snapshot().entries.find((item) => item.id === existing.id);
    expect(updated?.provenance).toContain('episode:episode-one');
    expect(ctx!.methodMemory.snapshot().entries).toHaveLength(snapshot.entries.length);
  });
  it('uses a correctness label to create a pending, unapplied proposal', async () => {
    const model = await setup();
    const snapshot = ctx!.methodMemory.snapshot();
    ctx!.methodMemory.recordEpisode({
      ...episode(snapshot.version),
      files: [
        {
          path: 'src/a.ts',
          injected: [],
          candidates: [{ id: 'finding-1' } as never],
          retained: [],
          errors: [],
        },
      ],
    });
    model.responses.push(
      JSON.stringify({
        lessons: [
          {
            lesson: 'Check the caller-visible error path.',
            evidence: 'Reviewer correction',
            category: 'Code Defect',
            languages: ['TypeScript'],
            conditions: {},
            steps: ['Trace the error to its caller.'],
            requiredEvidence: ['Changed error path'],
            falsePositives: ['Caller already handles the error.'],
            relatedIds: [],
          },
        ],
      }),
      JSON.stringify({ decisions: [{ index: 0, action: 'add', reason: 'Explicit correction' }] })
    );
    const proposal = await ctx!.memoryLearning.addLabeledFeedback('episode-one', {
      id: 'label:1',
      findingId: 'finding-1',
      comparison: 'dataset_label', label: 'incorrect',
      prediction: 'The caller does not handle errors.', reference: 'The caller handles errors.',
      evidence: 'The warning missed the caller handling the error.',
    });
    expect(model.calls).toHaveLength(2);
    expect(proposal?.status).toBe('pending');
    expect(ctx!.methodMemory.snapshot().entries).toHaveLength(snapshot.entries.length);
    ctx!.memoryLearning.applyProposal(proposal!.id);
    expect(ctx!.methodMemory.snapshot().entries).toHaveLength(snapshot.entries.length + 1);
    expect(ctx!.methodMemory.proposals().find((item) => item.id === proposal!.id)?.status).toBe(
      'applied'
    );
  });
  it('does not reflect the same labeled answer twice', async () => {
    const model = await setup();
    const snapshot = ctx!.methodMemory.snapshot();
    ctx!.methodMemory.recordEpisode({
      ...episode(snapshot.version),
      files: [
        {
          path: 'src/a.ts',
          injected: [],
          candidates: [{ id: 'finding-1' } as never],
          retained: [],
          errors: [],
        },
      ],
    });
    model.responses.push(JSON.stringify({ lessons: [] }));
    const feedback = {
      id: 'label:once',
      findingId: 'finding-1',
      comparison: 'exact_match', prediction: 'a', reference: 'b',
      evidence: 'Reviewer correction',
    };
    await ctx!.memoryLearning.addLabeledFeedback('episode-one', feedback);
    await ctx!.memoryLearning.addLabeledFeedback('episode-one', feedback);
    expect(model.calls).toHaveLength(1);
    expect(ctx!.methodMemory.episodes()[0].feedback).toHaveLength(1);
  });
  it('does not assign method credit merely because the labeled answer is correct', async () => {
    const model = await setup();
    const snapshot = ctx!.methodMemory.snapshot();
    const entry = snapshot.entries[0];
    ctx!.methodMemory.recordEpisode({
      ...episode(snapshot.version),
      files: [
        {
          path: 'src/a.ts',
          injected: [{ id: entry.id, revision: entry.revision }],
          candidates: [],
          retained: [],
          errors: [],
        },
      ],
    });
    model.responses.push(JSON.stringify({ lessons: [] }));
    await ctx!.memoryLearning.addLabeledFeedback('episode-one', {
      id: 'label:entry',
      comparison: 'exact_match', prediction: 'x', reference: 'x',
    });
    const updated = ctx!.methodMemory.snapshot().entries.find((item) => item.id === entry.id);
    expect(updated?.helpful).toBe(0);
    expect(updated?.revision).toBe(entry.revision);
    expect(ctx!.methodMemory.episodes()[0].playbookVersion).toBe(ctx!.methodMemory.version);
  });
  it('rejects unknown proposals and records a valid rejection', async () => {
    await setup();
    const snapshot = ctx!.methodMemory.snapshot();
    expect(() => ctx!.memoryLearning.rejectProposal('missing')).toThrow(/unknown/i);
    ctx!.methodMemory.recordProposal({
      id: 'proposal:reject',
      episodeId: 'episode-one',
      status: 'pending',
      delta: {
        id: 'proposal:reject',
        baseVersion: snapshot.version,
        reason: 'test',
        operations: [],
      },
      createdAt: new Date().toISOString(),
      reflections: [],
    });
    ctx!.memoryLearning.rejectProposal('proposal:reject');
    expect(ctx!.methodMemory.proposals()[0].status).toBe('rejected');
    expect(() => ctx!.memoryLearning.rejectProposal('proposal:reject')).toThrow(/not pending/i);
  });
});
