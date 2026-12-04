import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from 'cordis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { acquireRunLock, assertResumeIdentity, prioritizeFailedPrs, BenchmarkCheckpoint } from '../src/plugins/services/benchmark-checkpoint.js';
import { LLMService } from '../src/plugins/services/llm.js';
import * as fs from 'node:fs';
import { atomicJson } from '../src/plugins/services/benchmark-checkpoint.js';

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

describe('benchmark durable checkpoints', () => {
  const directories: string[] = [];
  const contexts: Context[] = [];
  const directory = () => { const value = mkdtempSync(join(tmpdir(), 'cordis-resume-')); directories.push(value); return value; };
  afterEach(async () => {
    for (const ctx of contexts.splice(0)) await ctx.stop();
    for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
    vi.unstubAllGlobals(); vi.unstubAllEnvs();
    vi.mocked(fs.renameSync).mockClear();
  });
  const identity = { model: 'test', temperature: 0.2, commit: 'abc', references: 'hash' };
  it('runs every previous failure before untouched PRs without changing order inside either group', () => {
    const prs = ['done', 'new-early', 'failed-review', 'new-middle', 'failed-judge'].map((githubPrUrl) => ({ githubPrUrl }));
    const ordered = prioritizeFailedPrs(prs, new Set(['failed-review', 'failed-judge']));
    expect(ordered.map((pr) => pr.githubPrUrl)).toEqual(['failed-review', 'failed-judge', 'done', 'new-early', 'new-middle']);
    expect(new Set(ordered).size).toBe(prs.length);
  });
  it('retries Windows file sharing conflicts without truncating the last good report', () => {
    const path = join(directory(), 'report.json');
    atomicJson(path, { completed: 1 });
    vi.mocked(fs.renameSync).mockImplementationOnce(() => { throw Object.assign(new Error('sharing violation'), { code: 'EPERM' }); });
    atomicJson(path, { completed: 2 });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ completed: 2 });
    expect(fs.renameSync).toHaveBeenCalledTimes(3);
    for (let index = 0; index < 13; index++) vi.mocked(fs.renameSync).mockImplementationOnce(() => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
    expect(() => atomicJson(path, { completed: 3 })).toThrow('busy');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ completed: 2 });
    expect(readdirSync(join(path, '..')).filter((file) => file.endsWith('.tmp'))).toEqual([]);
  });
  const service = async (path: string) => {
    const ctx = new Context(); contexts.push(ctx);
    ctx.plugin(LLMService, { baseURL: 'https://checkpoint.invalid', apiKey: 'secret-never-persist', model: 'test', transientRetryMaxAttempts: 0 });
    await ctx.start(); ctx.llm.enableCheckpoint(path, identity); return ctx;
  };

  it('resumes completed responses after interruption without repeating HTTP, isolating arms and PRs', async () => {
    const path = directory();
    let interrupted = true;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation((_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
      if (interrupted && body.messages[0]?.content === 'file-b') throw new Error('simulated interruption');
      return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: '{"findings":[]}' } }], model: 'test', usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } })));
    });
    vi.stubGlobal('fetch', fetchMock);
    const first = await service(path);
    await first.llm.withCheckpointScope('pr1:arm1', () => first.llm.askDetailed('file-a'));
    await expect(first.llm.withCheckpointScope('pr1:arm1', () => first.llm.askDetailed('file-b'))).rejects.toThrow('simulated interruption');
    await first.stop(); interrupted = false;
    const second = await service(path);
    await second.llm.withCheckpointScope('pr1:arm1', () => second.llm.askDetailed('file-a'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await second.llm.withCheckpointScope('pr1:arm1', () => second.llm.askDetailed('file-b'));
    await second.llm.withCheckpointScope('pr1:arm2', () => second.llm.askDetailed('file-a'));
    await second.llm.withCheckpointScope('pr2:arm1', () => second.llm.askDetailed('file-a'));
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(second.llm.checkpointStatus).toEqual({ replayedCalls: 1, savedCalls: 3 });
    for (const file of readdirSync(path)) {
      const content = readFileSync(join(path, file), 'utf8');
      expect(content).not.toContain('secret-never-persist');
      expect(content).not.toContain('file-a');
    }
  });

  it('does not reuse empty, truncated or malformed JSON responses', async () => {
    for (const response of [{ content: '', finish_reason: 'stop' }, { content: '{"findings":[]}', finish_reason: 'length' }, { content: '{broken', finish_reason: 'stop' }]) {
      const path = directory();
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(() =>
        Promise.resolve(new Response(JSON.stringify({ choices: [{ finish_reason: response.finish_reason, message: { content: response.content } }], model: 'test' })))
      );
      vi.stubGlobal('fetch', fetchMock);
      const first = await service(path);
      await first.llm.withCheckpointScope('arm', () => first.llm.askDetailed('input', undefined, { responseFormat: { type: 'json_object' } }));
      await first.stop();
      const second = await service(path);
      await second.llm.withCheckpointScope('arm', () => second.llm.askDetailed('input', undefined, { responseFormat: { type: 'json_object' } }));
      expect(fetchMock).toHaveBeenCalledTimes(2);
    }
  });

  it('reuses verified successful calls after an explicitly recorded budget upgrade', async () => {
    const path = directory();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"findings":[]}' } }], model: 'test' })))
    );
    vi.stubGlobal('fetch', fetchMock);
    const first = await service(path);
    await first.llm.withCheckpointScope('pr:arm', () => first.llm.askDetailed('same input', undefined, { maxTokens: 3000 }));
    await first.stop();
    const second = await service(path);
    second.llm.enableCheckpoint(path, identity, [3000]);
    await second.llm.withCheckpointScope('pr:arm', () => second.llm.askDetailed('same input', undefined, { maxTokens: 131072 }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second.llm.checkpointStatus.replayedCalls).toBe(1);
    await second.llm.withCheckpointScope('pr:arm', () => second.llm.askDetailed('different input', undefined, { maxTokens: 131072 }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({ max_tokens: 131072 });
  });

  it('rejects mismatched settings and excludes a second writer', () => {
    const path = directory();
    const first = new BenchmarkCheckpoint(path, identity);
    first.write(first.resultKey('pr:arm'), { findings: [], success: true });
    const restored = new BenchmarkCheckpoint(path, identity);
    expect(restored.read(restored.resultKey('pr:arm'))).toEqual({ findings: [], success: true });
    expect(() => new BenchmarkCheckpoint(path, { ...identity, model: 'different' })).toThrow('不一致');
    expect(() => assertResumeIdentity(identity, { ...identity, commit: 'changed' })).toThrow('不一致');
    const release = acquireRunLock(join(path, 'run.json'));
    expect(() => acquireRunLock(join(path, 'run.json'))).toThrow('仍在执行');
    release();
    acquireRunLock(join(path, 'run.json'))();
  });
});
