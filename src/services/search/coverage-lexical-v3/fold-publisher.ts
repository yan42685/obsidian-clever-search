import type { IndexedDocument } from "src/globals/search-types";
import type { ActiveOverlayJournalEntry, ActiveOverlayJournalStore } from "./active-overlay-journal";
import type { ActiveShardColdEvidencePublisher } from "./active-shard-publisher";
import type { CoverageLexicalV3ResidentShardArtifactStore } from "./artifact-loader";
import { buildCompactArtifacts, type CompactBuildOptions, type CompactWorkerPersistence } from "./compact/build-client";
import { commitCompactTempArtifact } from "./compact/executor";
import type { CompactJobManifestStore, CompactTempArtifactStore, CompactTempArtifact } from "./compact/stores";
import type { CompactJobManifest } from "./compact/types";
import type { V3DocumentTokenizer } from "./query";
import type { ResidentShardDescriptor } from "./shards";
import type { CoverageLexicalV3ProductionStores } from "./stores";
import { buildShardInvalidationKey } from "./invalidation";
import { yieldToSearch } from "./yield-to-search";

/** Fold keeps the host edit queue serialized and reuses D's full-temp durable intent. */
export async function publishFoldWithDurableIntent(params: {
 stores: CoverageLexicalV3ProductionStores;
 residentShardArtifactStore: CoverageLexicalV3ResidentShardArtifactStore;
 overlayJournalStore: ActiveOverlayJournalStore;
 compactJobStore: CompactJobManifestStore;
 compactTempArtifactStore: CompactTempArtifactStore;
 compactBuildOptions?: CompactBuildOptions;
 activeShard: ResidentShardDescriptor;
 outputDescriptor: ResidentShardDescriptor;
 entries: readonly ActiveOverlayJournalEntry[];
 documents: readonly IndexedDocument[];
 tokenizeDocumentText?: V3DocumentTokenizer;
 coldEvidencePublisher?: ActiveShardColdEvidencePublisher;
 now?: number;
}): Promise<void> {
 const options = params.compactBuildOptions;
 const check = () => {
  if (options?.signal?.aborted) throw new Error("Fold cancelled");
  if (options?.isCurrent?.() === false) throw new Error("Fold configuration changed");
 };
 check();
 const invalidationKeys = async () => (await params.stores.invalidations.loadInvalidations())
  .filter(entry => (entry.shardId === params.activeShard.shardId || entry.shardId === `${params.activeShard.shardId}:overlay`) &&
   entry.shardGeneration === params.activeShard.generation).map(buildShardInvalidationKey).sort().join("|");
 const originalInvalidations = await invalidationKeys();
 const now = params.now ?? Date.now();
 const used = new Set((await params.compactJobStore.loadJobs()).map(job => job.jobId));
 const prefix = `fold-${params.activeShard.shardId}-${params.activeShard.generation}-${now}`;
 let jobId = prefix;
 for (let suffix = 1; used.has(jobId); suffix++) jobId = `${prefix}-${suffix}`;
 const job: CompactJobManifest = {
  jobId, kind: "active_overlay_fold", inputShardIds: [params.activeShard.shardId],
  outputShardId: params.outputDescriptor.shardId, status: "building", createdAt: now, updatedAt: now,
  fold: { inputGeneration: params.activeShard.generation, inputArtifactOwner: params.activeShard.artifactOwner,
   outputGeneration: params.outputDescriptor.generation, overlayEntryIds: params.entries.map(entry => entry.id) },
 };
 await params.compactJobStore.saveJob(job);
 let ready = false;
 let persistence: CompactWorkerPersistence | undefined;
 try {
  const artifacts = await buildCompactArtifacts(params.documents, params.outputDescriptor, params.tokenizeDocumentText,
   { ...options, jobId, createdAt: now });
  persistence = artifacts.workerPersistence;
  const tempArtifact: CompactTempArtifact = {
   jobId, outputShardId: params.outputDescriptor.shardId, outputDescriptor: params.outputDescriptor,
   shard: { shardId: params.outputDescriptor.shardId, generation: params.outputDescriptor.generation,
    base: { ...artifacts.base, fuzzyRescue: artifacts.fuzzyRescueIndex } },
   bodyEvidenceRows: artifacts.bodyEvidenceRows, hanDocEvidenceRows: artifacts.hanDocEvidenceRows,
   hanBodyEvidenceRows: artifacts.hanBodyEvidenceRows, createdAt: now,
  };
  check();
  if (!persistence) await params.compactTempArtifactStore.saveTempArtifact(tempArtifact);
  await yieldToSearch();
  check();
  const registry = await params.stores.shardRegistry.loadRegistry();
  const input = registry.find(shard => shard.shardId === params.activeShard.shardId);
  const entries = await params.overlayJournalStore.loadActiveOverlayEntries({
   activeShardId: params.activeShard.shardId, activeShardGeneration: params.activeShard.generation,
  });
  // No tail replay/P2 scheduling: reject any changed prefix before durable intent.
  if (JSON.stringify(input) !== JSON.stringify(params.activeShard) ||
   (!sameOverlayPrefix(entries, params.entries)) ||
   await invalidationKeys() !== originalInvalidations) throw new Error("Fold inputs changed before commit");
  check();
  const readyJob = { ...job, status: "ready_to_commit" as const };
  await params.compactJobStore.saveJob(readyJob);
  ready = true;
  persistence?.markReady();
  const result = await commitCompactTempArtifact({
   stores: params.stores, residentShardArtifactStore: params.residentShardArtifactStore,
   overlayJournalStore: params.overlayJournalStore, jobStore: params.compactJobStore,
   tempArtifactStore: params.compactTempArtifactStore, job: readyJob, tempArtifact,
   outputDescriptor: params.outputDescriptor, workerPersistence: persistence,
   coldEvidencePublisher: params.coldEvidencePublisher, now,
  });
  if (!result.committed) throw new Error("Fold durable commit failed");
 } catch (error) {
  if (!ready) {
   persistence?.dispose();
   await params.compactJobStore.saveJob({ ...job, status: "aborted", updatedAt: Date.now() });
   await params.compactTempArtifactStore.removeTempArtifact(jobId);
  }
  throw error;
 } finally { persistence?.dispose(); }
}

function sameOverlayPrefix(left: readonly ActiveOverlayJournalEntry[], right: readonly ActiveOverlayJournalEntry[]): boolean {
 if (left.length !== right.length) return false;
 return left.every((entry, index) => {
  const other = right[index];
  if (entry.id !== other.id || entry.sequence !== other.sequence || entry.operation !== other.operation ||
   entry.sourceBytes !== other.sourceBytes || entry.createdAt !== other.createdAt ||
   JSON.stringify(entry.previousVersion) !== JSON.stringify(other.previousVersion)) return false;
  const document = entry.document, expected = other.document;
  if (document == null || expected == null) return document === expected;
  return (Object.keys(document) as (keyof IndexedDocument)[]).every(key => document[key] === expected[key]) &&
   (Object.keys(expected) as (keyof IndexedDocument)[]).every(key => document[key] === expected[key]);
 });
}
