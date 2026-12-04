import { METHOD_CATALOG_VERSION, REVIEW_METHODS } from '../method-memory/catalog.v1.js';
import type { Playbook } from './types.js';

export function seedPlaybook(): Playbook {
  const createdAt = '2026-11-12T00:00:00.000Z';
  return {
    schemaVersion: 1,
    version: METHOD_CATALOG_VERSION,
    createdAt,
    entries: REVIEW_METHODS.map((method) => ({
      ...structuredClone(method),
      revision: 1,
      kind: 'strategy',
      status: 'active',
      createdAt,
      updatedAt: createdAt,
      provenance: [method.source.url],
      helpful: 0,
      harmful: 0,
      feedbackIds: [],
      relations: [],
    })),
  };
}
