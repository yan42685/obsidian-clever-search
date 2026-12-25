# Coverage Lexical V3 Memory-First Architecture

Date: 2026-04-14
Status: In Progress
Related:

- `coverage-lexical-real-term-coverage-ranking-v3.md`
- `coverage-lexical-binary-schema-draft.md`
- `coverage-lexical-startup-snapshot-anchor.md`

## Goal

Define the theoretical target architecture for a new
`coverage-lexical-v3/` subtree whose primary optimization target is:

- the smallest high-performance resident index that still supports:
  - V3 ranking worldview
  - future document add/update/delete consistency
  - binary snapshot restore
  - startup self-heal

This document is intentionally not about UI integration, runtime feature
compatibility, or incremental implementation cost. It defines the target shape
that later implementation phases should converge toward.

## Implementation Boundary

V3 is a parallel new subtree and should remain independently evolvable from the
active V2 path.

That means:

- V3 implementation files should live under `src/services/search/coverage-lexical-v3/`
- if a V2 helper or algorithm is worth reusing, copy and adapt it into the V3
  subtree instead of importing V2 runtime modules directly
- common repo-wide utilities may still be shared when they are not encoding V2
  ranking or indexing worldview

The goal is to let V3 iterate as a true successor architecture rather than as a
thin wrapper over V2 internals.

## Core Position

V3 should not be designed as:

- a mutable object graph with later binary persistence bolted on
- a query-time reconstruction system that derives its worldview from flat field
  postings on every request
- a pure one-shot in-memory experiment that later needs a second architecture
  for consistency and restore

V3 should instead be designed as:

> a minimal resident base index plus a small mutable overlay, where snapshot
> format closely mirrors the resident base, and startup heal repairs only the
> delta from current vault state

This gives one architectural center for:

- live search
- future consistency
- future persistence
- future restore
- future repair

## Design Principles

- resident memory is the primary optimization target
- snapshot bytes are secondary and should follow naturally from a binary-friendly
  resident layout
- exact-confirmed evidence is what final ranking trusts
- route-time approximations must stay separate from final packing evidence
- one query unit must resolve to one best realized family per candidate
- body locality must be block-native, not whole-document scan-native
- Han bigram must remain a Han backstop route only
- document-level consistency should be the smallest mutation unit
- query scratch state must stay out of the resident snapshot contract

## Top-Level Architecture

V3 should have four cooperating layers:

1. resident base
2. resident overlay
3. persisted snapshot
4. persisted journal plus startup heal

The intended relationship is:

- resident base is the main read-optimized engine
- resident overlay captures recent document mutations without rewriting the base
- snapshot persists the resident base in a restore-friendly binary layout
- journal captures document-level changes after the last snapshot
- startup heal restores the last clean base, then reapplies or rebuilds only the
  changed documents

## Resident Base

Resident base should be read-only once loaded.

It should contain only the minimum structures required for:

- routing candidates
- confirming exact evidence
- constructing V3 containers
- producing final packing comparisons

The base should be organized into these arenas.

### 1. Doc Arena

The doc arena is the central registry.

Each doc row should contain only:

- `docId`
- `pathStringId`
- `generation`
- `contentFingerprint`
- `identitySummaryOffset`
- `routeSummaryOffset`
- `headingSummaryOffset`
- `bodyBlockStart`
- `bodyBlockCount`

It should not keep:

- resident `bodyText`
- per-field JS collections
- repeated metadata strings
- query-time derived evidence

### 2. Family Lexicon Arena

This is the core lexical identity layer.

It must represent realized families rather than a loose term bag.

The family lexicon is responsible for:

- stable `familyId`
- prefix-expandable family lookup
- exact/prefix family identity
- script and family-class flags
- supporting one-query-unit-one-family decisions

The resident form should be numeric and binary-friendly:

- UTF-8 string arena
- offset and length tables
- family metadata arrays
- prefix range or trie index

This is where V3 avoids repeatedly rebuilding lexical identity from strings at
query time.

### 3. Metadata Container Arena

V3 should store metadata search structure by container tier, not by every
legacy field worldview.

Required resident tiers:

- `identity = basename + alias`
- `route = tag + folder`
- `heading`

The resident structure should support:

- `familyId -> identity doc postings`
- `familyId -> route doc postings`
- either:
  - `familyId -> heading doc postings`
  - or doc-local heading family summaries if that proves smaller overall

Fine-grained field corroboration inside a tier should remain thin:

- basename versus alias
- tag versus folder

This corroboration should not require a second heavyweight field-postings system.

### 4. Body Block Arena

Body evidence must be block-native.

The body block arena should be the resident source for:

- block boundaries
- doc-to-block ownership
- block summaries
- exact-tape offsets

Each block should have only minimal resident metadata:

- `blockId`
- `docId`
- `blockOrdinal`
- `familySummaryOffset`
- `tokenCount`
- `spanLength`
- `exactTapeOffset`
- `hanExactTapeOffset`

Block summaries exist to let V3 shortlist good body-window candidates before
opening exact tapes.

### 5. Exact Tape Arena

The exact tape arena is the final evidence source for body and Han exact
confirmation.

It should contain:

- body family exact tapes for Latin and mixed-script exact confirmation
- Han symbol exact tapes for Han exact confirmation

Exact tapes should be numeric and contiguous:

- no per-token objects
- no repeated strings
- no route-time statistics embedded into the tape

The tape is where V3 confirms final realized evidence before constructing
`BodyWindowContainer`.

### 6. Han Route Arena

Han bigram support belongs in its own route arena.

It must remain separate from:

- family lexicon
- main container construction
- final comparator evidence

The minimum resident Han route structures are:

- `metadataBigramDocPostings`
  - `bigramId -> doc postings`
- `bodyHanBlockPostings`
  - `bigramId -> blockId postings`
- hooks from block ids into Han exact tapes

Han bigrams should never become final primary ranking evidence.

Tier semantics such as `identity > route > heading` should remain in metadata
families, Han witness families, and final packing/completion. They do not need
to survive as separate resident Han metadata bigram posting tiers.

### 7. Metrics Arena

Resident memory accounting must be first-class from the start.

At minimum, V3 should report:

- `docArenaBytes`
- `stringArenaBytes`
- `familyLexiconBytes`
- `metadataContainerBytes`
- `headingBytes`
- `bodySummaryBytes`
- `bodyBlockBytes`
- `exactTapeBytes`
- `hanRouteBytes`
- `hanRouteMetadataHanPostingsBytes`
- `hanRouteBodyHanPostingsBytes`
- `hanRouteMetadataWitnessBytes`
- `hanRouteBodyWitnessBytes`
- `scaffoldBytes`
- `countBytes`
- `idPayloadBytes`
- `stringPayloadBytes`
- `overlayBytes`
- `auxiliaryBytes`
- `residentBytes`

This is required to judge whether the architecture is genuinely converging
toward the target resident size.

## Resident Overlay

The resident overlay is the mutation layer.

It exists so that add/update/delete operations do not require rewriting the
entire resident base on every change.

The overlay should contain only document-level deltas:

- added documents
- updated documents
- deleted-document tombstones
- delta family lexicon entries
- delta metadata postings
- delta body blocks
- delta exact tapes
- delta Han route postings

Query-time lookup should read:

- base first
- overlay second
- tombstones as masks over base and older overlay state

The overlay is allowed to be less compact than the base, but only within a
bounded size budget. Once it grows too large, the system should compact it into
a new base snapshot.

## Mutation Model

Document consistency should use document-level replacement, not smaller mutable
units.

### Add

When a new document is indexed, V3 should build the full minimal document unit:

- metadata container entries
- heading summary
- body blocks
- exact tapes
- Han route postings

Then write that unit into the overlay.

### Update

An update should be modeled as:

- tombstone old document version
- append new document version into overlay

The update unit is still the whole document.

This avoids partial in-place mutation of:

- block ownership
- route postings
- exact tapes
- family witnesses

### Delete

Delete should only write a tombstone into the overlay.

Physical removal should wait for compaction.

### Move Or Rename

Rename should still be treated as a document-level mutation, but later
implementations may optimize the unchanged body portion internally.

The architecture should not depend on that optimization to remain correct.

## Persisted Snapshot

The persisted snapshot should mirror the resident base closely.

It should persist:

- doc arena
- string arena
- family lexicon arena
- metadata container arena
- body block arena
- exact tape arena
- Han route arena
- snapshot metadata and checksums

It should not persist:

- query scratch state
- query-time ranking candidates
- temporary gate scores
- exact-confirmed windows for previous queries
- per-query realized-family choices

The snapshot should be the binary form of the resident base, not a second
semantic model.

## Persisted Journal

The journal should be document-level and minimal.

Each entry should be one of:

- `replace`
- `delete`
- `move`

Each journal entry should contain only what is necessary to rebuild the overlay
state for that document:

- path
- generation
- fingerprint
- timestamp
- binary payload for the rebuilt minimal document unit, or enough data to
  rebuild it deterministically

V3 should not depend on replaying a long, deeply semantic journal to become
searchable again.

The journal exists to bridge from the last snapshot to the current overlay, not
to become the primary index store forever.

## Startup Restore And Heal

Startup should work in three modes.

### 1. Clean Restore

If snapshot schema and vault fingerprint are compatible:

- restore resident base directly
- expose search immediately

### 2. Light Heal

If a compatible snapshot exists but only a small set of documents changed:

- restore resident base
- rebuild only changed documents into overlay
- expose search before full compaction

### 3. Hard Heal

If snapshot compatibility fails or drift is too large:

- discard snapshot
- rebuild a fresh base

The architecture must support all three without changing the resident data
model.

## Han Bigram Strategy Inside This Architecture

Han bigram remains a route system only.

It should be handled by these rules:

- derive bigrams only from Han backstop groups
- use metadata bigrams only for cheap doc routing
- use body bigrams only for cheap block routing
- confirm Han final evidence only through Han exact tapes
- do not store Han bigrams as final realized families
- do not let Han bigram gate signals survive into final packing comparison

To keep resident memory minimal:

- use numeric 32-bit bigram ids
- store `bigramId -> docId` or `bigramId -> blockId` postings only
- allow the resident base to union metadata-tier Han doc postings when the gate
  only needs candidate admission semantics
- do not keep resident bigram strings in the hot path
- do not keep both body doc-level and body block-level Han bigram postings
- do not keep a resident per-block bigram mirror after global block postings are
  built unless a separately justified hot query path requires it

## Query-Time Read Path

The theoretical query flow over this architecture is:

1. build query units and Han backstop groups
2. resolve candidate families from the family lexicon
3. collect metadata candidates from identity and route postings
4. collect Han metadata and body-block route candidates from the Han route
   arena
5. shortlist body blocks from block summaries
6. open exact tapes only for top candidate docs and blocks
7. construct:
  - `IdentityContainer`
  - `RouteContainer`
  - `BodyWindowContainer`
  - `HeadingCorroboration`
  - `FragmentationPenalty`
8. apply the V3 packing comparator

The critical boundary is:

- route structures narrow the work
- exact-confirmed structures decide the final ranking

## What Counts As "Necessary Information"

Necessary resident information means:

- enough to route candidates cheaply
- enough to confirm final exact evidence
- enough to assemble V3 containers
- enough to restore the base index without rebuilding semantics from raw vault
  text
- enough to heal a small changed-doc delta

It does not mean:

- preserving every intermediate build artifact
- preserving every query-time debug structure
- preserving duplicated mirrors of the same route information
- preserving route-time approximations after exact evidence exists

## Memory Targets

V3 should be judged by resident structure, not by V8 object-count intuition.

The two primary ratios should be:

- `residentBytes / indexedSurfaceUtf8Bytes`
- `residentBytes / rawMarkdownUtf8Bytes`

Where `indexedSurfaceUtf8Bytes` includes the surfaces V3 actually indexes:

- basename
- alias
- headings
- folder or tag-derived route text
- body text used for exact evidence construction

The desired theoretical direction is:

- resident base close to raw indexed surface size
- overlay bounded and much smaller than base in the common case
- snapshot closely tracking resident base instead of inventing a second bulky
  representation

## Explicit Rejections

V3 should not evolve toward:

- a mutable all-in-one object graph with no clean base/overlay split
- storing final ranking signals directly in the snapshot
- route-time Han bigram statistics as final ranking evidence
- separate incompatible resident and persisted schemas
- per-query reconstruction of container worldview from raw flat postings when a
  compact resident container-ready layout can exist instead
- whole-document body scanning as the default body locality strategy
- mutation logic whose smallest consistent unit is smaller than a document

## Intended Directory Shape

The target `coverage-lexical-v3/` subtree should eventually organize around
this architecture:

- `query/`
- `layout/`
- `segments/`
- `overlay/`
- `snapshot/`
- `journal/`
- `heal/`
- `recall/`
- `ranking/`
- `metrics/`
- `engine.ts`
- `index.ts`

The point of this split is to make the architecture explicit:

- `layout/` defines resident structures
- `segments/` defines immutable base pieces
- `overlay/` defines mutable delta semantics
- `snapshot/` defines binary persistence
- `journal/` defines replayable document mutations
- `heal/` defines restore and repair policy

## Open Questions

These do not change the architectural target, but remain open for later
implementation refinement:

- whether heading corroboration is cheaper as doc-local family sets or as
  tiered postings
- whether body exact tapes should store family ids directly or use a two-step
  local lexicon projection per block
- what overlay size threshold should trigger compaction
- whether journal entries should embed rebuilt binary document payloads or store
  a thinner rebuild recipe
- whether the final binary snapshot should store one monolithic base image or a
  sectioned segment set with per-section checksums

## Implementation Status

### 2026-08-02 Update: Windows CI Test Determinism

- The Node 20 Windows CI run now validates the same Jest suite used for local
  development instead of relying on a Linux-only runner.
- A CI-only ranking failure was traced to
  `han-prefix-recall.test.ts` sorting `EvidencePackingProfile` values by a
  nonexistent `finalScore` field. The test now uses the production
  `comparePackingProfiles` comparator, so its result no longer depends on
  candidate insertion order or the runner's locale.
- The temporary failure-log artifact step was removed after the failure was
  diagnosed.

Validation:

- Node 20.19.4 + pnpm 8.12.1 focused regression passes on Windows.

### Phase 1

Status: Completed on 2026-04-14

The following Phase 1 baseline is now implemented:

- `coverage-lexical-v3/` resident-base subtree exists with `query/`, `layout/`,
  `build/`, `metrics/`, `engine.ts`, and `index.ts`
- resident base skeleton is buildable from `IndexedDocument[]`
- bytes contract exists and reports:
  - `docArenaBytes`
  - `stringArenaBytes`
  - `familyLexiconBytes`
  - `metadataContainerBytes`
  - `headingBytes`
  - `bodyBlockBytes`
  - `exactTapeBytes`
  - `hanRouteBytes`
  - `auxiliaryBytes`
  - `residentBytes`
  - `indexedSurfaceUtf8Bytes`
  - `rawMarkdownUtf8Bytes`
  - `residentBytes / indexedSurfaceUtf8Bytes`
  - `residentBytes / rawMarkdownUtf8Bytes`
- Phase 1 tests cover empty, Latin, Han, and mixed metadata/body builder cases
- a V3 size-anchor test harness can build the automation corpus and print stable
  resident breakdown output
- Han route remains a resident shell only in this phase; no live Han route read
  path is active yet

Implementation note:

- V3 currently reuses proven V2 ideas only by local copy/adaptation inside the
  V3 subtree, preserving V3 implementation independence from active V2 runtime
  modules

### Phase 2

Status: Completed on 2026-04-14

The following Phase 2 baseline is now implemented:

- `recall/` exists and provides:
  - resident string and posting accessors
  - query-unit family lookup
  - metadata candidate recall
  - body block shortlist recall
- `ranking/` exists and provides:
  - V3 container types
  - V3 packing profile construction
  - late packing comparator
- `engine.ts` now exposes an experimental searchable V3 resident read path for:
  - query analysis
  - family lookup
  - metadata container recall
  - body block shortlist
  - exact tape confirmation
  - final packing comparator ordering
- this read path remains test and experimental only; V3 is still not the
  formal runtime backend

Validation completed for this phase:

- V3 comparator tests pass
- V3 engine smoke tests pass
- Phase 1 resident-base tests and size-anchor tests continue to pass

### Phase 3

Status: Completed on 2026-04-14

The following Phase 3 baseline is now implemented:

- resident `hanRoute` is no longer an empty shell
- V3 query analysis now emits `hanBackstopGroups`
- V3 build now materializes:
  - `metadataBigramPostingsByTier`
  - `bodyHanBlockPostings`
  - body Han exact-tape connection offsets
- V3 recall now uses Han bigram route data to:
  - collect metadata Han doc candidates
  - collect body Han block candidates
  - expose Han gate stats for route-only inspection
- V3 final realized evidence still comes only from confirmed metadata/body
  family text and exact-tape-backed body confirmation

Validation completed for this phase:

- Han route tests pass
- `hanRouteBytes` is now visible in the resident bytes contract
- Han route stats remain outside the final packing comparator world

### Phase 4

Status: Completed on 2026-04-15

The following Phase 4 resident-memory baseline is now implemented:

- resident postings now use width-adaptive integer arrays instead of assuming a
  fixed `Uint32Array` contract
- metadata postings, body-summary postings, and Han route postings now use
  sentinel-start layouts instead of `starts + counts + ids`
- metadata Han route postings are now stored as union doc postings:
  - `bigramId -> doc postings`
  - no tier-split resident metadata Han posting sets remain
- family-lexicon metadata flags are now packed into a single byte per family
- resident doc table no longer stores unused basename/folder string id arrays
- resident metrics and runtime breakdown now expose:
  - `bodySummaryBytes`
  - Han route sub-buckets
  - scaffold/count/id/string payload splits
- resident summary now exposes section-level width/encoding descriptors to keep
  the live layout compatible with future width-aware snapshot sections

Validation completed for this phase:

- build typecheck passes
- Coverage V3 resident-base, family-lookup, Han-route, engine, size-anchor,
  direct-subitems, and file-search-engine tests pass
- V3 search semantics remain unchanged across the targeted regression suite

### Phase 5

Status: Completed on 2026-04-15

The following Phase 5 validation-and-schema tail is now implemented:

- V3 now has dedicated lifecycle regression coverage for rebuild-safe resident
  width changes across:
  - `reIndexAll`
  - `addDocuments`
  - `deleteDocuments`
  - `moveDocument`
  - `beginBatchReindex` / `finishBatchReindex`
- V3 now has dedicated ranking-stability regression coverage that compares the
  same query corpus across compact and width-stressed resident layouts
- the binary schema draft now explicitly records:
  - width-aware section metadata
  - sentinel-start section encoding
  - per-section encoding flags
  - future overlay sections being allowed to use different integer widths than
    the base snapshot

Real-vault baseline captured for the post-Phase-4 resident layout:

- resident total: `2.65 MB`
- docs: `185`
- families: `45055`
- bodyBlocks: `3937`
- exactTapeValues: `108675`
- resident groups:
  - `stringArena 872 KB`
  - `hanRoute 847 KB`
  - `bodySummary 344 KB`
  - `exactTapes 212 KB`
  - `metadataContainers 179 KB`
  - `familyLexicon 132 KB`
  - `heading 94.7 KB`
  - `bodyBlocks 34.6 KB`
  - `docArena 3.61 KB`
- Han route groups:
  - `metadataHanPostings 316 KB`
  - `bodyHanPostings 463 KB`
  - `metadataWitness 2.85 KB`
  - `bodyWitness 65.6 KB`
- payload split:
  - `scaffold 1009 KB`
  - `counts 8.77 KB`
  - `ids 1.03 MB`
  - `strings 651 KB`

This baseline confirms that the Phase 4 resident slimming was effective, but
also makes the remaining structural pressure clear:

- witness-only Han text was still inflating `familyCount`
- `bodySummary` was still paying a family-driven scaffold cost
- `stringArena` and body Han postings remained the next major targets, but were
  intentionally left for later work

Validation completed for this phase:

- build typecheck passes
- resident-base, family-lookup, Han-route, engine, size-anchor, lifecycle, and
  ranking-stability tests pass

### Phase 6

Status: Completed on 2026-04-15

The following Phase 6 structural resident shrink is now implemented:

- witness-only Han surfaces no longer participate in the main `familyLexicon`
  id space
- resident Han witness slices now store witness `stringId` values instead of
  main `familyId` values
- ranking completion reads witness text directly from the shared `stringArena`
  rather than routing witness completion through `getFamilyText(...)`
- `opaque_han_confirmed` match realization now uses witness-backed synthetic
  match ids only inside ranking scratch state, so final ranking semantics stay
  unchanged while the resident base stops paying lexicon-wide family costs for
  witness-only text
- `bodySummary` is now sparse:
  - only families that actually appear in block summaries materialize a row
  - the arena now stores `familyIds + postingStarts + blockIds`
  - absent families return empty shortlists by binary lookup instead of forcing
    dense `familyCount`-sized scaffolds

Implementation note:

- after this phase, `familyCount` now means lexical families that participate
  in exact, prefix, metadata, and body-summary evidence
- witness-only Han surface text still lives in the shared `stringArena`, but it
  no longer inflates the main lexical-family universe

Validation completed for this phase:

- build typecheck passes
- witness-split and sparse-body-summary regression tests pass
- existing resident-base, family-lookup, Han-route, engine, and size-anchor
  suites continue to pass

### Phase 7

Status: Completed on 2026-04-16

The following Han-route structural shrink is now implemented:

- metadata Han resident gate is now restricted to `identity + route`
  only:
  - `basename`
  - `aliases`
  - `folder`
  - `tags`
- `heading` Han bigrams no longer participate in resident metadata Han
  postings
- heading corroboration semantics remain unchanged:
  - heading families are still materialized
  - heading witness strings are still materialized
  - `BodyWindowContainer.headingCorroboration` still reads heading-backed
    evidence during ranking
- body Han resident postings now route directly to V3 body blocks instead of
  routing through document-local Han logical blocks
- query-time body Han admission now works in two steps:
  - route cheap Han backstop bigram hits to body blocks
  - confirm the requested Han surface against block-native Han witness text
    before admitting the block into the shortlist
- oversized Han segments no longer need a separate logical-block chunk layer:
  route uses body-block bigrams, while witness confirmation still checks the
  full block-native Han surface text
- body Han no longer reuses the shared metadata Han bigram vocabulary:
  - metadata Han keeps a small shared `identity + route` key space
  - body Han now owns a dedicated sparse `bodyBigramIds -> bodyPostingStarts -> bodyBlockIds`
    route

Implementation note:

- this phase keeps the existing `u32` Han bigram hash
- metadata Han is still treated as a cheap admission gate, not as exact
  evidence
- resident body witness strings remain block-native because ranking and Han
  completion still consume block-level witness text
- resident body Han postings now use a V3-local adaptive codec copied from the
  proven V2 shape, with separate `singleton`, `pair`, `small`, and `delta`
  lanes instead of a single `bodyPostingStarts + bodyBlockIds` scaffold
- query-time body Han recall decodes those adaptive lanes back into the same
  block-id candidate sets, so admission semantics stay unchanged while resident
  scaffold pressure shifts toward per-lane compact encodings
- the earlier logical-block/cold-sidecar version was removed after witness-only
  confirmation proved sufficient; the active body-Han path is now direct
  `bigram -> bodyBlockId -> witness confirm`

Validation completed for this phase:

- Han-route regression coverage now asserts:
  - heading-only Han no longer admits docs through metadata Han gate
  - heading text can still be admitted through body Han when it appears in body
  - body Han route stores direct body-block postings
  - body Han route keeps a body-only sparse bigram vocabulary distinct from the
    metadata/shared Han key space
  - split Han segments do not get falsely confirmed into body shortlist
  - oversized Han segments still admit long-surface queries without false
    negatives
- resident-base, engine, size-anchor, file-search-engine, family-lookup,
  ranking-stability, and reindex-width-transition suites pass

### Runtime Auxiliary Note

Status: Updated on 2026-04-16

The current runtime implementation now includes a resident-only
`fuzzyRescue` auxiliary sidecar for metadata fuzzy fallback:

- it is built alongside the resident base and rebuilt on reindex
- it is not yet part of the snapshot / restore schema
- its current role is strictly query-time fuzzy candidate admission after
  `exact` and `prefix` miss
- its current resident scope is intentionally metadata-only:
  `basename` / `alias` / `folder` / `tag`
- `heading`-only and `body`-only families are excluded from the global fuzzy
  sidecar in the current pass to cut auxiliary resident fanout without changing
  the agreed metadata fuzzy recall boundary

Implementation note:

- the runtime sidecar exists and is accounted under `auxiliaryBytes`, but its
  current footprint is still above the intended first-pass resident-memory
  budget even after the metadata-only pruning pass
- the automation size anchor improved from `auxiliaryBytes = 214,619` to
  `43,007`, which is directionally much better but still around
  `0.49x rawMarkdownUtf8Bytes` and therefore not yet memory-settled
- further compression / packing work is therefore still required before this
  auxiliary structure should be treated as architecturally settled
- repo-wide `npm run typecheck:build` passes again as of 2026-04-16, so this
  phase is now fully validated at the code level

### Runtime Decoupling Milestone

Status: Completed on 2026-04-16

The following runtime-decoupling milestone is now implemented:

- the formal runtime paths under `src/services/` now converge on
  `coverage-lexical-v3` for active lexical runtime integration
- hybrid lexical-lane local block recall no longer imports legacy
  `coverage-lexical/` or `coverage-lexical-v2/` direct-subitems runtime helpers
- `coverage-lexical-v3` now exposes a dedicated hybrid lexical-subitems bridge
  for lexical-lane integration
- the first version of that bridge is intentionally a placeholder that throws a
  stable `V3 hybrid lexical subitems not implemented` error so runtime imports
  are detached before feature parity is completed
- active `DataManager`, `LexicalEngine`, `FileSearchEngine`, and live database
  schema paths no longer register or depend on legacy cold-store / Han sidecar /
  V2 index-store runtime persistence
- the live Dexie schema now upgrades directly by clearing search data and
  letting the current runtime rebuild, instead of preserving a compatibility
  path for legacy lexical persistence
- `coverage-lexical/` and `coverage-lexical-v2/` source directories are still
  retained in-tree as reference assets only; they are no longer intended to be
  part of the formal runtime dependency graph

Implementation note:

- `runtime detached` does not mean `hybrid lexical subitems implemented`
- hybrid lexical-lane prepare is now wired through the V3 bridge, but the bridge
  currently throws by design, so lexical-lane local block recall remains
  intentionally incomplete until a later milestone fills in the V3-backed
  subitems implementation
- database upgrade compatibility was intentionally not preserved in this pass;
  upgrading clears existing search state and relies on rebuild under the active
  V3-centered runtime


### Runtime Singleton Han Route Note

Status: Updated on 2026-04-19

The resident Han-route layout now also carries route-only singleton-char lanes
for the singleton-Han recall path:

- metadata singleton route stores deduped `charId -> docId` postings derived
  only from `basename`, `alias`, `folder`, and `tag`
- body singleton route stores deduped `charId -> blockId` postings derived only
  from block-native Han witness text
- `charId` is the Han Unicode code point stored as `u32`, reusing the Han route
  resident-posting style instead of entering the main family lexicon or exact
  tape world-view
- no extra resident per-doc or per-block singleton-char mirror is retained once
  the postings are built
- `heading` singleton recall remains intentionally unsupported in resident
  layout; heading witness strings still exist only for corroboration / display
  reading paths
- resident metrics now account for the extra singleton-char route lanes, and
  access helpers expose `collectHanMetadataDocIdsByChar(...)` plus
  `collectHanBodyBlockIdsByChar(...)`

### Runtime Live-Doc Slot Convergence Note

Status: Updated on 2026-04-23

The current runtime implementation now closes the main remaining query-hot-path
slot convergence gaps:

- resident body blocks now carry `liveDocSlotByBlockId` as first-class block
  ownership data alongside canonical `docId`
- V3 query scratch state touched in candidate admission and ranking now
  converges on resident-local slots:
  - doc-scoped scratch maps use `liveDocSlot`
  - fuzzy metadata candidate postings use `shardLocalFamilySlot`
- this applies to recall candidate buckets, prefix-fanout guard state, hydrated
  evidence caches, Han rescue metadata/body scoping, and file-search-engine Han
  refine scratch maps
- canonical `docId` / `familyId` identity is still retained where it belongs:
  resident tables, persisted rows, and final result materialization; the change
  here is specifically that query-local hot loops no longer use those canonical
  ids as the primary scratch key space in the affected runtime path

Implementation note:

- the runtime is still intentionally not claiming that every resident structure
  has been renamed away from `docId` / `familyId`
- this milestone is specifically about hot-path convergence and removal of the
  remaining runtime slot-translation tax in the affected V3 query path
- direct `buildResidentBase(...)` construction now also restores the fuzzy
  rescue sidecar onto the returned resident object so direct in-memory builds
  behave like the offloaded runtime path for fuzzy admission

### Cold Evidence Stable-Identity Note

Status: Updated on 2026-04-23

The current implementation also now makes the hot/cold boundary explicit for
the V3 lexical ranking evidence rows:

- resident query-time working sets remain slot-native (`liveDocSlot`,
  `shardLocalFamilySlot`)
- persisted cold evidence is not slot-native; `lexicalBodyEvidence`,
  `lexicalHanDocEvidence`, and `lexicalHanBodyEvidence` now persist and reload
  by `docRef + generation` and `docRef + generation + blockOrdinal`
- `FileSnapshotStore` exposes stable evidence locators at this boundary, while
  `file-search-engine` performs the runtime translation from resident slots and
  block ids into those stable cold identifiers before hydration
- this removes the remaining `docId` / `blockId` dependence from the current
  batch lexical evidence hydrate path without changing the resident slot-native
  hot-loop contract

### Hybrid Bridge And Auxiliary Packing Note

Status: Updated on 2026-04-24

The next runtime usability slice is now implemented through the first unified
hybrid freshness contract:

- the V3 hybrid lexical-subitems bridge no longer throws the placeholder
  `V3 hybrid lexical subitems not implemented` error for non-empty snapshots
- hybrid lexical-lane local block recall can now receive V3 bridge spans for
  exact local lexical evidence without importing legacy `coverage-lexical/` or
  `coverage-lexical-v2/` runtime helpers
- hybrid lexical-lane result materialization now caps the display surface to the
  top `3` files with at most `2` subitems each after global block/display
  ranking, so the UI gets at most six lexical-lane subitems while still allowing
  cross-file block competition before file grouping
- hybrid `FileItem` materialization now marks native subitems ready and carries
  snapshot generation/source through to the item-level freshness fields; shadow
  sources materialize as `stale_grace`, live/indexed sources as `fresh`
- final hybrid result decoration now uses a shared resolver for `fresh`,
  `stale_grace`, and `lexical_only`; dense/rerank fallback results are marked
  `lexical_only` with no per-file stale banner, while `stale_grace` keeps the
  existing embedding-update banner keys
- the bridge remains intentionally conservative: it uses generation-selected
  snapshot text supplied by the caller and only emits local exact spans that can
  be rendered into block candidates
- `fuzzyRescue` postings are now width-adaptive (`Uint16Array` when all
  shard-local family slots fit, otherwise `Uint32Array`) and de-duplicated per
  lookup key before being retained or persisted
- `fuzzyRescue` lookup keys are now retained as stable 32-bit hash keys instead
  of full resident strings; fuzzy lookup still verifies candidates against the
  original family text, so hash collisions can add candidates but do not produce
  unverified fuzzy matches
- V3 size-anchor output now includes a read-only `storageBaseline` section for
  raw markdown, resident, auxiliary, cold-evidence, and snapshot-size ratios;
  this is diagnostic only and does not start persisted-byte compression work

Implementation note:

- local block recall now reads through `FileSnapshotStore.readIndexedTextSnapshots(...)`
  so generation-aligned live, persisted indexed, and matching dirty shadow
  snapshots can be distinguished before V3 bridge rendering; the bridge still
  consumes the snapshot text it is handed and does not independently choose
  among snapshot sources
- dense display candidates now also read snapshot text through
  `FileSnapshotStore.readIndexedTextSnapshots(...)`, so rerank preserves the
  candidate's `snapshotGeneration` and `snapshotSource` instead of treating
  dense snippets as source-less text
- stale-grace subitem hydration now refuses to silently fall back to live text;
  if the requested generation-aligned shadow/indexed snapshot is missing, the
  item is downgraded to `lexical_only`
- persisted fuzzy-rescue rows now use the compact 32-bit hash-key shape directly;
  no legacy string-key restore compatibility is retained in this workstream
- the current storage baseline treats the resident layout as the snapshot proxy
  until a concrete binary snapshot contract is promoted

Validation completed for this slice:

- `npm run typecheck:build` passes on 2026-04-24
- targeted V3 bridge, hybrid local-block-recall, resident-base, and size-anchor
  tests pass on 2026-04-24
- targeted hybrid result-mapper and Han hydration tests pass after aligning the
  Han test with the current doc-evidence-only candidate shape
- targeted local block recall coverage now verifies generation-aligned indexed
  and shadow snapshots propagate `snapshotGeneration` and `snapshotSource` into
  block candidates
- targeted resident-base fuzzy-rescue coverage verifies hash-key lookup and the
  compact key-byte accounting contract
- targeted hybrid freshness, rerank fallback, result-mapper, snapshot ownership,
  local-block-recall, and SearchService shadow-subitem tests pass on 2026-04-24

### Cold Evidence Slice-First Runtime Note

Status: Updated on 2026-04-24

The V3 runtime path now implements the first canonical cold-evidence slice cut
for the memory-compression workstream:

- `CoverageLexicalV3FileSearchEngine` rebuild now calls
  `buildResidentHotBaseArtifacts(...)` instead of publishing whole exact/body
  support/Han witness sidecars out of a full resident base.
- the runtime resident base keeps the recall-hot skeletons: doc table, family
  lexicon, metadata containers, body recall postings, body block ownership, Han
  route postings, and fuzzy rescue only while publishing its auxiliary slice.
- `lexicalBodyEvidence` is now the canonical exact/body-support cold slice for
  ranking hydration; rows carry `exactShardLocalFamilySlots`, token positions,
  `supportShardLocalFamilySlots`, and support masks keyed by
  `docRef + generation + blockOrdinal`.
- `lexicalHanDocEvidence` and `lexicalHanBodyEvidence` are now the canonical Han
  witness slices; rows carry stable witness match keys plus row-local witness
  texts so witness-only strings no longer need to live in the resident string
  arena.
- shortlist hydration reads only requested doc/block locators from the slice
  tables, and the steady-state search path no longer calls whole
  `lexicalExactTapes`, `lexicalBodyFamilySupport`, or `lexicalHanWitness`
  readers.
- the old full-resident `buildResidentBaseArtifacts(...)` compatibility builder
  has been removed; tests now build either the hot resident base or explicit
  cold evidence rows, so whole-sidecar materialization is no longer preserved
  just for fixtures.
- the cold slice identity domain is shard-local for real family evidence and a
  stable witness match key for witness-only evidence, preserving the shard-local
  merge worldview without hydrate-time global remapping.

Validation completed for this slice:

- `npm run typecheck:build -- --pretty false` passes on 2026-04-24.
- targeted store/build/hydration/runtime tests pass on 2026-04-24:
  `file-snapshot-store.test.ts`, `coverage-lexical-v3/evidence-hydration.test.ts`,
  `coverage-lexical-v3/resident-base.test.ts`, and
  `coverage-lexical-v3/file-search-engine.test.ts`.
- `npm run typecheck:test -- --pretty false` still reports pre-existing unrelated
  test-suite type debt outside this slice, including V2 cold-store Dexie table
  declarations and older hybrid/file-snapshot test typing issues.

### Chunked Cold Evidence Streaming Update

Status: Updated on 2026-04-25

The cold evidence builder is now runtime-streaming instead of only slice-first:

- `buildResidentHotBaseArtifactsStreaming(...)` is the plugin rebuild path and
  accepts a cold evidence sink for body evidence, Han doc evidence, and Han body
  evidence.
- runtime rebuild now flushes cold evidence rows through that sink in bounded
  chunks, defaulting to `128` rows per flush, instead of returning complete
  `bodyEvidenceRows`, `hanDocEvidenceRows`, and `hanBodyEvidenceRows` arrays to
  `FileSearchEngine.rebuildResidentBaseInternal()`.
- the synchronous `buildResidentHotBaseArtifacts(...)` remains for direct unit
  construction and explicit cold-row assertions, while the runtime path is the
  streaming path.
- targeted tests now assert both the builder-level streaming contract and the
  `reIndexAll(...)` runtime chunking behavior, including that whole sidecar
  publishers remain unused.

Validation completed for this update:

- `npm run typecheck:build -- --pretty false` passes on 2026-04-25.
- targeted resident-base and file-search-engine tests pass with chunked cold
  evidence writes on 2026-04-25.

### Slice-Local Cold Storage Compression Update

Status: Updated on 2026-04-25

The canonical Dexie cold evidence slices now use shard-local, incrementally
replaceable binary lanes without changing ranking semantics:

- numeric cold evidence payloads are persisted as typed-array lanes rather than
  JavaScript `number[]` values: `Uint32Array` for family slots and token/start
  positions, `Int32Array` for stable witness match keys, and `Uint8Array` for
  source/support masks.
- rows remain keyed by `docRef + generation` or
  `docRef + generation + blockOrdinal`, so document/block-level incremental
  replacement and shard-local merge boundaries are unchanged.
- real family evidence still stores shard-local family slots, and witness-only
  evidence still stores stable witness match keys plus row-local texts; no global
  remapping, global string pool, or cross-row compression layer was introduced.
- empty evidence rows are skipped at publish time, reducing Dexie overhead for
  blocks/docs that do not carry exact/support/Han witness payloads.
- database version `28.6` clears and rebuilds V3 cold evidence tables instead of
  attempting to read old `number[]` rows.

Validation completed for this update:

- `npm run typecheck:build -- --pretty false` passes on 2026-04-25.
- targeted store/hydration/build/runtime tests pass on 2026-04-25:
  `file-snapshot-store.test.ts`, `coverage-lexical-v3/evidence-hydration.test.ts`,
  `coverage-lexical-v3/resident-base.test.ts`, and
  `coverage-lexical-v3/file-search-engine.test.ts`.

### Canonical Cold Evidence Cleanup Update

Status: Updated on 2026-04-25

The V3 cold-evidence path now uses a single canonical identity and storage shape
across schema, snapshot rows, and ranking hydration:

- database version `28.8` removes legacy whole-sidecar stores
  `lexicalBodyFamilySupport`, `lexicalExactTapes`, and `lexicalHanWitness`.
- `lexicalBodyEvidence` rows no longer carry legacy `exactFamilyIds` or
  `familySupportFamilyIds`; only shard-local exact/support slots plus positions
  and masks remain.
- `lexicalHanDocEvidence` and `lexicalHanBodyEvidence` rows no longer carry
  witness string-id fallback fields; cold Han evidence persists stable witness
  match keys plus row-local texts only.
- ranking hydration no longer falls back from cold rows to resident witness
  string ids or whole-sidecar readers.
- resident shard-readiness reporting now names body-family posting terms as
  `shardLocalSlot` semantics, matching the shard-local compare domain already
  used by recall/ranking.

Validation completed for this cleanup:

- `npm run typecheck:build -- --pretty false` passes on 2026-04-25.
- targeted runtime/store/hydration tests pass on 2026-04-25:
  `file-snapshot-store.test.ts`, `coverage-lexical-v3/evidence-hydration.test.ts`,
  `coverage-lexical-v3/file-search-engine.test.ts`,
  `coverage-lexical-v3/resident-base.test.ts`, and
  `data-manager-lexical-startup-reconcile.test.ts`.

### Cold Evidence Storage Breakdown Update

Status: Updated on 2026-04-25

The runtime startup report now includes a diagnostic-only V3 cold evidence
breakdown that preserves the unified-index shard-local merge worldview:

- storage accounting is split by canonical cold slice table:
  `lexicalBodyEvidence`, `lexicalHanDocEvidence`, and
  `lexicalHanBodyEvidence`.
- field accounting reports exact family slots, exact positions, support slots,
  witness keys, witness texts, masks, and offsets without changing row layout or
  query semantics.
- the diagnostic is table/row-local and does not introduce global compaction,
  global string pooling, or cross-shard identity remapping.
- the breakdown is intended to guide future shard-local compact work: each
  candidate optimization must remain replaceable at doc/block slice granularity
  and keep real-family evidence in shard-local slot space.

Validation completed for this update:

- `npm run typecheck:build -- --pretty false` passes on 2026-04-25.
- targeted startup/store/build/runtime tests pass on 2026-04-25:
  `data-manager-lexical-startup-reconcile.test.ts`,
  `file-snapshot-store.test.ts`, `coverage-lexical-v3/resident-base.test.ts`, and
  `coverage-lexical-v3/file-search-engine.test.ts`.

### Body Evidence Packed Payload Update

Status: Completed on 2026-04-25

V3 cold body evidence now uses row-local packed binary payloads while preserving
incremental and shard-local merge boundaries:

- `lexicalBodyEvidence` rows persist one `bodyEvidencePayload` instead of
  separate exact/support numeric fields.
- the payload is independently decodable per `docRef + generation + blockOrdinal`
  row, so block-level replacement remains local and does not require global
  compact or cross-row dictionary state.
- unsigned exact/support lanes inside the payload use adaptive row-local width
  (`u8`, `u16`, or `u32`) for family slots, token positions, support slots, and
  masks.
- hydrate decodes the payload back into the existing compare-domain-ready
  snapshot shape before ranking; query semantics and shard-local identity are
  unchanged.
- schema version `28.7` rebuilds V3 cold evidence rows for this packed body
  evidence format.

Validation completed for this update:

- `npm run typecheck:build -- --pretty false` passes on 2026-04-25.
- targeted store/build/runtime/startup tests pass on 2026-04-25:
  `file-snapshot-store.test.ts`, `coverage-lexical-v3/resident-base.test.ts`,
  `coverage-lexical-v3/file-search-engine.test.ts`, and
  `data-manager-lexical-startup-reconcile.test.ts`.

### 2026-04-25 Update: Resident Index View Boundary

- V3 hot resident ownership now has a multi-shard-native outer shape via `ResidentIndexView` and `ResidentShard`.
- Runtime still builds one shard (`base-0`) so query semantics stay unchanged, but the engine no longer keeps a parallel global resident-base state.
- `CoverageLexicalV3Engine` now loads and describes the resident index view as the canonical boundary; callers that need the current hot payload derive it from the active shard.
- Startup memory reporting now includes resident shard count, total resident bytes, largest shard bytes, and average shard bytes so future multi-shard builder work can reuse the same metrics contract.
- This does not implement overlay shards, shard fan-out merge, or compact yet; it establishes the snapshot/metrics boundary so binary snapshot work does not bind to a single global base schema.

### 2026-04-25 Update: Shard-Owned Cold Evidence and Layout Cleanup

- Canonical cold evidence is now shard-owned instead of only doc-owned:
  `LexicalDocEvidenceLocator`, `LexicalBlockEvidenceLocator`, row ids, and the
  three V3 cold evidence tables all carry `shardId` plus `shardGeneration`.
- Database version `28.9` rebuilds `lexicalBodyEvidence`,
  `lexicalHanDocEvidence`, and `lexicalHanBodyEvidence` with shard-aware row
  indexes:
  `[shardId+shardGeneration+docRef+generation]` and
  `[shardId+shardGeneration+docRef+generation+blockOrdinal]`.
- Runtime remains single-shard for now, but the full candidate/evidence path is
  multi-shard-shaped: `V3CandidateDocRecall`, shortlist hydration requests, and
  file-search-engine locator/materializer flow all carry owner
  `base-0` / generation `1`.
- The transient hydrated-evidence map is now also shard-aware instead of
  `liveDocSlot`-only: rank/refine paths address prehydrated evidence by a
  candidate key composed from `shardId + shardGeneration + liveDocSlot`.
- Remaining ranking scratch keys now follow the same owner shape: Han refine
  candidate lookup and opaque-rescue comparison gates no longer use bare
  `liveDocSlot` as the cross-stage key surface.
- The remaining whole-sidecar layout compatibility layer is removed from the
  canonical layout surface: body family support, exact tape, and Han witness
  helper sidecar builders/setters/empty constants no longer exist as separate
  layout APIs.
- `CoverageLexicalV3Engine.buildResidentIndexView(...)` now materializes a
  shard-owned in-memory cold-evidence snapshot for standalone engine usage, so
  the production engine path no longer relies on test-only hydration shims to
  reach canonical body/Han evidence assembly.
- The production `engine.ts` ranking flow now again applies the
  `c0d42bf4` opaque-rescue second-pass gate semantics directly instead of only
  inside tests.
- Internal hot resident naming is also tightened to match the shard-native
  worldview: resident body support lanes now use
  `familySupportShardLocalFamilySlots`, resident Han witness lanes use
  `*WitnessTextIds`, and startup diagnostics report
  `familyLexiconIdentitySlots`.

Validation completed for this update:

- `npm run typecheck:build -- --pretty false` passes on 2026-04-25.
- targeted startup/store/hydration/runtime tests pass on 2026-04-25:
  `file-snapshot-store.test.ts`, `coverage-lexical-v3/evidence-hydration.test.ts`,
  `coverage-lexical-v3/file-search-engine.test.ts`,
  `coverage-lexical-v3/resident-base.test.ts`,
  `coverage-lexical-v3/engine.test.ts`, and
  `data-manager-lexical-startup-reconcile.test.ts`.
- Hot resident arenas still keep the recall-hot data they truly own, but that
  data is no longer wrapped or described as a parallel whole-sidecar
  compatibility abstraction.
- The last obvious fuzzy fallback naming residue is also removed from the hot
  boundary: `ResidentFuzzyRescueSidecar` / `fuzzyRescueSidecar` are now
  `ResidentFuzzyRescueIndex` / `fuzzyRescueIndex`, matching that this data is a
  resident hot lookup structure rather than a cold compatibility wrapper.

Validation completed for this update:

- `npm run typecheck:build -- --pretty false` passes on 2026-04-25.
- targeted runtime/store/hydration/startup tests pass on 2026-04-25:
- additional shard-aware key cleanup validation passes on 2026-04-25:
  `coverage-lexical-v3/file-search-engine-metadata-highlights.test.ts` and
  `coverage-lexical-v3/file-search-engine-request-flags.test.ts`.
- targeted runtime/store/hydration/startup tests pass on 2026-04-25:
  `file-snapshot-store.test.ts`, `coverage-lexical-v3/evidence-hydration.test.ts`,
  `coverage-lexical-v3/file-search-engine.test.ts`,
  `coverage-lexical-v3/resident-base.test.ts`, and
  `data-manager-lexical-startup-reconcile.test.ts`.
- `coverage-lexical-v3/engine.test.ts` still has uncovered behavior drift on
  2026-04-25 after shard-aware cold-row ownership was restored in test-only
  mocks; the remaining failures cluster around Han rescue / singleton-completion
  semantics and are no longer explained by missing cold evidence ownership.

### 2026-04-26 Update: Shard-Native Terminology Contract

- V3 now treats `Shard` as the sole ownership, lifecycle, compact, and replace
  unit across both hot resident state and cold persisted state.
- `Slot` is reserved for shard-local integer identities only:
  `liveDocSlot` and `shardLocalFamilySlot`.
- `Slice` is the canonical architectural term for shard-owned cold evidence
  chunks; Dexie rows remain the storage-layer implementation of those slices,
  not a competing top-level concept.
- `slice != shard`: compact, replace, and generation boundaries belong to the
  shard, while slices are content chunks owned by a shard.
- candidate hydration identity is now formally the shard-aware tuple
  `shardId + shardGeneration + liveDocSlot`; `docId` and `familyId` remain
  lower-level resident implementation details rather than exposed ranking or
  locator identities.
- single-shard runtime execution remains intentional in this phase: the active
  shard is still `base-0`, and this terminology update does not by itself
  introduce multi-shard fan-out or ranking behavior changes.

### 2026-04-28 Update: Shard Maintenance Audit Hardening

Status: Completed on 2026-04-28

The V3 shard maintenance path now tightens the persisted-owner and
generation-aligned contracts found during the compact/overlay/snapshot audit:

- compact live-doc extraction uses the same shard invalidation key builder as
  the query path, so superseded or deleted sealed documents are not resurrected
  during shard replacement.
- compact crash recovery commits the exact temp artifact descriptor persisted
  by the executor instead of reconstructing `sourceBytes` and `createdOrder`
  from the shard doc table.
- oversized active-overlay fold preserves the replacement active shard
  generation and artifact owner for the folded active shard; only additional
  split shards start at generation `1`.
- active document and hybrid/local-block snapshot hydration are request-keyed by
  `path + generation`, so callers can safely request multiple generations for
  the same path without silently collapsing them to one text snapshot.
- active overlay journal clearing deletes only the target active shard rows, and
  the atomic Dexie store performs the clear inside a transaction over the
  `[activeShardId+activeShardGeneration+sequence]` compound range.
- storage GC treats snapshot overlay refs as an integrity floor rather than a
  replay upper bound: it roots the full active-shard journal tail and the
  overlay cold evidence reachable from that tail.
- storage GC also roots invalidations owned by the kept active-overlay tail, so
  overlay-local supersede/delete tombstones cannot be collected before snapshot
  restore replays the tail.
- snapshot restore now documents that manifest overlay refs are an integrity
  floor for the committed resident base, while restore intentionally replays the
  whole active-shard overlay tail for crash recovery.
- active-overlay fold now applies journal entries as ordered live-document
  operations: `previousVersion` tombstones remove the older logical document,
  delete entries do not carry a replacement into the folded shard, and updates
  replace the prior generation instead of preserving both versions under the new
  active shard generation.
- compact maintenance now handles fully stale input plans by marking the input
  sealed shards garbage when no live documents remain, allowing normal GC to
  collect the artifacts and invalidations instead of repeatedly selecting the
  same unreadable output plan.
- post-snapshot maintenance that mutates persistent shard state now reloads the
  file-search runtime from the persisted registry, artifacts, snapshot, and
  overlay journal before returning, so the next persist cannot overwrite a
  folded or compacted registry with stale in-memory shard descriptors.
- fuzzy rescue lookup remains shard-local in multi-shard resident views: each
  shard uses its own `ResidentFuzzyRescueIndex`, and the legacy single external
  fuzzy payload is only accepted for a one-shard runtime where its shard-local
  family slots are unambiguous.
- prefix fanout guard budgeting, filtered-candidate debug summaries, and Han
  surface dominance profiles now key candidates by
  `shardId + shardGeneration + liveDocSlot` rather than bare `liveDocSlot`.
- invalidation write paths now advance descriptor stale estimates for readable
  resident shard generations, capping `staleDocCount` and `staleSourceBytes` by
  each shard's descriptor totals so compact planning can see sustained
  supersede/delete pressure.
- direct subitem and hybrid lexical subitem rendering now keep a normalized-to-
  original offset map, so NFKC-expanded text can still search against normalized
  content while row/column jumps, snippets, and highlight ranges are emitted in
  original snapshot coordinates.

Validation completed for this update:

- `npm run typecheck:build` passes on 2026-04-28.
- `npm test -- tests/src/services/search/coverage-lexical-v3` passes on
  2026-04-28.
- `npm test -- tests/src/services/search/hybrid` passes on 2026-04-28.
- targeted regression coverage was added for compact invalidation, compact
  ready-to-commit recovery, oversized active fold generation, and same-path
  active document hydration by requested generation.
- GC regression coverage now verifies that stale manifest refs do not cause the
  active overlay tail or its overlay cold evidence to be collected.
- GC regression coverage now verifies that active-overlay tail invalidations are
  retained alongside the kept tail rows.
- active-overlay fold regression coverage verifies delete tombstones and
  superseding updates are reflected in the folded active shard.
- compact maintenance regression coverage verifies fully stale compact inputs
  advance to garbage without publishing an empty replacement shard.
- post-maintenance runtime reload regression coverage verifies an active-overlay
  fold is not rolled back by a subsequent persist after the overlay journal is
  cleared.
- multi-shard fuzzy and prefix-guard regression coverage verifies shard-local
  family slots, body block ids, and live doc slots no longer share a global key
  space.
- store regression coverage verifies invalidation writes can update descriptor
  stale estimates by shard generation.
- direct-subitem and hybrid lexical subitem regression coverage verifies
  normalized matches map back to original offsets when NFKC expands a preceding
  character.

2026-08-01 follow-up hardening:

- file-index persistence and active-overlay recovery now share one serialized
  mutation queue, so an edit cannot select an active generation while snapshot
  maintenance is folding and replacing that generation.
- active-overlay fold removes only the journal entry ids included in its fold;
  a concurrently appended tail is not deleted by a generation-wide clear.
- same-generation replacements inside the active overlay no longer invalidate
  the identical replacement identity that remains live in the materialized
  overlay shard.
- current vault text is cached only when the file path and `mtime` remain stable
  for the full asynchronous read, preventing stale text from being stamped with
  a newer generation and persisted across restart.
- targeted regressions cover the persist/edit interleaving, concurrent fold
  tail preservation, same-generation replacement, and in-flight `mtime` change.
- `npm run typecheck:build`, `npm run typecheck:test`, and the targeted overlay,
  file-search-engine, and file-snapshot-store suites pass on 2026-08-01.

2026-08-01 startup and vault-drift hardening:

- the file watcher now starts before the startup database and index bootstrap,
  closing the event-loss window while persisted state is being opened and
  reconciled.
- file operations captured during bootstrap are persisted immediately, held
  outside the rebuilding runtime index, and replayed after the startup index is
  committed; bootstrap failure releases them to the normal runtime buffer.
- pending-operation and mutation-journal writes are awaited before replayed
  rows are processed or deleted, so a slow persistence write cannot be lost to
  startup cleanup.
- folder rename events expand into one move operation per descendant file,
  preserving indexed identities for nested notes instead of handling only the
  folder object.
- startup drift detection treats any `mtime` mismatch as changed, including
  timestamps that move backwards after sync or restore.
- files with equal `mtime` and size are read directly from the vault and checked
  against their persisted content fingerprint, detecting same-stat content
  replacements and healing legacy rows without fingerprints.
- regression coverage verifies early watcher registration, startup capture and
  replay ordering, persistence completion before cleanup, descendant folder
  rename handling, older timestamps, equal-stat fingerprint drift, and fresh
  reads that bypass aligned but stale persisted snapshots.
- `npm run typecheck:build`, `npm run typecheck:test`, and all `101` Jest suites
  (`703` tests) pass on 2026-08-01.

## 2026-12-24 Main-thread implementation update (partial)

Implemented UTF-8 source measurement reuse tied to the exact materialized content,
source-bounded full rebuild shards (oversized documents remain sealed and intact),
immutable-base version-location reuse, removal of discarded multi-shard fuzzy map
copies, cooperative fold/compact construction, exact-identity artifact reuse, and
query view leases with UI lexical cache view invalidation. Ranking, candidate
order/budgets and Chinese enhancement remain unchanged. Existing thresholds were
retained pending stronger evidence. Web Worker migration is explicitly deferred.

Validation: `tmp/main-thread-final-20261224/regression.json` records 50 suites /
371 tests; isolated full build and both build/test type checks pass. The matching
same-corpus measurements and limitations are recorded in `tmp/main-thread-final-20261224/`
`REPORT.md` and `summary.json`. The deployed root `main.js` was not replaced.

This is not architecture completion. Native sorting/family phases, oversized
single documents and overlay batch builds retain synchronous spans; yielding has
throughput overhead. Legacy oversized compaction is deferred rather than migrated.
Stat provenance, real IndexedDB/renderer lifecycle and fault-injection recovery
remain unverified; event batching retains its existing policy. No 350MB timing
extrapolation is supported by the at-most-80MB synthetic runs.

Final validation update: `regression-final.json` passes 50 suites / 372 tests;
`final-checks.json` records successful build/test type checks, isolated full build
and extraction. The measured compute slice is byte-identical after the final
read-lease boundary adjustment (`final-slice-identity.json`). All 27 same-corpus
candidate/ranked-count/Top20 comparisons match baseline. Main workflows complete
through 80MB (79,720,000 cumulative UTF-8 body bytes), rebuild through 20MB, and
all five maintenance concurrency probes pass after a documented fixture timing
correction. Warm editing improves substantially at 80MB; fold wall time and CPU
can regress, so this work does not establish an overall throughput improvement.
See the Chinese report for observed delays, deferred scope and rollback guidance.

### 2026-12-24 fold follow-up: bounded repeated-scan reduction (partial)

Evidence: `tests/fold-followup-20261224/REPORT.md`, `METHODS.md`, `summary.json`. This follow-up adds +50/-6 production lines across three files, keeping the prior implementation and default thresholds. Short-document chunking reuses temporary prefix units (at most 262148 bytes, at most 65536 UTF16 units); large-document checkpoint fallback and exact whitespace/checkpoint semantics remain. Normal overlay application now uses the same cooperative builder and checks recovery generation before evidence/journal publication; clear during computation has a regression test. The restore fallback remains synchronous.

Matched active/64-history-entry folds produce identical current/revised artifacts: 20MB-shaped fixture 826 docs, 80MB-shaped fixture 844 docs, only 320000 overlay body bytes rather than 4MiB. With absolute 250ms query schedules, wall 17742.62→14438.92ms and 18515.42→13458.16ms; generator synchronous spans 10671.18→7827.73ms and 11053.24→7413.74ms. Scheduling spans include foreground query execution and cannot be described as I/O or idle. The original approximately 11s synchronous fold delays queries approximately 10.8s. A 5MB 50-file overlay batch retains similar throughput (797.18→809.15ms) while observed event-loop delay drops 797.97→29.00ms. Some single-sample latency metrics are slightly worse, so no universal responsiveness improvement or hard bound is claimed.

Validation: 51 suites/375 tests, both typechecks, isolated full build, 90 old/new chunk comparisons and byte-identical fold artifacts, nine query candidate/Top20 comparisons. Maximum cumulative synthetic UTF8 body 79720000 bytes; no production index, notes, configuration, deployed bundle or Obsidian access. Main deployment SHA remains bcad41c4ffc438ebcdc208fb7e350929a1e1975030263910e08f8c39e0a19247.

This is not plan completion. Dense availability probes still observe merge loop delay 666.89ms and scheduled query completion 609.48ms; queued edits can wait a full approximately 13.8s maintenance. Legacy oversized live-shard migration, single-document/native sort/family/clone bounds, actual unload transaction cancellation/rollback, real IDB and crash fault injection remain open. No Worker migration or threshold retuning. Stop after the bounded, attributable fix; preserve these residuals for a separately scoped lifecycle/maintenance design rather than stretching this patch.

Additional 50-document buffer delivery probe (4660000 cumulative UTF8 body bytes): event-loop delay 47.68ms while scheduled query completion waits 883.48ms for the pending overlay write; backend batch 909.36ms. This explicitly distinguishes yielding the main thread from logical search availability during normal writes. No change to the established pending-write search fence.


### 2026-12-24 stage 4: legacy oversized-shard advisory (complete)

Successful persistent restore now reads the shard registry and advises a manual
one-time full reindex when a readable, non-overlay shard has multiple documents
and sourceBytes strictly greater than the historical 8 MiB limit. This historical
boundary is fixed independently of future shard/overlay tuning. Single oversized
documents, normal partitions, garbage and compact-temp rows remain silent.

The localized notice appears at most once per plugin session. This check only
reads registry metadata; it does not migrate, clear or rebuild the index, change
recovery plans, or write settings/journals. Registry-read failure preserves normal
startup, and unload suppresses a pending notice. Two pre-existing uncommitted
file-search-engine getter changes remain untouched and are not dependencies.

Validation: 105 suites / 763 tests pass, including 23 new detector and startup
advisory cases; production build and both typechecks pass in an isolated tracked
HEAD plus this patch, excluding those pre-existing getter changes. Evidence is in
`tmp/stage4-legacy-shard-advisory-20261224/`. No Obsidian/UI runtime or real index
was opened; real renderer notice display remains unverified. Stage 2/3 work and
Worker migration are outside this completed advisory stage.


### 2026-12-24 stage 2: Merge and overlay query availability (complete, bounded scope)

Compact now yields between large temporary-record/cold-evidence/resident persistence
operations without changing job, registry or journal publication ordering. Normal
overlay writes retain an immutable prior search view and cache token until runtime
publication; clear/failure releases it. Direct subitems retain the committed-overlay
fence. Attributable production changes: +26/-6 across four files.

Two matched 4,400,000-byte synthetic-corpus runs reduce Merge loop maxima from
640/714ms to 230/201ms and scheduled query waits from 554/611ms to 134/107ms.
Fifty-document batch query waits fall from 848/938ms to 30/18ms; last-modify to
backend publication remains about 3.6–3.7s with existing debounce/buffering. Merge
wall time has mixed results, and edits still queue behind maintenance for about
14s. Individual native clone/build phases retain synchronous spans; no hard latency
bound, full-ranked UI performance or real IndexedDB claim is made. See
`tmp/stage2-main-thread-20261224/REPORT.md` and the paired raw results.

Validation: 105 suites / 767 tests, isolated production build and both typechecks
pass. Four new regression cases cover old ranked reads/cache publication, clear,
failure cleanup and registry invisibility across host yields. The two pre-existing
unknown getter/interface edits remain untouched and excluded from isolated checks;
stage 4 source/tests remain byte-identical. No commit, push or deployment.

### 2026-12-24 stage 3: threshold A/B assessment (complete; defaults retained)

Eight bounded fixed-corpus experiments compare 2/4/8MiB shard seals, 32/64/128
overlay entries, and an independent 2/4/8MiB overlay-source trigger scenario.
All final document generations/counts, stable rare-query complete ranking, and
concurrent availability checks pass. More frequent folds cost more maintenance;
smaller shards reduce the active-fold cost for this one small corpus.

Retain production defaults: 8MiB seal and 64 entries or 4MiB overlay source. The
single-run small-corpus results lack large-library, broad Top20, renderer/IDB and
production-GC evidence; clone-backed tables retain historical artifacts, so their
RSS is not real plugin steady-state memory. Stage 3 changes no production lines.
Historical legacy-shard detection remains independently fixed at 8MiB. Full data,
failed-fixture provenance and limitations: `tmp/stage3-threshold-ab-20261224/REPORT.md`.
Worker migration and further lifecycle/maintenance design remain deferred.


### 2026-12-25 轻量 Compact Worker（实现与隔离验证完成；完整延迟目标未达成）

Merge、Internal、Repack 共用真实 Blob Worker，复用生产 TokenizerCore、热索引与
三类冷证据构建函数。ChinesePatch 留存实际缓存加载的独立 jieba binary，经 Tokenizer
传入 Worker 初始化；无内嵌 WASM、无新增分发文件或下载地址，缓存缓冲区不被 detach。
输入分批 ACK、冷证据分批 ACK、热缓冲转移、取消、超时与主线程安全回退保留。

主线程保留旧视图搜索、输入代际/invalidation/配置校验、job/journal 与原串行协议。
ready 前取消中止，ready 后按 cold → resident → registry → committed 恢复；正常提交
复用 temp，成功 resident 写入缓存供 reload 复用。temp 和 resident 仍按旧格式各写一次
完整记录；本阶段不包含方案 C 的 resident-v1 引用、新身份字段或 GC 行为改动。
C 的源码、完整补丁和测试已备份于 tmp，实验结果仅作历史证据，未部署 C 数据。

生产 main.js 1,083,038 B，相对固定基线 1,024,333 B 增 58,705 B，满足 100,000 B
增量预算。历史轻量 Edge 真 Worker 中文冷热等价与三轮真实 IDB 对照已完成；本次
提交前隔离 production build、双类型检查与 58 suites / 480 tests 全通过；结果记录在
`tmp/compact-worker-d-20261225/`。必要测试仅依赖跟踪文件，不依赖 dated tmp。

计算转移已完成，整体最坏延迟与串行编辑等待目标仍未完成：真实 IDB 近上限
Repack 仍出现 >400ms 停顿；方案 C 改善不稳定，故未纳入本提交。没有方案 B、
阈值调整或编辑策略变化。D 仅在独立 tmp 副本试验，不作为本阶段已实现能力。
未运行 Obsidian，未改根 main.js 或真实配置、笔记、数据库。


### 2026-12-25 方案 D 正式接入（本地提交，未部署）

D 已接入 `file-search-engine` 的生产维护装配，数据库名及五张目标表名来自已经打开的
数据库。Worker 只连接既有 schema，拒绝创建/升级，校验 keyPath；版本变化时关闭
连接并中止事务。继续复用 Tokenizer 缓存的 Jieba binary，不新增下载、WASM 内嵌或
分发文件；仍使用原 full-temp/resident 格式、原 32 篇/256KiB 输入与 64 行冷批。
冷证据编码已抽取为两端共享的 `shared/lexical-evidence-codec.ts`，不保留实验复制。

成功顺序为 building → Worker 完整 temp 事务完成 → 仅回传一次 hot → 宿主取消、
配置、输入代际及 invalidation 校验 → durable ready → Worker cold → Worker resident
→ 宿主维护内 hot 缓存 → registry → committed。主线程成功路径不再整包写 temp 或
resident，也不回读完整 temp。缓存只能在 resident 事务完成后登记。

ready 前故障退出 Worker 后采用原 cooperative 路径；取消不回退，清理时先停止
Worker，再记录 aborted/删除 temp。ready 后不对热视图伪造完整冷产物，不自动从头
重建；保留 full-temp 和 ready 日志，原恢复器以 cold→resident→registry→committed
重放；相同 ID 的冷行覆盖幂等。ready 落盘中取消仍完成既定提交；若 Worker 已失效则
保留 ready 意图供恢复。半写 cold/resident 不改变 registry。未引入 B/C、分块格式
或阈值调整。稳定回归覆盖原生事务 abort、版本变化、原格式、主线程成功路径无大写
以及各提交阶段故障与恢复。验证与包体证据见 `tmp/d-production-20261225/REPORT.md`。

本阶段完成 D 接入；不声明串行编辑等待、Overlay 或 Fold 的 Worker 迁移已经解决。
后续 Overlay/Fold 研究只在 tmp 隔离副本进行，不包含本次提交。


### 2026-12-25 Overlay P0 与 Fold 两项 P1（已本地提交，未部署）

P0 已完成不可变 Overlay 冷证据命名空间、确定性 journal-prefix 恢复、独立引擎准备后原子热切换，以及沿用读者 lease 的 GC 根保护。基线真实 Edge 旧读者英文 1→0→1 已复现；修复后在途查询跨冷/热发布、并发排队 rename/delete、Fold 和 GC 的三轮探针均为 1→1→1，在读者释放后可回收退役 prefix；失败与重试保留稳定回归。

P1 已将 active/Fold fallback 冷写按最多 64 行分批编码并明确让出任务；原 seal 上限内单 active Fold 复用 D 默认 Blob Worker、现有 Jieba binary 缓存及原 full-temp/resident 持久化。正常构建/提交路径主线程无 full-temp/resident 大写与 full-temp 回读。新增 Fold durable manifest、generation/prefix/invalidation 校验和 ready 后恢复；维护失败后的排队编辑先恢复再选 generation，恢复 reload 失败保持写屏障供重试。编辑仍串行，普通 Overlay 重建、阈值与超 seal 的原多输出路径保留，未实施 P2/P3 或 B/C。

最终隔离 production build、build/test 双类型与 109 suites / 825 tests 通过。真实 Edge16类正常/取消/失效/事务中止/版本变化/持久提交故障与恢复通过。三轮 baseline→batch→worker 串行对照覆盖单/多篇 Overlay、小 Fold、3600篇约7.49MB 的条数与字节两种真实触发。仅批写将六场大 Fold 的连续 18000/18120 put 降至64，>400ms 样本从6降至0；Worker 九场 Fold 全部实际执行，主线程大 put 为0。条数/字节场景 Worker 总耗时中位数17.76/18.26s，完整查询2.07/2.31s，串行编辑最大排队中位数16.83/17.98s，未解决整体编辑延迟目标。

Worker 三轮仍出现一次451.1ms迟到，已定位到 Fold 完成后的既有 GC 窗口；GC 仍全量读取大 temp/resident/cold 表，因此“正常提交无重复大读”不等于整个维护周期没有大对象回读。没有通过暂停查询、改阈值或迁移 GC 来隐藏此残留。建议根据本次数据再决定 P2 的编辑优先/GC 安全边界；普通小 Overlay 的独立新 Worker 暂无收益证据，P3 后置。本次未运行 Obsidian或触碰真实数据，详细结果、原始数据、复测入口及宿主模拟限制见 tmp/p0-p1-20261225/REPORT.md。


### 2026-12-25 索引 GC 主键分页（实施与隔离验证完成，工作树未提交）

前置 P0/P1 16条已验证路径已本地提交 9189686d，与上轮候选在 Git 换行规范化后一致。本轮GC复用当前不可变热视图定位合法doc/block冷证据，resident/temp/三冷表按既有主键分页，不新增schema；每页最多256键，页间让出，原256删除预算耗尽后停止后续表。缺失热视图只读已root的单个resident；老Dexie库无需升级。保留原读者lease守卫及维护串行边界，取消/卸载代际检查、失败可重试，pending ready/building输出暂存保护，终态残留正常回收。

3600篇64条和4MiB两触发、前后各三轮串行12场均真实GC，完整冷热排名与全编码冷行核对通过。最终GC中位数1474.9→344.0ms、1739.3→303.9ms；最坏公共查询中位数1617.3→576.2ms、1853.7→558.7ms。首轮自然优化后有一场因旧lease跳过GC，保留为探索而不计收益；最终严格对照只在tmp reload边界排空旧读者并单列gate等待，正式调度未改。最终110 suites/832 tests、双类型、production、16类Edge恢复/故障及三轮旧读者均通过；包体1,099,397 B，相对固定基线+75,064 B。约两秒查询主要为原GC边界读视图等待（自然最慢2064.9ms中1985.1ms），剩余数百ms native响应/调度需与纯读盘区分。编辑排队仍约14秒，tmp准入优先仅帮助维护开始前早到事件，未解决中晚到达或证明整体吞吐提高；原始数据与方法见tmp/gc-latency-20261225/REPORT.md。P2/P3、搜索策略、阈值和B/C均未实施。

### 2026-12-25 极端编辑、批量冷写与 journal 恢复响应性（实施与隔离验证完成，未提交部署）

在正式基线57ae9a03上，Overlay编辑、snapshot恢复及完整运行时reload复用现有Compact/D Worker与共享分词/构建源码，避免单文档prepare不可中断时只在外层yield。没有新增Worker类型、独立源码或新调度架构。无Worker或失败时保留cooperative回退；取消在构建前后校验，冷证据完成后仍按原journal/registry与不可变热视图顺序发布，原schema和长期日志协议未变。

三类FileSnapshotStore冷证据发布按128行编码、独立bulkPut事务并以setTimeout真实让出，最后一批也让出；半写命名空间在journal/registry发布前不可读。Compact/Fold主线程回退在finalize/remap及caller整包temp写之间让出任务，避免同步阶段叠加。未改维护触发阈值、搜索策略、文档大小准入或召回内容，P2/P3与方案B/C均未实施。

相同合成语料的headless Edge真实Worker/IDB串行三轮对照中，1MiB/4MiB长行和多段、2048文件三批及完整页128journal恢复的候选均未出现timer>400ms；详细逐轮timer/LongTask/frame/外部输入、总耗时、新词、冷热排名和版本见tmp/responsiveness-fix-20261225/REPORT.md。正常/不可用/构造失败/异步崩溃Fold和Compact均通过；16类恢复故障及三轮旧读者跨发布、排队改名删除和GC回归通过。最终110套件/835测试、build/test双类型、隔离production构建通过。生产源码6文件增62行删22行（净40），main.js为1100104B，本次+707B，相对1024333B固定预算累计+75771B；内嵌既有Worker唯一且源码hash不变。

响应性改善不等于总编辑延迟改善：2KiB普通编辑33–44ms变382–441ms，64KiB多段92–116ms变422–768ms，逐次启动Worker带来显著固定成本；大篇和恢复总耗时也有增加，批量总耗时有波动。原串行排队、失败回退的单个巨篇同步prepare，以及旧格式整包temp/resident的native clone仍是风险，不保证任意语料/机器都小于400ms。本次未做Obsidian/CodeMirror宿主集成测试，未启动Obsidian，未改根main.js、真实笔记、索引或配置。

### 2026-12-25 Overlay 主线程/Worker 分流（工作树，待正式基准）

已在既有 cooperative/Compact Worker 接口上加入按最终物化 Overlay 形状的生产路由：单篇超过256KiB、累计超过512KiB或有效文档数超过256时使用既有 Worker，小 Overlay 保持主线程 cooperative 路径；配置缺失、构造失败与取消继续沿安全回退和代际协议。阈值只读取已有 `size`/正文长度，不重复编码正文，也不改变 seal/fold、schema、召回或发布顺序。稳定测试覆盖小编辑主线程、大篇 Worker、Worker 失败回退及产物等价；真实 Edge/IDB 分流对照与最终证据待本轮隔离基准完成。
