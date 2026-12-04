import type { Context } from 'cordis';
import {
  DiffOnlyPolicy,
  FilePolicy,
  RelatedFilePolicy,
  EvidenceFirstPolicy,
} from '../../context/policies.js';
import type {} from './harness-registry.js';
import type {} from '../services/git.js';

export const inject = ['git', 'harnessRegistry'];
/** Each policy has its own registry identity and task lease. */
export function apply(ctx: Context): void {
  const policies = [
    new DiffOnlyPolicy(),
    new FilePolicy(),
    new RelatedFilePolicy(ctx.git),
    new EvidenceFirstPolicy(ctx.git),
  ];
  for (const policy of policies) ctx.effect(() => ctx.harnessRegistry.register(policy));
}
