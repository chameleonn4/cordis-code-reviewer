import { FindingCategory } from '../types/index.js';

export interface ReviewMethod {
  id: string;
  category: FindingCategory;
  languages: string[];
  conditions: {
    changedCodeAny?: string[];
    pathAny?: string[];
    changedFilesAny?: string[];
  };
  steps: string[];
  requiredEvidence: string[];
  falsePositives: string[];
  source: { title: string; url: string };
  version: string;
}

export const METHOD_CATALOG_VERSION = '1.0.0';

/** Curated review procedures. Entries are read-only at runtime. */
export const REVIEW_METHODS: readonly ReviewMethod[] = [
  {
    id: 'defect.boundary-and-invariants.v1',
    category: FindingCategory.CODE_DEFECT,
    languages: ['*'],
    conditions: {},
    steps: [
      'Identify the changed operation and its preconditions.',
      'Trace boundary values, empty or singleton collections, and state transitions through the changed path.',
      'Report only a concrete behavior that contradicts an invariant or caller contract.',
    ],
    requiredEvidence: ['Changed expression or branch', 'Relevant invariant, input condition, or caller behavior'],
    falsePositives: ['A theoretical edge case ruled out by validation or a documented precondition'],
    source: { title: 'Code Review Developer Guide: Correctness', url: 'https://google.github.io/eng-practices/review/reviewer/looking-for.html' },
    version: '1.0.0',
  },
  {
    id: 'defect.error-propagation.v1',
    category: FindingCategory.CODE_DEFECT,
    languages: ['*'],
    conditions: { changedCodeAny: ['catch', 'except', 'recover', 'error', 'result'] },
    steps: [
      'Trace the changed failure path from the operation to its caller.',
      'Check whether errors are swallowed, misclassified, or leave partial state.',
      'Report only when the caller can observe incorrect success or corrupted state.',
    ],
    requiredEvidence: ['Changed error handling', 'Observable caller impact'],
    falsePositives: ['Intentional best-effort handling where failure is recorded or the operation is explicitly optional'],
    source: { title: 'Code Review Developer Guide: Bugs', url: 'https://google.github.io/eng-practices/review/reviewer/looking-for.html' },
    version: '1.0.0',
  },
  {
    id: 'security.untrusted-data-to-sink.v1',
    category: FindingCategory.SECURITY_VULNERABILITY,
    languages: ['*'],
    conditions: { changedCodeAny: ['query', 'execute', 'html', 'innerhtml', 'exec', 'spawn', 'url', 'path', 'deserialize', 'parse'] },
    steps: [
      'Identify attacker-controlled or externally supplied data in the changed path.',
      'Trace whether it reaches a sensitive sink without context-appropriate validation or encoding.',
      'Check reachability and existing safeguards visible in the provided context.',
      'Report the exploit condition and impact, not just use of a sensitive API.',
    ],
    requiredEvidence: ['Source or trust boundary', 'Sensitive sink', 'Missing or bypassed mitigation'],
    falsePositives: ['Data is constant or validated upstream with a visible invariant', 'The sink uses parameterization or context-safe encoding'],
    source: { title: 'OWASP Top 10: Injection', url: 'https://owasp.org/Top10/A03_2021-Injection/' },
    version: '1.0.0',
  },
  {
    id: 'security.authorization-at-object-boundary.v1',
    category: FindingCategory.SECURITY_VULNERABILITY,
    languages: ['*'],
    conditions: {
      changedCodeAny: ['user', 'owner', 'tenant', 'account', 'permission', 'authorize', 'resource', 'id'],
      changedFilesAny: ['auth', 'permission', 'tenant', 'middleware', 'route'],
    },
    steps: [
      'Identify the protected object and the identity or tenant requesting access.',
      'Trace authorization at the object boundary, including changed lookup and mutation paths.',
      'Report only a reachable cross-user or cross-tenant access that lacks an effective check.',
    ],
    requiredEvidence: ['Object selection or mutation', 'Identity boundary', 'Missing or ineffective authorization'],
    falsePositives: ['Authorization is enforced at a visible caller or middleware boundary and cannot be bypassed through this path'],
    source: { title: 'OWASP API Security: Broken Object Level Authorization', url: 'https://owasp.org/API-Security/editions/2023/en/0xa1-broken-object-level-authorization/' },
    version: '1.0.0',
  },
  {
    id: 'maintainability.contract-and-cohesion.v1',
    category: FindingCategory.MAINTAINABILITY_READABILITY,
    languages: ['*'],
    conditions: {},
    steps: [
      'Compare the changed interface or abstraction with its callers and existing contract.',
      'Check whether the change creates duplicated rules, hidden coupling, or a surprising behavior boundary.',
      'Report only a concrete maintenance risk that can cause misuse or repeated inconsistent fixes.',
    ],
    requiredEvidence: ['Changed contract or abstraction', 'Concrete caller or maintenance consequence'],
    falsePositives: ['Personal preference about naming, formatting, or abstraction without a concrete consequence'],
    source: { title: 'Code Review Developer Guide: Design', url: 'https://google.github.io/eng-practices/review/reviewer/looking-for.html' },
    version: '1.0.0',
  },
  {
    id: 'maintainability.control-flow.v1',
    category: FindingCategory.MAINTAINABILITY_READABILITY,
    languages: ['*'],
    conditions: { changedCodeAny: ['if', 'else', 'switch', 'match', 'for', 'while', 'return'] },
    steps: [
      'Trace the changed branches and identify the invariant that each branch must preserve.',
      'Look for duplicated or contradictory paths that make future changes likely to update only one case.',
      'Report only when the structure obscures a concrete invariant or creates a demonstrated divergence risk.',
    ],
    requiredEvidence: ['Changed control-flow branches', 'Specific inconsistent or easily diverging behavior'],
    falsePositives: ['Complexity that is intrinsic to the domain and remains locally understandable'],
    source: { title: 'Code Review Developer Guide: Readability', url: 'https://google.github.io/eng-practices/review/reviewer/looking-for.html' },
    version: '1.0.0',
  },
  {
    id: 'performance.repeated-work.v1',
    category: FindingCategory.PERFORMANCE,
    languages: ['*'],
    conditions: { changedCodeAny: ['for', 'while', 'map', 'filter', 'find', 'sort', 'parse', 'serialize', 'fetch', 'read'] },
    steps: [
      'Identify the repeated operation and the input size or request frequency.',
      'Estimate the added time or memory complexity and compare it with the previous path.',
      'Report only material work that scales with realistic input or request volume.',
    ],
    requiredEvidence: ['Repeated operation', 'Loop, request, or input scale', 'Plausible impact'],
    falsePositives: ['Small bounded inputs', 'One-time work outside a hot path', 'Micro-optimization without measurable cost'],
    source: { title: 'Code Review Developer Guide: Performance', url: 'https://google.github.io/eng-practices/review/reviewer/looking-for.html' },
    version: '1.0.0',
  },
  {
    id: 'performance.resource-lifecycle.v1',
    category: FindingCategory.PERFORMANCE,
    languages: ['*'],
    conditions: { changedCodeAny: ['open', 'close', 'dispose', 'release', 'stream', 'connection', 'thread', 'lock', 'cache'] },
    steps: [
      'Trace acquisition, use, and release of the changed resource across success and failure paths.',
      'Check whether repeated calls can retain resources or block unrelated work.',
      'Report a leak or contention issue only when the lifecycle path demonstrates it.',
    ],
    requiredEvidence: ['Resource acquisition', 'Missing release or blocking path', 'Repeated or long-lived impact'],
    falsePositives: ['Ownership is transferred to a documented lifecycle manager visible in context'],
    source: { title: 'Code Review Developer Guide: Performance', url: 'https://google.github.io/eng-practices/review/reviewer/looking-for.html' },
    version: '1.0.0',
  },
];
