import { Context } from 'cordis';
import { HarnessRegistryService } from '../../src/plugins/harness/harness-registry.js';
import { HarnessLifecycleService } from '../../src/plugins/harness/harness-lifecycle.js';
import { HarnessRuntimeService } from '../../src/plugins/harness/harness-runtime.js';
import * as ContextPolicies from '../../src/plugins/harness/context-policies.js';
import { ContextProvider } from '../../src/plugins/services/context-provider.js';
import type { HarnessConfig } from '../../src/types/harness.js';

export function installHarness(ctx: Context, config: HarnessConfig = {}): void {
  ctx.plugin(HarnessRegistryService);
  ctx.plugin(HarnessLifecycleService);
  ctx.plugin(ContextPolicies);
  ctx.plugin(HarnessRuntimeService, {
    spec: {
      schemaVersion: 1,
      id: 'test',
      context: { id: 'file', version: '1.0.0', config },
    },
  });
  ctx.plugin(ContextProvider);
}
