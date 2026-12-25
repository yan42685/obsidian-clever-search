import type { ActiveOverlayJournalStore } from "../active-overlay-journal";
import type { CompactWorkerPersistence } from "./build-client";
import { yieldToSearch } from "../yield-to-search";
import type { CoverageLexicalV3ResidentShardArtifactStore } from "../artifact-loader";
import type { ActiveShardColdEvidencePublisher } from "../active-shard-publisher";
import type { ResidentShardDescriptor } from "../shards";
import type { CoverageLexicalV3ProductionStores } from "../stores";
import { planCompactMaintenanceHeal } from "./heal";
import type { CompactJobManifest } from "./types";
import type {
	CompactJobManifestStore,
	CompactTempArtifactStore,
	CompactTempArtifact,
} from "./stores";

export type CompactCommitResult = Readonly<{
	committed: boolean;
	job: CompactJobManifest;
	commitMs: number;
}>;

export async function commitCompactTempArtifact(params: {
	stores: CoverageLexicalV3ProductionStores;
	residentShardArtifactStore: CoverageLexicalV3ResidentShardArtifactStore;
	jobStore: CompactJobManifestStore;
	tempArtifactStore: CompactTempArtifactStore;
	job: CompactJobManifest;
	outputDescriptor: ResidentShardDescriptor;
	tempArtifact?: CompactTempArtifact;
	workerPersistence?: CompactWorkerPersistence;
	coldEvidencePublisher?: ActiveShardColdEvidencePublisher;
	overlayJournalStore?: ActiveOverlayJournalStore;
	now?: number;
}): Promise<CompactCommitResult> {
	const startedAt = Date.now();
	const tempArtifact =
		params.tempArtifact ??
		(await params.tempArtifactStore.loadTempArtifact(params.job.jobId));
	if (
		tempArtifact == null ||
		tempArtifact.jobId !== params.job.jobId ||
		tempArtifact.outputShardId !== params.job.outputShardId ||
		tempArtifact.shard.shardId !== params.outputDescriptor.shardId ||
		tempArtifact.shard.generation !== params.outputDescriptor.generation
	) {
		const failedJob = updateJob(params.job, "failed", params.now);
		await params.jobStore.saveJob(failedJob);
		return {
			committed: false,
			job: failedJob,
			commitMs: Date.now() - startedAt,
		};
	}
	await yieldToSearch();
	if (params.workerPersistence) {
		await params.workerPersistence.publishCold();
	} else {
		await publishTempArtifactColdEvidence(params.coldEvidencePublisher, tempArtifact);
	}
	await yieldToSearch();
	if (params.workerPersistence) {
		await params.workerPersistence.publishResident();
		params.residentShardArtifactStore.rememberPersistedResidentShardArtifact?.(
			params.outputDescriptor, tempArtifact.shard,
		);
	} else {
		await params.residentShardArtifactStore.publishResidentShardArtifact({
			descriptor: params.outputDescriptor,
			shard: tempArtifact.shard,
			createdAt: params.now ?? Date.now(),
		});
	}
	await yieldToSearch();
	const registry = await params.stores.shardRegistry.loadRegistry();
	const inputShardIds = new Set(params.job.inputShardIds);
	const garbageInputDescriptors = registry
		.filter((shard) => inputShardIds.has(shard.shardId))
		.map((shard) => ({
			...shard,
			state: "garbage" as const,
		}));
	await params.stores.shardRegistry.updateShards([
		...garbageInputDescriptors,
		params.outputDescriptor,
	]);
	await removeFoldedOverlayEntries(params);
	const committedJob = updateJob(params.job, "committed", params.now, {
		commitMs: Date.now() - startedAt,
	});
	await params.jobStore.saveJob(committedJob);
	return {
		committed: true,
		job: committedJob,
		commitMs: Date.now() - startedAt,
	};
}

export async function runCompactGc(params: {
	stores: CoverageLexicalV3ProductionStores;
	residentShardArtifactStore: CoverageLexicalV3ResidentShardArtifactStore;
	jobStore: CompactJobManifestStore;
	tempArtifactStore: CompactTempArtifactStore;
	job: CompactJobManifest;
}): Promise<void> {
	const registry = await params.stores.shardRegistry.loadRegistry();
	const garbage = registry.filter(
		(shard) =>
			shard.state === "garbage" &&
			params.job.inputShardIds.includes(shard.shardId) &&
			shard.shardId !== params.job.outputShardId,
	);
	for (const shard of garbage) {
		await params.residentShardArtifactStore.removeResidentShardArtifact(shard);
		await params.stores.shardRegistry.removeShards([shard.shardId]);
	}
	await params.tempArtifactStore.removeTempArtifact(params.job.jobId);
	await params.jobStore.removeJob(params.job.jobId);
}

export type CompactMaintenanceExecutorResult = Readonly<{
	action: "aborted" | "committed" | "gc" | "retry_later";
	jobId: string;
}>;

export async function runCompactMaintenanceHeal(params: {
	stores: CoverageLexicalV3ProductionStores;
	residentShardArtifactStore: CoverageLexicalV3ResidentShardArtifactStore;
	jobStore: CompactJobManifestStore;
	tempArtifactStore: CompactTempArtifactStore;
	outputDescriptorsByJobId?: ReadonlyMap<string, ResidentShardDescriptor>;
	coldEvidencePublisher?: ActiveShardColdEvidencePublisher;
	overlayJournalStore?: ActiveOverlayJournalStore;
	now?: number;
	/** The production host collects committed inputs only after old readers release. */
	deferCommittedGc?: boolean;
}): Promise<readonly CompactMaintenanceExecutorResult[]> {
	const jobs = await params.jobStore.loadJobs();
	const registry = await params.stores.shardRegistry.loadRegistry();
	const results: CompactMaintenanceExecutorResult[] = [];
	for (const job of jobs) {
		const action = planCompactMaintenanceHeal(job, registry);
		if (action.type === "abort_temp_output") {
			await params.tempArtifactStore.removeTempArtifact(job.jobId);
			await params.jobStore.saveJob(updateJob(job, "aborted", params.now));
			results.push({ action: "aborted", jobId: job.jobId });
		} else if (action.type === "complete_commit") {
			if (compactOutputAlreadyVisible(job, registry)) {
				await markCompactInputsGarbage(params.stores, job);
				await removeFoldedOverlayEntries({ ...params, job });
				await params.jobStore.saveJob(updateJob(job, "committed", params.now));
				results.push({ action: "committed", jobId: job.jobId });
				continue;
			}
			const tempArtifact = await params.tempArtifactStore.loadTempArtifact(
				job.jobId,
			);
			const outputDescriptor =
				params.outputDescriptorsByJobId?.get(job.jobId) ??
				tempArtifact?.outputDescriptor;
			if (outputDescriptor == null || tempArtifact == null) {
				await params.jobStore.saveJob(updateJob(job, "failed", params.now));
				results.push({ action: "retry_later", jobId: job.jobId });
				continue;
			}
			const result = await commitCompactTempArtifact({
				...params,
				job,
				outputDescriptor,
				tempArtifact,
			});
			results.push({
				action: result.committed ? "committed" : "retry_later",
				jobId: job.jobId,
			});
		} else if (action.type === "resume_gc") {
			if (params.deferCommittedGc) continue;
			await runCompactGc({ ...params, job });
			results.push({ action: "gc", jobId: job.jobId });
		} else {
			results.push({ action: "retry_later", jobId: job.jobId });
		}
	}
	return results;
}

async function markCompactInputsGarbage(
	stores: CoverageLexicalV3ProductionStores,
	job: CompactJobManifest,
): Promise<void> {
	if (job.fold != null) return;
	const registry = await stores.shardRegistry.loadRegistry();
	const inputShardIds = new Set(job.inputShardIds);
	await stores.shardRegistry.updateShards(
		registry
			.filter((shard) => inputShardIds.has(shard.shardId))
			.map((shard) => ({ ...shard, state: "garbage" as const })),
	);
}

function compactOutputAlreadyVisible(
	job: CompactJobManifest,
	registry: readonly ResidentShardDescriptor[],
): boolean {
	return registry.some(
		(shard) =>
			shard.shardId === job.outputShardId &&
			(job.fold == null || shard.generation === job.fold.outputGeneration) &&
			(shard.state === "active" ||
				shard.state === "sealing" ||
				shard.state === "sealed"),
	);
}

async function publishTempArtifactColdEvidence(
	publisher: ActiveShardColdEvidencePublisher | undefined,
	tempArtifact: NonNullable<
		Awaited<ReturnType<CompactTempArtifactStore["loadTempArtifact"]>>
	>,
): Promise<void> {
	if (publisher == null) {
		return;
	}
	for (const [rows, publish] of [
		[tempArtifact.bodyEvidenceRows, publisher.publishBodyEvidence],
		[tempArtifact.hanDocEvidenceRows, publisher.publishHanDocEvidence],
		[tempArtifact.hanBodyEvidenceRows, publisher.publishHanBodyEvidence],
	] as const) {
		if (publish == null || rows == null) continue;
		for (let offset = 0; offset < rows.length; offset += 64) {
			await (publish as (rows: readonly unknown[]) => Promise<void>).call(
				publisher,
				rows.slice(offset, offset + 64),
			);
			await yieldToSearch();
		}
	}
}

function updateJob(
	job: CompactJobManifest,
	status: CompactJobManifest["status"],
	now = Date.now(),
	stats?: Partial<NonNullable<CompactJobManifest["stats"]>>,
): CompactJobManifest {
	return {
		...job,
		status,
		updatedAt: now,
		stats: stats == null ? job.stats : { ...job.stats, ...stats },
	};
}

async function removeFoldedOverlayEntries(params: {
 job: CompactJobManifest;
 overlayJournalStore?: ActiveOverlayJournalStore;
}): Promise<void> {
 if (params.job.fold == null) return;
 if (params.overlayJournalStore == null) throw new Error("Fold recovery requires overlay journal store");
 await params.overlayJournalStore.removeEntries(params.job.fold.overlayEntryIds);
}
