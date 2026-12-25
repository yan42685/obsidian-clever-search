import { yieldToSearch } from "./yield-to-search";
import {
	withMeasuredContentSize,
	estimateDocumentSourceBytes,
} from "./append-planner";
import type { IndexedDocument } from "src/globals/search-types";
import { buildIndexedSnapshotRequestKey } from "src/services/search/shared/file-snapshot-store";
import {
	MissingIndexedTextSnapshotsError,
	MissingResidentShardArtifactsError,
	type ActiveShardIndexedSnapshotReader,
} from "./active-document-source";
import {
	isMissingActiveDocumentSourceError,
	planActiveOverlayFold,
	runActiveOverlayFoldMaintenanceJob,
} from "./active-overlay-fold";
import type { ActiveShardColdEvidencePublisher } from "./active-shard-publisher";
import type { CoverageLexicalV3ResidentShardArtifactStore } from "./artifact-loader";
import {
	buildCompactArtifacts,
	type CompactBuildOptions,
	type CompactWorkerPersistence,
} from "./compact/build-client";
import {
	chooseNextCompactPlan,
	commitCompactTempArtifact,
	runCompactMaintenanceHeal,
	type CompactJobManifest,
	type CompactJobManifestStore,
	type CompactTempArtifactStore,
	type CompactTempArtifact,
} from "./compact";
import type { ResidentShard } from "./layout/types";
import type { V3DocumentTokenizer } from "./query";
import { getDocPath } from "./recall";
import { buildShardInvalidationKey } from "./invalidation";
import {
	COMPACT_MAX_INPUT_SOURCE_BYTES,
	isReadableShardState,
	type ResidentShardDescriptor,
} from "./shards";
import {
	reconcileShardInvalidationStaleStats,
	type CoverageLexicalV3ProductionStores,
} from "./stores";

export const DEFAULT_ACTIVE_OVERLAY_FOLD_ENTRY_THRESHOLD = 64;
export const DEFAULT_ACTIVE_OVERLAY_FOLD_SOURCE_BYTES_THRESHOLD =
	4 * 1024 * 1024;

export type CoverageLexicalV3MaintenanceResult = Readonly<{
	stateChanged: boolean;
	gcMs: number;
	orphanArtifactRowsRemoved: number;
	overlayEntriesRemoved: number;
	invalidationsRemoved: number;
	compactTempArtifactsRemoved: number;
	foldMs: number;
	compactMs: number;
	compactJobsHealed: number;
	compactJobsStarted: number;
}>;

export async function runCoverageLexicalV3Maintenance(params: {
	stores: CoverageLexicalV3ProductionStores;
	residentShardArtifactStore: CoverageLexicalV3ResidentShardArtifactStore;
	overlayJournalStore: Parameters<
		typeof planActiveOverlayFold
	>[0]["overlayJournalStore"];
	compactJobStore?: CompactJobManifestStore;
	compactTempArtifactStore?: CompactTempArtifactStore;
	indexedSnapshotReader: ActiveShardIndexedSnapshotReader;
	coldEvidencePublisher?: ActiveShardColdEvidencePublisher;
	tokenizeDocumentText?: V3DocumentTokenizer;
	compactBuildOptions?: CompactBuildOptions;
	now?: number;
	overlayFoldEntryThreshold?: number;
	overlayFoldSourceBytesThreshold?: number;
}): Promise<CoverageLexicalV3MaintenanceResult> {
	const now = params.now ?? Date.now();
	let stateChanged = false;
	let foldMs = 0;
	let compactMs = 0;
	let compactJobsHealed = 0;
	let compactJobsStarted = 0;

	if (
		params.compactJobStore != null &&
		params.compactTempArtifactStore != null
	) {
		const compactHealStartedAt = Date.now();

		const results = await runCompactMaintenanceHeal({
			stores: params.stores,
			residentShardArtifactStore: params.residentShardArtifactStore,
			jobStore: params.compactJobStore,
			tempArtifactStore: params.compactTempArtifactStore,
			overlayJournalStore: params.overlayJournalStore,
			coldEvidencePublisher: params.coldEvidencePublisher,
			now,
		});
		compactMs += Math.max(0, Date.now() - compactHealStartedAt);
		compactJobsHealed += results.filter(
			(result) => result.action !== "retry_later",
		).length;
		stateChanged ||= results.some((result) => result.action !== "retry_later");
	}

	const activeShard = await loadCurrentActiveShard(params.stores);
	if (activeShard != null) {
		const foldPlan = await planActiveOverlayFold({
			overlayJournalStore: params.overlayJournalStore,
			activeShard,
		});
		if (
			foldPlan.overlayEntryCount >=
				(params.overlayFoldEntryThreshold ??
					DEFAULT_ACTIVE_OVERLAY_FOLD_ENTRY_THRESHOLD) ||
			foldPlan.overlaySourceBytes >=
				(params.overlayFoldSourceBytesThreshold ??
					DEFAULT_ACTIVE_OVERLAY_FOLD_SOURCE_BYTES_THRESHOLD)
		) {
			const foldStartedAt = Date.now();
			const result = await runActiveOverlayFoldMaintenanceJob({
				stores: params.stores,
				residentShardArtifactStore: params.residentShardArtifactStore,
				overlayJournalStore: params.overlayJournalStore,
				activeShard,
				indexedSnapshotReader: params.indexedSnapshotReader,
				tokenizeDocumentText: params.tokenizeDocumentText,
				coldEvidencePublisher: params.coldEvidencePublisher,
				compactJobStore: params.compactJobStore,
				compactTempArtifactStore: params.compactTempArtifactStore,
				compactBuildOptions: params.compactBuildOptions,
				now,
			}).catch((error) => {
				if (isMissingActiveDocumentSourceError(error)) {
					return null;
				}
				throw error;
			});
			foldMs += Math.max(0, Date.now() - foldStartedAt);
			stateChanged ||= result != null;
		}
	}

	if (
		params.compactJobStore != null &&
		params.compactTempArtifactStore != null &&
		!params.compactBuildOptions?.signal?.aborted &&
		params.compactBuildOptions?.isCurrent?.() !== false
	) {
		const compactStartedAt = Date.now();
		const compacted = await maybeRunOneCompactJob({
			stores: params.stores,
			residentShardArtifactStore: params.residentShardArtifactStore,
			compactJobStore: params.compactJobStore,
			compactTempArtifactStore: params.compactTempArtifactStore,
			indexedSnapshotReader: params.indexedSnapshotReader,
			coldEvidencePublisher: params.coldEvidencePublisher,
			tokenizeDocumentText: params.tokenizeDocumentText,
			compactBuildOptions: params.compactBuildOptions,
			now,
		});
		compactMs += Math.max(0, Date.now() - compactStartedAt);
		if (compacted) {
			compactJobsStarted += 1;
			stateChanged = true;
		}
	}

	return {
		stateChanged,
		gcMs: 0,
		orphanArtifactRowsRemoved: 0,
		overlayEntriesRemoved: 0,
		invalidationsRemoved: 0,
		compactTempArtifactsRemoved: 0,
		foldMs,
		compactMs,
		compactJobsHealed,
		compactJobsStarted,
	};
}

async function maybeRunOneCompactJob(params: {
	stores: CoverageLexicalV3ProductionStores;
	residentShardArtifactStore: CoverageLexicalV3ResidentShardArtifactStore;
	compactJobStore: CompactJobManifestStore;
	compactTempArtifactStore: CompactTempArtifactStore;
	indexedSnapshotReader: ActiveShardIndexedSnapshotReader;
	coldEvidencePublisher?: ActiveShardColdEvidencePublisher;
	tokenizeDocumentText?: V3DocumentTokenizer;
	compactBuildOptions?: CompactBuildOptions;
	now: number;
}): Promise<boolean> {
	checkCompactCancelled(params.compactBuildOptions);
	const invalidations = await params.stores.invalidations.loadInvalidations();
	await reconcileShardInvalidationStaleStats({
		stores: params.stores,
		invalidations,
	});
	const registry = await params.stores.shardRegistry.loadRegistry();
	const plan = chooseNextCompactPlan(registry);
	if (plan == null) {
		return false;
	}
	const inputShards = plan.inputShardIds
		.map((shardId) =>
			registry.find((descriptor) => descriptor.shardId === shardId),
		)
		.filter(
			(descriptor): descriptor is ResidentShardDescriptor => descriptor != null,
		);
	if (inputShards.length !== plan.inputShardIds.length) {
		return false;
	}
	const documents = await loadLiveDocumentsForShards({
		shards: inputShards,
		invalidations,
		residentShardArtifactStore: params.residentShardArtifactStore,
		indexedSnapshotReader: params.indexedSnapshotReader,
	}).catch((error) => {
		if (
			error instanceof MissingIndexedTextSnapshotsError ||
			error instanceof MissingResidentShardArtifactsError
		) {
			return null;
		}
		throw error;
	});
	if (documents == null) {
		return false;
	}
	checkCompactCancelled(params.compactBuildOptions);
	if (documents.length === 0) {
		await markCompactInputsGarbage({
			stores: params.stores,
			inputShards,
		});
		return true;
	}
	// Legacy descriptors may underestimate UTF8. Check materialized live source
	// before tokenization rather than starting an unbounded automatic build.
	if (
		documents.reduce((sum, doc) => sum + estimateDocumentSourceBytes(doc), 0) >
		COMPACT_MAX_INPUT_SOURCE_BYTES
	) {
		return false;
	}

	const compactIds = await allocateCompactJobIds({
		registry,
		compactJobStore: params.compactJobStore,
		residentShardArtifactStore: params.residentShardArtifactStore,
		now: params.now,
	});
	const outputShardId = compactIds.outputShardId;
	const outputDescriptor: ResidentShardDescriptor = {
		shardId: outputShardId,
		generation: 1,
		state: "sealed",
		sourceBytes: documents.reduce(
			(sum, document) => sum + estimateDocumentSourceBytes(document),
			0,
		),
		docCount: documents.length,
		createdOrder: Math.min(...inputShards.map((shard) => shard.createdOrder)),
		artifactOwner: outputShardId,
	};
	const job: CompactJobManifest = {
		jobId: compactIds.jobId,
		kind: plan.kind,
		inputShardIds: plan.inputShardIds,
		outputShardId,
		status: "building",
		createdAt: params.now,
		updatedAt: params.now,
	};
	await params.compactJobStore.saveJob(job);
	// Until ready_to_commit is durable, cancellation leaves only discardable output.
	let ready = false;
	let workerPersistence: CompactWorkerPersistence | undefined;
	try {
		const artifacts = await buildCompactArtifacts(
			documents,
			outputDescriptor,
			params.tokenizeDocumentText,
			{
				...params.compactBuildOptions,
				jobId: job.jobId,
				createdAt: params.now,
			},
		);
		workerPersistence = artifacts.workerPersistence;
		const tempArtifact: CompactTempArtifact = {
			jobId: job.jobId,
			outputShardId,
			outputDescriptor,
			shard: {
				shardId: outputShardId,
				generation: outputDescriptor.generation,
				base: { ...artifacts.base, fuzzyRescue: artifacts.fuzzyRescueIndex },
			},
			bodyEvidenceRows: artifacts.bodyEvidenceRows,
			hanDocEvidenceRows: artifacts.hanDocEvidenceRows,
			hanBodyEvidenceRows: artifacts.hanBodyEvidenceRows,
			createdAt: params.now,
		};
		checkCompactCancelled(params.compactBuildOptions);
		if (!workerPersistence) {
			await params.compactTempArtifactStore.saveTempArtifact(tempArtifact);
		}
		await yieldToSearch();
		checkCompactCancelled(params.compactBuildOptions);
		// The edit queue remains serialized on the host. Reject a changed input view
		// anyway, before writing the durable intent that recovery is allowed to finish.
		const currentRegistry = await params.stores.shardRegistry.loadRegistry();
		const currentInvalidations =
			await params.stores.invalidations.loadInvalidations();
		if (
			!compactInputsMatch(inputShards, currentRegistry) ||
			compactInvalidationKeys(inputShards, invalidations) !==
				compactInvalidationKeys(inputShards, currentInvalidations)
		) {
			throw new Error("Compact inputs changed before commit");
		}
		checkCompactCancelled(params.compactBuildOptions);
		const readyJob = {
			...job,
			status: "ready_to_commit" as const,
			updatedAt: params.now,
		};
		await params.compactJobStore.saveJob(readyJob);
		ready = true;
		workerPersistence?.markReady();
		// Durable intent is the commit boundary. Once crossed, finish the original
		// cold -> resident -> registry -> committed order, including during unload.
		const committed = await commitCompactTempArtifact({
			stores: params.stores,
			residentShardArtifactStore: params.residentShardArtifactStore,
			jobStore: params.compactJobStore,
			tempArtifactStore: params.compactTempArtifactStore,
			tempArtifact,
			workerPersistence,
			job: readyJob,
			outputDescriptor,
			coldEvidencePublisher: params.coldEvidencePublisher,
			now: params.now,
		});
		return committed.committed;
	} catch (error) {
		if (!ready) {
			workerPersistence?.dispose();
			// Save abort first; a crash while deleting the temp cannot resurrect intent.
			await params.compactJobStore.saveJob({
				...job,
				status: "aborted",
				updatedAt: Date.now(),
			});
			await params.compactTempArtifactStore.removeTempArtifact(job.jobId);
		}
		throw error;
	} finally {
		workerPersistence?.dispose();
	}
}

function checkCompactCancelled(options?: CompactBuildOptions): void {
	if (options?.signal?.aborted) throw new Error("Compact cancelled");
	if (options?.isCurrent?.() === false)
		throw new Error("Compact configuration changed");
}

function compactInputsMatch(
	inputs: readonly ResidentShardDescriptor[],
	registry: readonly ResidentShardDescriptor[],
): boolean {
	return inputs.every((input) =>
		registry.some(
			(current) =>
				current.shardId === input.shardId &&
				current.generation === input.generation &&
				current.artifactOwner === input.artifactOwner &&
				current.state === "sealed" &&
				current.docCount === input.docCount &&
				current.sourceBytes === input.sourceBytes,
		),
	);
}

function compactInvalidationKeys(
	inputs: readonly ResidentShardDescriptor[],
	invalidations: readonly {
		shardId: string;
		shardGeneration: number;
		docRef: number;
		docGeneration: number;
	}[],
): string {
	const ids = new Set(inputs.map((input) => input.shardId));
	return [
		...new Set(
			invalidations
				.filter((entry) => ids.has(entry.shardId))
				.map(buildShardInvalidationKey),
		),
	]
		.sort()
		.join("|");
}

async function allocateCompactJobIds(params: {
	registry: readonly ResidentShardDescriptor[];
	compactJobStore: CompactJobManifestStore;
	residentShardArtifactStore: CoverageLexicalV3ResidentShardArtifactStore;
	now: number;
}): Promise<Readonly<{ jobId: string; outputShardId: string }>> {
	const jobs = await params.compactJobStore.loadJobs();
	const usedShardIds = new Set([
		...params.registry.map((descriptor) => descriptor.shardId),
		...jobs.map((job) => job.outputShardId),
	]);
	const usedJobIds = new Set(jobs.map((job) => job.jobId));
	for (let attempt = 0; ; attempt += 1) {
		const suffix = attempt === 0 ? "" : `-${attempt}`;
		const outputShardId = `sealed-compact-${params.now}${suffix}`;
		const jobId = `compact-${params.now}${suffix}`;
		if (
			!usedShardIds.has(outputShardId) &&
			!usedJobIds.has(jobId) &&
			!(await compactArtifactExists(
				params.residentShardArtifactStore,
				outputShardId,
			))
		) {
			return { jobId, outputShardId };
		}
	}
}

async function compactArtifactExists(
	residentShardArtifactStore: CoverageLexicalV3ResidentShardArtifactStore,
	outputShardId: string,
): Promise<boolean> {
	return (
		(await residentShardArtifactStore.loadResidentShard({
			shardId: outputShardId,
			generation: 1,
			state: "sealed",
			sourceBytes: 0,
			docCount: 0,
			createdOrder: 0,
			artifactOwner: outputShardId,
		})) != null
	);
}

async function markCompactInputsGarbage(params: {
	stores: CoverageLexicalV3ProductionStores;
	inputShards: readonly ResidentShardDescriptor[];
}): Promise<void> {
	await params.stores.shardRegistry.updateShards(
		params.inputShards.map((shard) => ({
			...shard,
			state: "garbage" as const,
		})),
	);
}

async function loadCurrentActiveShard(
	stores: CoverageLexicalV3ProductionStores,
): Promise<ResidentShardDescriptor | null> {
	const registry = await stores.shardRegistry.loadRegistry();
	return (
		registry
			.filter((descriptor) => isReadableShardState(descriptor.state))
			.find((descriptor) => descriptor.state === "active") ?? null
	);
}

async function loadLiveDocumentsForShards(params: {
	shards: readonly ResidentShardDescriptor[];
	invalidations: readonly {
		shardId: string;
		shardGeneration: number;
		docRef: number;
		docGeneration: number;
	}[];
	residentShardArtifactStore: CoverageLexicalV3ResidentShardArtifactStore;
	indexedSnapshotReader: ActiveShardIndexedSnapshotReader;
}): Promise<readonly IndexedDocument[]> {
	const documents: IndexedDocument[] = [];
	const missingRefs: Array<{
		path: string;
		generation: number;
		docRef: number;
	}> = [];
	const invalidatedKeys = new Set(
		params.invalidations.map((entry) => buildShardInvalidationKey(entry)),
	);
	for (const descriptor of params.shards) {
		const shard =
			await params.residentShardArtifactStore.loadResidentShard(descriptor);
		if (shard == null) {
			throw new MissingResidentShardArtifactsError([
				{
					shardId: descriptor.shardId,
					generation: descriptor.generation,
					artifactOwner: descriptor.artifactOwner,
				},
			]);
		}
		const refs = extractLiveDocumentRefs(shard, invalidatedKeys);
		for (let offset = 0; offset < refs.length; offset += 64) {
			const batchRefs = refs.slice(offset, offset + 64);
			const [textsByPath, metadataByPath] = await Promise.all([
				params.indexedSnapshotReader.readIndexedTextSnapshots(batchRefs),
				params.indexedSnapshotReader.readIndexedMetadata(batchRefs),
			]);
			for (const ref of batchRefs) {
				const requestKey = buildIndexedSnapshotRequestKey(ref);
				const text = textsByPath.get(requestKey);
				if (text == null) {
					missingRefs.push(ref);
					continue;
				}
				const metadata = metadataByPath.get(requestKey);
				documents.push(
					withMeasuredContentSize({
						docRef: ref.docRef,
						path: ref.path,
						generation: ref.generation,

						basename: basenameOfPath(ref.path),
						folder: folderOfPath(ref.path),
						content: text.text,
						aliases: metadata?.aliasesText ?? "",
						tags: metadata?.tagsText ?? "",
						headings: metadata?.headingsText ?? "",
					}),
				);
			}
			await yieldToSearch();
		}
	}
	if (missingRefs.length > 0) {
		throw new MissingIndexedTextSnapshotsError(missingRefs);
	}
	return documents;
}

function extractLiveDocumentRefs(
	shard: ResidentShard,
	invalidatedKeys: ReadonlySet<string>,
): ReadonlyArray<{ path: string; generation: number; docRef: number }> {
	const refs: Array<{ path: string; generation: number; docRef: number }> = [];
	for (let docId = 0; docId < shard.base.docTable.docCount; docId += 1) {
		const docRef = shard.base.docTable.docRefsByDocId[docId] ?? 0;
		const generation = shard.base.docTable.generationByDocId[docId] ?? 0;
		if (
			invalidatedKeys.has(
				buildShardInvalidationKey({
					shardId: shard.shardId,
					shardGeneration: shard.generation,
					docRef,
					docGeneration: generation,
				}),
			)
		) {
			continue;
		}
		refs.push({
			path: getDocPath(shard.base, docId),
			generation,
			docRef,
		});
	}
	return refs;
}

function basenameOfPath(path: string): string {
	const fileName = path.split("/").pop() ?? path;
	return fileName.replace(/\.md$/iu, "");
}

function folderOfPath(path: string): string {
	const lastSlash = path.lastIndexOf("/");
	return lastSlash <= 0 ? "" : path.slice(0, lastSlash);
}
