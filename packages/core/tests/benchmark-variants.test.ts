import { describe, expect, it } from 'vitest';
import { DEFAULT_BENCHMARK_VARIANTS, parseBenchmarkVariant, canResumeBenchmark } from '../src/types/benchmark-variants.js';

describe('benchmark variant selection', () => {
  it('defaults to the three methodology-enabled review architectures', () => {
    expect(DEFAULT_BENCHMARK_VARIANTS).toEqual([
      'specialized',
      'single-model',
      'four-generic-calls',
    ]);
  });

  it('rejects removed no-method arms with an explicit migration message', () => {
    for (const variant of [
      'specialized-no-method',
      'single-model-no-method',
      'four-generic-calls-no-method',
    ]) {
      expect(() => parseBenchmarkVariant(variant)).toThrow(
        `${variant} 已移除。可选值: all、specialized、single-model、four-generic-calls`
      );
    }
  });

  it('rejects unknown values and accepts every supported arm', () => {
    expect(() => parseBenchmarkVariant('unknown')).toThrow('无效的实验臂');
    expect(parseBenchmarkVariant('specialized')).toBe('specialized');
    expect(parseBenchmarkVariant('single-model')).toBe('single-model');
    expect(parseBenchmarkVariant('four-generic-calls')).toBe('four-generic-calls');
  });

  it('only resumes the current methodology-only experiment identity', () => {
    expect(canResumeBenchmark(undefined)).toBe(false);
    expect(canResumeBenchmark(null)).toBe(false);
    expect(canResumeBenchmark({ version: 1 })).toBe(false);
    expect(canResumeBenchmark({ version: 2 })).toBe(true);
  });
});
