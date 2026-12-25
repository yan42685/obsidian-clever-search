# AGENTS

## Design and plan completion

- When a stage or phase goal in an active design document is fully achieved, update its implementation-status or progress section in the same workstream before closing the task or making the final commit. For `coverage-lexical`, this includes the active design docs under `benchmarks/design/`. Record completed milestones in the document; do not rely on memory.
- For plan-mode tasks and user-provided implementation plans, check at task end that every planned item is 100% complete. Explicitly report any deferred, blocked, or partially completed item in the final status.

## Validation artifacts and tests

- Put dated temporary validation runs, generated reports, logs, snapshots, and benchmark output in the project-root `tmp/`. These are local artifacts and are not committed by default.
- Keep `tests/` for maintained regression tests and the smallest necessary fixtures. Tests must run from a clean checkout using tracked files only and must not depend on dated `tmp/` artifacts.
- Name maintained test directories by behavior or component, without run dates. Keep fixed fixtures small and tracked under non-dated `tests/` paths; put temporary benchmark corpora, generated baselines, and run-specific snapshots in `tmp/`.
- Scope ignore rules to `tmp/` or specific generated artifact patterns; do not ignore all JSON files or the entire `tests/` tree.
