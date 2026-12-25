import type {
	CoverageLexicalV3CompactJobManifestRow,
	CoverageLexicalV3CompactTempArtifactRow,
	LexicalBodyEvidenceRow,
	LexicalHanBodyEvidenceRow,
	LexicalHanDocEvidenceRow,
} from "src/services/database/database";
import type { ResidentBase, ResidentIndexView } from "./layout/types";
import { yieldToSearch } from "./yield-to-search";
import type { ActiveOverlayJournalRow } from "./active-overlay-journal";
import { buildOverlayColdEvidenceShardId, buildOverlayShardId } from "./active-overlay-journal";
import type { CoverageLexicalV3ResidentShardArtifactRow } from "./artifact-loader";
import {
	buildLexicalBlockEvidenceRowId,
	buildLexicalDocEvidenceRowId,
} from "../shared/file-snapshot-store";
import type { CoverageLexicalV3SnapshotManifest } from "./snapshot";
import { isReadableShardState, type ResidentShardDescriptor } from "./shards";
import type {
	CoverageLexicalV3InvalidationRow,
	CoverageLexicalV3ShardRegistryRow,
} from "./stores";

type GcKeyPage = Readonly<{
	limit: (count: number) => GcKeyPage;
	primaryKeys: () => Promise<string[]>;
}>;

type GcTable<Row extends Record<string, unknown>, Key extends string> = Readonly<{
	toArray: () => Promise<Row[]>;
	get?: (key: Key) => Promise<Row | undefined>;
	orderBy?: (index: string) => GcKeyPage;
	where?: (index: string) => Readonly<{ above: (key: string) => GcKeyPage }>;
	delete: (key: Key) => Promise<unknown>;
}>;

export type CoverageLexicalV3StorageGcTables = Readonly<{
	residentShardArtifacts: GcTable<CoverageLexicalV3ResidentShardArtifactRow, string>;
	snapshotManifests: GcTable<CoverageLexicalV3SnapshotManifest, string>;
	shardRegistry: GcTable<CoverageLexicalV3ShardRegistryRow, string>;
	activeOverlayJournal: GcTable<ActiveOverlayJournalRow, string>;
	invalidations: GcTable<CoverageLexicalV3InvalidationRow, string>;
	compactJobs: GcTable<CoverageLexicalV3CompactJobManifestRow, string>;
	compactTempArtifacts: GcTable<CoverageLexicalV3CompactTempArtifactRow, string>;
	lexicalBodyEvidence?: GcTable<LexicalBodyEvidenceRow, string>;
	lexicalHanDocEvidence?: GcTable<LexicalHanDocEvidenceRow, string>;
	lexicalHanBodyEvidence?: GcTable<LexicalHanBodyEvidenceRow, string>;
}>;

export type CoverageLexicalV3StorageGcResult = Readonly<{
	gcMs: number;
	orphanArtifactRowsRemoved: number;
	snapshotManifestsRemoved: number;
	overlayEntriesRemoved: number;
	invalidationsRemoved: number;
	compactTempArtifactsRemoved: number;
	coldEvidenceRowsRemoved: number;
	deleteBudgetExhausted: boolean;
}>;

export async function runCoverageLexicalV3StorageGc(params: {
	tables: CoverageLexicalV3StorageGcTables;
	maxRowsToDelete?: number;
	/** The already loaded immutable view; old databases need no metadata migration. */
	residentIndexView?: ResidentIndexView | null;
	isCurrent?: () => boolean;
}): Promise<CoverageLexicalV3StorageGcResult> {
	const startedAt = Date.now();
	const maxRowsToDelete = params.maxRowsToDelete ?? 256;
	let remainingDeletes = Math.max(0, maxRowsToDelete);
	const deleteIfBudgetAllows = async <Row extends Record<string, unknown>>(
		rows: readonly Row[],
		table: GcTable<Row, string>,
		keyOf: (row: Row) => string,
	): Promise<number> => {
		let deleted = 0;
		for (const row of rows) {
			if (remainingDeletes <= 0 || params.isCurrent?.() === false) {
				break;
			}
			await table.delete(keyOf(row));
			remainingDeletes -= 1;
			deleted += 1;
		}
		return deleted;
	};

	const [
		snapshotManifests,
		registryRows,
		overlayRows,
		invalidationRows,
		compactJobs,
	] = await Promise.all([
		params.tables.snapshotManifests.toArray(),
		params.tables.shardRegistry.toArray(),
		params.tables.activeOverlayJournal.toArray(),
		params.tables.invalidations.toArray(),
		params.tables.compactJobs.toArray(),
	]);

	const latestCommitted = latestCommittedSnapshot(snapshotManifests);
	const readableRegistry = registryRows.filter((descriptor) =>
		isReadableShardState(descriptor.state),
	);
	const readableManifestShards =
		latestCommitted?.shardDescriptors.filter((descriptor) =>
			isReadableShardState(descriptor.state),
		) ?? [];
	const readableShardKeys = new Set([
		...readableRegistry.map(shardKey),
		...readableManifestShards.map(shardKey),
	]);
	const rootedArtifactIds = new Set([
		...readableRegistry.map(artifactRowIdForDescriptor),
		...(latestCommitted?.artifactRefs.map(
			(ref) => `${ref.artifactOwner}@${ref.generation}`,
		) ?? []),
	]);
	const activeShardDescriptors = [
		...readableRegistry.filter((descriptor) => descriptor.state === "active"),
		...readableManifestShards.filter((descriptor) => descriptor.state === "active"),
	];
	const activeShardKeys = new Set(activeShardDescriptors.map(shardKey));
	// Snapshot overlay refs are an integrity floor, not the replay upper bound:
	// restore replays the whole active-shard tail for the committed snapshot.
	const latestReferencedOverlayEntryIds = new Set(
		latestCommitted?.overlayJournalRefs.map((ref) => ref.entryId) ?? [],
	);
	const keptOverlayRows = overlayRows.filter(
		(row) =>
			activeShardKeys.has(
				shardKeyFromParts(row.activeShardId, row.activeShardGeneration),
			) || latestReferencedOverlayEntryIds.has(row.id),
	);
	const overlayShardKeys = new Set(
		keptOverlayRows.map((row) =>
			shardKeyFromParts(
				buildOverlayShardId(row.activeShardId),
				row.activeShardGeneration,
			),
		),
	);
	// Root only the latest durable prefix for each active generation. Old prefixes
	// are collected by the existing host reader-lease guard after publication.
	const overlayPrefixes = new Map<string, typeof keptOverlayRows>();
	for (const row of keptOverlayRows) {
		const key = shardKeyFromParts(row.activeShardId, row.activeShardGeneration);
		const rows = overlayPrefixes.get(key) ?? [];
		rows.push(row);
		overlayPrefixes.set(key, rows);
	}
	for (const rows of overlayPrefixes.values()) {
		const first = rows[0];
		overlayShardKeys.add(shardKeyFromParts(buildOverlayColdEvidenceShardId({
			activeShardId: first.activeShardId,
			activeShardGeneration: first.activeShardGeneration,
			entries: rows,
		}), first.activeShardGeneration));
	}
	const rootedColdEvidenceShardKeys = new Set([
		...readableShardKeys,
		...overlayShardKeys,
	]);
	const rootedResidentColdEvidenceRowIds = await collectRootedResidentColdEvidenceRowIds({
		descriptors: [...readableRegistry, ...readableManifestShards],
		table: params.tables.residentShardArtifacts,
		view: params.residentIndexView,
		isCurrent: params.isCurrent,
	});
	const rootedInvalidationShardKeys = new Set([
		...readableShardKeys,
		...overlayShardKeys,
	]);

	// A ready output may already have durable cold/resident rows before its registry
	// transaction. Keep them until the existing healer settles the job, including
	// Fold's reused shard ID with a new generation. Terminal jobs do not root outputs.
	const pendingOutputShardIds = new Set(compactJobs
		.filter(job => job.status === "building" || job.status === "ready_to_commit")
		.map(job => job.outputShardId));
	const orphanArtifactRowsRemoved = await scanAndDelete(
		params.tables.residentShardArtifacts,
		key => rootedArtifactIds.has(key) || [...pendingOutputShardIds].some(id => key.startsWith(id + "@")),
		row => rootedArtifactIds.has(row.id) || pendingOutputShardIds.has(row.shardId),
		row => row.id,
	);
	const snapshotManifestsRemoved = await deleteIfBudgetAllows(
		snapshotManifests.filter(
			(manifest) =>
				manifest.status !== "committed" ||
				(latestCommitted != null &&
					manifest.status === "committed" &&
					manifest.snapshotId !== latestCommitted.snapshotId),
		),
		params.tables.snapshotManifests,
		(row) => row.snapshotId,
	);
	const keptOverlayIds = new Set(keptOverlayRows.map(row => row.id));
	const overlayEntriesRemoved = await deleteIfBudgetAllows(
		overlayRows.filter((row) => !keptOverlayIds.has(row.id)),
		params.tables.activeOverlayJournal,
		(row) => row.id,
	);
	const invalidationsRemoved = await deleteIfBudgetAllows(
		invalidationRows.filter(
			(row) => !rootedInvalidationShardKeys.has(shardKeyFromParts(row.shardId, row.shardGeneration)),
		),
		params.tables.invalidations,
		(row) => row.id,
	);
	const liveCompactJobIds = new Set(compactJobs
		.filter(job => job.status !== "aborted" && job.status !== "failed")
		.map(job => job.jobId));
	const compactTempArtifactsRemoved = await scanAndDelete(
		params.tables.compactTempArtifacts,
		key => liveCompactJobIds.has(key),
		row => liveCompactJobIds.has(row.jobId),
		row => row.jobId,
	);
	let coldEvidenceRowsRemoved = 0;
	for (const [table, suffixParts] of [
		[params.tables.lexicalBodyEvidence, 4],
		[params.tables.lexicalHanDocEvidence, 3],
		[params.tables.lexicalHanBodyEvidence, 4],
	] as const) {
		if (table == null) continue;
		const keep = (row: { id: string; shardId: string; shardGeneration: number }) =>
			pendingOutputShardIds.has(row.shardId) || shouldKeepColdEvidenceRow({
				row, rootedShardKeys: rootedColdEvidenceShardKeys,
				overlayShardKeys, rootedResidentRowIds: rootedResidentColdEvidenceRowIds,
			});
		coldEvidenceRowsRemoved += await scanAndDelete(
			table as GcTable<LexicalBodyEvidenceRow, string>,
			key => {
				// IDs have a fixed numeric suffix; shard IDs themselves can contain ':'.
				const parts = key.split(":");
				const shardId = parts.slice(0, -suffixParts).join(":");
				const shardGeneration = Number(parts[parts.length - suffixParts]);
				return keep({ id: key, shardId, shardGeneration });
			}, keep, row => row.id,
		);
	}

	async function scanAndDelete<Row extends Record<string, unknown>>(
		table: GcTable<Row, string>, keepKey: (key: string) => boolean,
		keepRow: (row: Row) => boolean, keyOf: (row: Row) => string,
	): Promise<number> {
		if (remainingDeletes <= 0 || params.isCurrent?.() === false) return 0;
		if (table.orderBy == null || table.where == null) {
			// Compatibility for non-Dexie adapters. Production and old Dexie schemas
			// both support primary-key pages, with no value deserialization.
			return deleteIfBudgetAllows((await table.toArray()).filter(row => !keepRow(row)), table, keyOf);
		}
		let after: string | undefined;
		let deleted = 0;
		while (remainingDeletes > 0 && params.isCurrent?.() !== false) {
			await yieldToSearch();
			if (params.isCurrent?.() === false) break;
			const page = after == null ? table.orderBy(":id") : table.where(":id").above(after);
			const keys = await page.limit(256).primaryKeys();
			if (keys.length === 0 || params.isCurrent?.() === false) break;
			for (const key of keys) {
				if (remainingDeletes <= 0 || params.isCurrent?.() === false) break;
				if (keepKey(key)) continue;
				await table.delete(key);
				remainingDeletes -= 1;
				deleted += 1;
			}
			after = keys[keys.length - 1];
			if (keys.length < 256) break;
		}
		return deleted;
	}
	return {
		gcMs: Math.max(0, Date.now() - startedAt),
		orphanArtifactRowsRemoved,
		snapshotManifestsRemoved,
		overlayEntriesRemoved,
		invalidationsRemoved,
		compactTempArtifactsRemoved,
		coldEvidenceRowsRemoved,
		deleteBudgetExhausted: remainingDeletes <= 0,
	};
}

function shouldKeepColdEvidenceRow(params: {
	row: { id: string; shardId: string; shardGeneration: number };
	rootedShardKeys: ReadonlySet<string>;
	overlayShardKeys: ReadonlySet<string>;
	rootedResidentRowIds: ReadonlySet<string>;
}): boolean {
	const key = shardKeyFromParts(params.row.shardId, params.row.shardGeneration);
	if (!params.rootedShardKeys.has(key)) {
		return false;
	}
	if (params.overlayShardKeys.has(key)) {
		return true;
	}
	return params.rootedResidentRowIds.has(params.row.id);
}

async function collectRootedResidentColdEvidenceRowIds(params: {
	descriptors: readonly ResidentShardDescriptor[];
	table: GcTable<CoverageLexicalV3ResidentShardArtifactRow, string>;
	view?: ResidentIndexView | null;
	isCurrent?: () => boolean;
}): Promise<ReadonlySet<string>> {
	const ids = new Set<string>();
	const bases = new Map<string, ResidentBase>();
	for (const descriptor of params.view?.shardRegistry ?? []) {
		const shard = params.view?.shards.find(shard => shard.shardId === descriptor.shardId && shard.generation === descriptor.generation);
		if (shard != null) bases.set(artifactRowIdForDescriptor(descriptor), shard.base);
	}
	let fallbackRows: Map<string, CoverageLexicalV3ResidentShardArtifactRow> | undefined;
	const seen = new Set<string>();
	for (const descriptor of params.descriptors) {
		if (params.isCurrent?.() === false) break;
		const id = artifactRowIdForDescriptor(descriptor);
		const descriptorKey = JSON.stringify([shardKey(descriptor), id]);
		if (seen.has(descriptorKey)) continue;
		seen.add(descriptorKey);
		let base = bases.get(id);
		if (base == null) {
			if (params.table.get != null) base = (await params.table.get(id))?.base;
			else {
				fallbackRows ??= new Map((await params.table.toArray()).map(row => [row.id, row]));
				base = fallbackRows.get(id)?.base;
			}
		}

		const docTable = base?.docTable;
		const bodyBlocks = base?.bodyBlocks;
		if (docTable == null || bodyBlocks == null) {
			continue;
		}
		for (let docId = 0; docId < docTable.docCount; docId += 1) {
			if (docId % 256 === 0) {
				await yieldToSearch();
				if (params.isCurrent?.() === false) return ids;
			}
			const docRef = docTable.docRefsByDocId[docId] ?? 0;
			if (!Number.isFinite(docRef) || docRef <= 0) {
				continue;
			}
			const generation = docTable.generationByDocId[docId] ?? 0;
			ids.add(
				buildLexicalDocEvidenceRowId({
					shardId: descriptor.shardId,
					shardGeneration: descriptor.generation,
					docRef,
					generation,
				}),
			);
			const blockStart = docTable.bodyBlockStartByDocId[docId] ?? 0;
			const blockCount = docTable.bodyBlockCountByDocId[docId] ?? 0;
			for (let offset = 0; offset < blockCount; offset += 1) {
				if (offset > 0 && offset % 256 === 0) {
					await yieldToSearch();
					if (params.isCurrent?.() === false) return ids;
				}
				const blockId = blockStart + offset;
				ids.add(
					buildLexicalBlockEvidenceRowId({
						shardId: descriptor.shardId,
						shardGeneration: descriptor.generation,
						docRef,
						generation,
						blockOrdinal: bodyBlocks.blockOrdinalByBlockId[blockId] ?? offset,
					}),
				);
			}
		}
	}
	return ids;
}

function latestCommittedSnapshot(
	manifests: readonly CoverageLexicalV3SnapshotManifest[],
): CoverageLexicalV3SnapshotManifest | undefined {
	return [...manifests]
		.filter((manifest) => manifest.status === "committed")
		.sort(compareSnapshotManifestRecency)
		.at(-1);
}

function compareSnapshotManifestRecency(
	left: CoverageLexicalV3SnapshotManifest,
	right: CoverageLexicalV3SnapshotManifest,
): number {
	const createdAtComparison = left.createdAt - right.createdAt;
	if (createdAtComparison !== 0) {
		return createdAtComparison;
	}
	const leftDefaultOrder = parseDefaultSnapshotOrder(left);
	const rightDefaultOrder = parseDefaultSnapshotOrder(right);
	if (leftDefaultOrder != null && rightDefaultOrder != null) {
		return leftDefaultOrder - rightDefaultOrder;
	}
	return left.snapshotId.localeCompare(right.snapshotId);
}

function parseDefaultSnapshotOrder(
	manifest: CoverageLexicalV3SnapshotManifest,
): number | null {
	const prefix = `v3-snapshot-${manifest.createdAt}`;
	if (manifest.snapshotId === prefix) {
		return 0;
	}
	const suffixPrefix = `${prefix}-`;
	if (!manifest.snapshotId.startsWith(suffixPrefix)) {
		return null;
	}
	const suffix = manifest.snapshotId.slice(suffixPrefix.length);
	return /^\d+$/u.test(suffix) ? Number.parseInt(suffix, 10) : null;
}

function artifactRowIdForDescriptor(descriptor: ResidentShardDescriptor): string {
	return `${descriptor.artifactOwner}@${descriptor.generation}`;
}

function shardKey(descriptor: Pick<ResidentShardDescriptor, "shardId" | "generation">): string {
	return shardKeyFromParts(descriptor.shardId, descriptor.generation);
}

function shardKeyFromParts(shardId: string, generation: number): string {
	return `${shardId}@${generation}`;
}
