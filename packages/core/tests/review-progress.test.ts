import { describe, expect, it } from 'vitest';
import { reviewWithProgress, type FileReviewProgress } from '../src/plugins/services/review-progress.js';

describe('file review progress', () => {
  it('bounds concurrency, tracks active files and failures, and keeps diff order', async () => {
    const events: FileReviewProgress[] = [];
    const releases: Array<() => void> = [];
    const running = reviewWithProgress(['a', 'b', 'c'], (path) => path,
      (path) => new Promise<string>((resolve) => releases.push(() => resolve(path))),
      (path) => path === 'b', { concurrency: 2, onProgress: (event) => events.push(event) });
    expect(events.at(-1)?.activeFiles).toEqual(['a', 'b']);
    releases[1]();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events.at(-1)).toMatchObject({ completedFiles: 1, failedFiles: 1, activeFiles: ['a', 'c'] });
    releases[2](); releases[0]();
    expect(await running).toEqual(['a', 'b', 'c']);
    expect(events.at(-1)).toEqual({ totalFiles: 3, completedFiles: 3, failedFiles: 1, activeFiles: [] });
    expect(Math.max(...events.map((event) => event.activeFiles.length))).toBe(2);
  });
});
