## [0.3.19] - 2026-12-25

- perf(search): bound lexical maintenance work
- docs: clarify temporary validation and test fixture layout
- Improve lexical maintenance search availability and legacy shard advisories
- Cover queued edits and searchable snapshots during lexical maintenance
- perf(search): build compact artifacts in lightweight worker
- perf(search): persist compact artifacts in worker
- fix(search): preserve overlay evidence and publish folds with worker
- perf(search): page GC keys and reuse resident evidence roots
- docs: simplify agent guidance
- feat: integrate overlay routing lifecycle GC and responsiveness
- fix(search): preserve GC sweep progress across root changes
- Show MyNotice through Obsidian global notice area

## [0.3.18] - 2026-11-24

- style: widen search settings modals
- feat: add Qwen3 embedding provider
- refactor: remove Gemini embedding provider

## [0.3.17] - 2026-11-21

- fix: require explicit versions for major and minor releases
- docs: remove obsolete coverage subitems todo
- chore: organize Jest config files
- Fix index rebuild and preserve file changes during refresh

## [0.3.16] - 2026-11-19

- fix: correct feature request template spelling

## [0.3.15] - 2026-11-07

- fix: reset persisted indexes on full rebuild

## [0.3.13] - 2026-10-12

- feat: refine in-file floating search window

## [0.3.12] - 2026-10-11

- fix: prevent rename races from dropping indexed files

## [0.3.11] - 2026-09-08

- fix: approve pnpm dependency build scripts
- fix: make pnpm workspace config compatible
- fix: prevent lexical indexing stalls during editing

## [0.3.10] - 2026-08-10

- fix: skip non-indexable file reads

## [0.3.9] - 2026-08-03

- ci: install dependencies after selecting node
- ci: preserve test output on failure
- test: use lexical comparator in Han ranking regression
- test: log Han ranking profile on CI failure
- test: avoid locale-dependent Han tie assertion
- fix: keep large vault indexing responsive

## [0.3.8] - 2026-08-02

- fix: guard browser storage detection in node tests

## [0.3.7] - 2026-08-02

- chore: align release baseline and CI runner

## [0.2.25] - 2026-08-02

- chore: refine search docs and release workflow
- Improve fuzzy prefix rescue
- Clean stale bundle analysis on regular build
- Tune hybrid HNSW recall path
- Fix strict hybrid indexing failure handling
- Improve hybrid embedding recovery checks
- Add hybrid OpenAI provider support
- Add provider-aware embedding queue
- Improve hybrid repair and rerank flow
- Tune OpenAI rerank prompt scoring
- Tune hybrid rerank and recent list behavior
- Update hybrid embedding and rerank flow
- Tighten singleton Han visibility gate
- Harden lexical recovery and update hybrid rerank
- Harden lexical rename commits
- Harden lexical startup recovery commits
- fix: harden lexical index recovery

## [0.2.24] - 2026-03-17

- 优化了一些细节

## [0.2.23] - 2026-03-17

- fix: 部分库新tab无法跳转
- fix: git CRLF 警告

## [0.2.22] - 2026-03-17

- fix: 有时打开新 tab 不跳转

## [0.2.21] - 2026-03-17

- ci: changelog 信息放入 release 页面

## [0.2.20] - 2026-03-17

- feat: auto release
- Update README.md
