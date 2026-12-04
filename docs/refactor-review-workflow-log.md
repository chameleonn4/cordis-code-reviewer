# Review workflow refactor — 2026-11-11

## Scope

- Follow ub-mode: failing behavioral tests, implementation, quality checks.
- Preserve pre-existing uncommitted changes; avoid staging unrelated work.
- Fixed per-file gates: structure → evidence → scope → confidence/deduplication/ranking.
- Semantic counterexample/reachability checks are explicitly `not-run`; no new model calls.

## Actions and reasons

1. Read the Windows tooling reference and inspected source, tests, plugin registration, Git status and remotes. No applicable AGENTS.md was found.
2. Corrected relay escaping and test working directory; unsuccessful attempts made no source changes.
3. Added workflow behavior tests and observed the expected missing-module failure.
4. Added typed decisions, pure verification gates and Cordis services. Required evidence to match its declared line range.
5. Added traced aggregation, preserving aggregate() and existing ranking/deduplication rules. Fixed a trailing comma caught by the parser. Workflow/aggregator/context tests passed: 23 tests.
6. Added PR/baseline integration tests; observed missing diagnostics, then integrated the workflow and retained direct Agent validation. The integration tests passed: 10 tests.
7. Added per-call candidates and diagnostics, Loader entries and exports. Typecheck and build passed.
8. Added boundary, version, gate-order and multiline evidence tests before full verification.

Verification results and subsequent actions follow below.

9. Registered workflow dependencies in test fixtures, the demo and Loader smoke fixtures. Full core suite passed: 141 tests; workspace typecheck/build also passed. One added test initially expected invalid-line instead of invalid-range; corrected the assertion without changing behavior.
10. Added terminal-decision, input-preservation, confidence-boundary and ordering tests. CRAP exposed the old comparator at complexity 10; represented its existing precedence as a comparison list, reducing complexity to 5. A test incorrectly expected severity before category; corrected it to the documented existing order.
11. Coverage was not generated when that ordering assertion failed; rejected the resulting no-coverage metrics and reran coverage successfully before continuing.
12. Added a Windows mutation runner. Its first baseline failed because it assumed Vitest lived in root node_modules; changed it to resolve the installed package. Verified the baseline before running mutation.
13. Mutation first reported 44 killed / 3 surviving of 47 sites. Added a real range-scope regression distinguishing a changed start line from a changed end line. Two equivalent fallback operators belonged to structure and evidence; removed those fallbacks in favor of explicit branches and a code-string boundary check.
14. Mutation rerun: 46 killed, 0 surviving, 0 uncovered in evidence-verifier.ts and review-workflow.ts. This is a scoped tool result, not a whole-project mutation score.
15. Added workflow reference documentation and linked it from the current architecture. Documented Candidate/schema boundaries, legacy confidence, empty changedLines, correct Git side, primary-vs-supporting evidence, deterministic deduplication, and unimplemented semantic verification.
16. Added missing-plugin lifecycle coverage: a workflow cannot become available without its verifier dependency.
17. Final workspace build and full suite passed: 27 test files, 148 tests. Verified direct Agent calls retain four parsed candidates while exposing only the one evidence-valid finding in the corresponding regression test.
18. Scoped ESLint passed. CRAP for the verifier, workflow and aggregator passed strictly below 10; maximum 9.0609. Dryer at similarity threshold 0.8 found no duplicate candidates among those three domain files.
19. Copied scoped LCOV, CRAP, dryer and mutation reports to reports/review-workflow-2026-11-11. Mutation workers had no remaining entries; no worktree was created or removed.
20. Kept Git staging unchanged. Existing changes across source, configuration and tests predate this task; a self-contained commit cannot include the new workflow without those dependencies. No commit or push was made, following ub-mode's rule that uncommitted work waits for a decision.
21. Final core typecheck passed again. ESLint on the touched integration sources had zero errors and two existing no-explicit-any warnings (AgentConfig.options and AgentManager statistics typing); these unrelated declarations were left intact. Scoped diff whitespace check passed.

## Verification scope

- Full workspace build, core typecheck, and 148 tests: passed.
- New verifier + workflow: 46 mutation sites killed, none surviving/uncovered; incremental tool includes previously killed unchanged sites.
- CRAP and dryer: evidence-verifier.ts, review-workflow.ts and review-aggregator.ts only; this is not a claim that all pre-existing project functions pass those gates.
- No paid model calls, benchmark runs, remote writes, commits, or pushes were performed.
