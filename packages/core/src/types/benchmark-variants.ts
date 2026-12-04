export type BenchmarkVariant = 'specialized' | 'single-model' | 'four-generic-calls';

export const BENCHMARK_RESUME_VERSION = 2;

/** Historical reports remain readable, but their calls must not enter a new experiment. */
export function canResumeBenchmark(identity: unknown): boolean {
  return typeof identity === 'object' && identity !== null &&
    'version' in identity && identity.version === BENCHMARK_RESUME_VERSION;
}

export const DEFAULT_BENCHMARK_VARIANTS: readonly BenchmarkVariant[] = [
  'specialized',
  'single-model',
  'four-generic-calls',
];

const SUPPORTED_VARIANTS = new Set<BenchmarkVariant>(DEFAULT_BENCHMARK_VARIANTS);
const REMOVED_VARIANTS = new Set([
  'specialized-no-method',
  'single-model-no-method',
  'four-generic-calls-no-method',
]);

export function parseBenchmarkVariant(value: string): BenchmarkVariant | 'all' {
  if (value === 'all') return value;
  if (REMOVED_VARIANTS.has(value)) {
    throw new Error(`${value} 已移除。可选值: all、specialized、single-model、four-generic-calls`);
  }
  if (SUPPORTED_VARIANTS.has(value as BenchmarkVariant)) return value as BenchmarkVariant;
  throw new Error(`无效的实验臂: ${value}。可选值: all、specialized、single-model、four-generic-calls`);
}
