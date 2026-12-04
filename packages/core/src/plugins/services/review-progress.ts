export interface FileReviewProgress {
  totalFiles: number;
  completedFiles: number;
  failedFiles: number;
  activeFiles: string[];
}

export interface FileReviewOptions {
  concurrency?: number;
  waitForResume?: () => Promise<void>;
  onProgress?: (progress: FileReviewProgress) => void;
}

/** Bound work in flight and preserve diff order in the returned results. */
export async function reviewWithProgress<T, R>(
  items: T[],
  pathOf: (item: T) => string,
  review: (item: T) => Promise<R>,
  failed: (result: R) => boolean,
  options: FileReviewOptions,
): Promise<R[]> {
  const concurrency = options.concurrency ?? 1;
  if (!Number.isInteger(concurrency) || concurrency < 1)
    throw new Error('File review concurrency must be a positive integer');
  const results = new Array<R>(items.length);
  const active = new Map<number, string>();
  let next = 0, completedFiles = 0, failedFiles = 0;
  const publish = () => options.onProgress?.({
    totalFiles: items.length, completedFiles, failedFiles, activeFiles: [...active.values()],
  });
  publish();
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      if (options.waitForResume) await options.waitForResume();
      if (next >= items.length) break;
      const index = next++;
      active.set(index, pathOf(items[index]));
      publish();
      try {
        results[index] = await review(items[index]);
        if (failed(results[index])) failedFiles++;
      } finally {
        active.delete(index);
        completedFiles++;
        publish();
      }
    }
  }));
  return results;
}
