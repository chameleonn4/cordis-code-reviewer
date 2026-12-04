import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BenchmarkRunControl, requestRunControl } from '../src/plugins/services/benchmark-control.js';
import { reviewWithProgress } from '../src/plugins/services/review-progress.js';

describe('benchmark pause control', () => {
  let directory: string;
  let control: BenchmarkRunControl | undefined;
  afterEach(async () => { control?.dispose(); if (directory) await rm(directory, { recursive: true, force: true }); });

  it('stops scheduling files and resumes the same work without modifying the report', async () => {
    directory = await mkdtemp(join(tmpdir(), 'cordis-control-'));
    const path = join(directory, 'run.json');
    await writeFile(path, '{"completedPrCount":1}');
    requestRunControl(path, 'pause');
    const apply = vi.fn();
    control = new BenchmarkRunControl(path, apply);
    const reviewed: string[] = [];
    const pending = reviewWithProgress(['a', 'b'], (file) => file, (file) => {
      reviewed.push(file); return Promise.resolve(false);
    }, (failed) => failed, { concurrency: 20, waitForResume: () => control!.waitForResume() });
    expect(apply).toHaveBeenCalledWith(true);
    expect(reviewed).toEqual([]);
    requestRunControl(path, 'resume');
    await expect(pending).resolves.toEqual([false, false]);
    expect(reviewed).toEqual(['a', 'b']);
    expect(apply).toHaveBeenLastCalledWith(false);
    expect(await readFile(path, 'utf8')).toBe('{"completedPrCount":1}');
  });

  it('retains the pause when a control file is temporarily unreadable', async () => {
    directory = await mkdtemp(join(tmpdir(), 'cordis-control-invalid-'));
    const path = join(directory, 'run.json');
    requestRunControl(path, 'pause');
    const errors = vi.fn();
    control = new BenchmarkRunControl(path, () => {}, errors);
    await writeFile(`${path}.control`, '{broken');
    await vi.waitFor(() => expect(errors).toHaveBeenCalled(), { timeout: 1000 });
    expect(control.paused).toBe(true);
    requestRunControl(path, 'resume');
    await vi.waitFor(() => expect(control!.paused).toBe(false));
  });
});
