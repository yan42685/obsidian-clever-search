import type { IndexedDocument } from "src/globals/search-types";
import Dexie from "dexie";
import type { ExistingShardDocVersion } from "./append-planner";
import {
	buildLexicalBlockEvidenceRowId,
	buildLexicalDocEvidenceRowId,
	type LexicalBodyEvidencePublishRow,
} from "../shared/file-snapshot-store";
import {
	buildResidentHotBaseArtifacts,
	buildResidentHotBaseArtifactsCooperatively,
	type ResidentHotBaseArtifacts,
} from "./build";
import type {
	LexicalHanBodyEvidenceRow,
	LexicalHanDocEvidenceRow,
} from "src/services/database/database";
import type { ShardInvalidationEntry } from "./invalidation";
import type { ResidentShard } from "./layout/types";
import type { V3DocumentTokenizer } from "./query";
import { buildCompactArtifacts, type CompactBuildOptions } from "./compact/build-client";
import { buildDefaultShardDescriptor } from "./shards";
import { measureDocumentContentBytes } from "./append-planner";

export type ActiveOverlayJournalOperation = "append" | "delete";

export type ActiveOverlayJournalEntry = Readonly<{
	id: string;
	sequence: number;
	activeShardId: string;
	activeShardGeneration: number;
	operation: ActiveOverlayJournalOperation;
	document?: IndexedDocument;
	previousVersion?: ExistingShardDocVersion | null;
	sourceBytes: number;
	createdAt: number;
}>;

export type ActiveOverlayJournalStore = Readonly<{
	appendOverlayEntries: (entries: readonly ActiveOverlayJournalEntry[]) => Promise<void>;
	loadActiveOverlayEntries: (params: {
		activeShardId: string;
		activeShardGeneration: number;
	}) => Promise<readonly ActiveOverlayJournalEntry[]>;
	clearActiveOverlayEntries: (params: {
		activeShardId: string;
		activeShardGeneration: number;
	}) => Promise<void>;
	appendEntries: (entries: readonly ActiveOverlayJournalEntry[]) => Promise<void>;
	loadEntries: (params: {
		activeShardId: string;
		activeShardGeneration: number;
	}) => Promise<readonly ActiveOverlayJournalEntry[]>;
	removeEntries: (ids: readonly string[]) => Promise<void>;
	clearEntriesForActiveShard: (params: {
		activeShardId: string;
		activeShardGeneration: number;
	}) => Promise<void>;
}>;

type AsyncOverlayTable<Row, Key> = Readonly<{
	toArray: () => Promise<Row[]>;
	bulkPut: (rows: readonly Row[]) => Promise<unknown>;
	delete: (key: Key) => Promise<unknown>;
	clear: () => Promise<unknown>;
}>;

type AsyncOverlayRangeTable<Row, Key> = AsyncOverlayTable<Row, Key> &
	Readonly<{
		where: (
			index: "[activeShardId+activeShardGeneration+sequence]",
		) => {
			between: (
				lowerBound: readonly [string, number, typeof Dexie.minKey],
				upperBound: readonly [string, number, typeof Dexie.maxKey],
			) => {
				toArray: () => Promise<Row[]>;
				delete: () => Promise<unknown>;
			};
		};
	}>;

type AsyncInvalidationTable<Row> = Readonly<{
	bulkPut: (rows: readonly Row[]) => Promise<unknown>;
}>;

type AsyncTransactionScope = Readonly<{
	transaction: (
		mode: "rw",
		...args: [...unknown[], () => Promise<void>]
	) => Promise<unknown>;
}>;

export type ActiveOverlayJournalRow = ActiveOverlayJournalEntry;
type ActiveOverlayInvalidationRow = ShardInvalidationEntry & Readonly<{ id: string }>;

export type ActiveOverlayResidentArtifacts = Readonly<{
	shard: ResidentShard | null;
	bodyEvidenceRows: readonly LexicalBodyEvidencePublishRow[];
	hanDocEvidenceRows: readonly LexicalHanDocEvidenceRow[];
	hanBodyEvidenceRows: readonly LexicalHanBodyEvidenceRow[];
}>;

export class MemoryActiveOverlayJournalStore implements ActiveOverlayJournalStore {
	private entries: ActiveOverlayJournalEntry[];

	constructor(initialEntries: readonly ActiveOverlayJournalEntry[] = []) {
		this.entries = [...initialEntries];
	}

	async appendEntries(entries: readonly ActiveOverlayJournalEntry[]): Promise<void> {
		await this.appendOverlayEntries(entries);
	}

	async appendOverlayEntries(entries: readonly ActiveOverlayJournalEntry[]): Promise<void> {
		const entryById = new Map(this.entries.map((entry) => [entry.id, entry]));
		for (const entry of entries) {
			entryById.set(entry.id, entry);
		}
		this.entries = [...sortEntries([...entryById.values()])];
	}

	async loadEntries(params: {
		activeShardId: string;
		activeShardGeneration: number;
	}): Promise<readonly ActiveOverlayJournalEntry[]> {
		return await this.loadActiveOverlayEntries(params);
	}

	async loadActiveOverlayEntries(params: {
		activeShardId: string;
		activeShardGeneration: number;
	}): Promise<readonly ActiveOverlayJournalEntry[]> {
		return sortEntries(
			this.entries.filter((entry) => isEntryForActiveShard(entry, params)),
		);
	}

	async removeEntries(ids: readonly string[]): Promise<void> {
		const removedIds = new Set(ids);
		this.entries = this.entries.filter((entry) => !removedIds.has(entry.id));
	}

	async clearEntriesForActiveShard(params: {
		activeShardId: string;
		activeShardGeneration: number;
	}): Promise<void> {
		await this.clearActiveOverlayEntries(params);
	}

	async clearActiveOverlayEntries(params: {
		activeShardId: string;
		activeShardGeneration: number;
	}): Promise<void> {
		this.entries = this.entries.filter((entry) => !isEntryForActiveShard(entry, params));
	}
}

export class DexieActiveOverlayJournalStore implements ActiveOverlayJournalStore {
	constructor(protected readonly table: AsyncOverlayTable<ActiveOverlayJournalRow, string>) {}

	async appendEntries(entries: readonly ActiveOverlayJournalEntry[]): Promise<void> {
		await this.appendOverlayEntries(entries);
	}

	async appendOverlayEntries(entries: readonly ActiveOverlayJournalEntry[]): Promise<void> {
		await this.table.bulkPut([...entries]);
	}

	async loadEntries(params: {
		activeShardId: string;
		activeShardGeneration: number;
	}): Promise<readonly ActiveOverlayJournalEntry[]> {
		return await this.loadActiveOverlayEntries(params);
	}

	async loadActiveOverlayEntries(params: {
		activeShardId: string;
		activeShardGeneration: number;
	}): Promise<readonly ActiveOverlayJournalEntry[]> {
		return sortEntries(
			(await this.table.toArray()).filter((entry) => isEntryForActiveShard(entry, params)),
		);
	}

	async removeEntries(ids: readonly string[]): Promise<void> {
		await Promise.all(ids.map((id) => this.table.delete(id)));
	}

	async clearEntriesForActiveShard(params: {
		activeShardId: string;
		activeShardGeneration: number;
	}): Promise<void> {
		await this.clearActiveOverlayEntries(params);
	}

	async clearActiveOverlayEntries(params: {
		activeShardId: string;
		activeShardGeneration: number;
	}): Promise<void> {
		const removedEntries = (await this.table.toArray()).filter((entry) =>
			isEntryForActiveShard(entry, params),
		);
		await Promise.all(removedEntries.map((entry) => this.table.delete(entry.id)));
	}
}

export class AtomicDexieActiveOverlayJournalStore extends DexieActiveOverlayJournalStore {
	constructor(
		private readonly rangeTable: AsyncOverlayRangeTable<ActiveOverlayJournalRow, string>,
		private readonly invalidationTable: AsyncInvalidationTable<ActiveOverlayInvalidationRow>,
		private readonly transactionScope: AsyncTransactionScope,
	) {
		super(rangeTable);
	}

	async loadActiveOverlayEntries(params: {
		activeShardId: string;
		activeShardGeneration: number;
	}): Promise<readonly ActiveOverlayJournalEntry[]> {
		const entries = await this.rangeTable
			.where("[activeShardId+activeShardGeneration+sequence]")
			.between(
				[params.activeShardId, params.activeShardGeneration, Dexie.minKey],
				[params.activeShardId, params.activeShardGeneration, Dexie.maxKey],
			)
			.toArray();
		return sortEntries(entries);
	}

	async appendOverlayEntriesWithInvalidations(params: {
		entries: readonly ActiveOverlayJournalEntry[];
		invalidations: readonly ShardInvalidationEntry[];
	}): Promise<void> {
		await this.transactionScope.transaction(
			"rw",
			this.table,
			this.invalidationTable,
			async () => {
				await this.appendOverlayEntries(params.entries);
				if (params.invalidations.length > 0) {
					await this.invalidationTable.bulkPut(
						params.invalidations.map(toInvalidationRow),
					);
				}
			},
		);
	}

	async clearActiveOverlayEntries(params: {
		activeShardId: string;
		activeShardGeneration: number;
	}): Promise<void> {
		await this.transactionScope.transaction("rw", this.rangeTable, async () => {
			await this.rangeTable
				.where("[activeShardId+activeShardGeneration+sequence]")
				.between(
					[params.activeShardId, params.activeShardGeneration, Dexie.minKey],
					[params.activeShardId, params.activeShardGeneration, Dexie.maxKey],
				)
				.delete();
		});
	}
}

export function createDexieActiveOverlayJournalStore(
	table: AsyncOverlayTable<ActiveOverlayJournalRow, string>,
): ActiveOverlayJournalStore {
	return new DexieActiveOverlayJournalStore(table);
}

export function createAtomicDexieActiveOverlayJournalStore(params: {
	overlayTable: AsyncOverlayRangeTable<ActiveOverlayJournalRow, string>;
	invalidationTable: AsyncInvalidationTable<ActiveOverlayInvalidationRow>;
	transactionScope: AsyncTransactionScope;
}): ActiveOverlayJournalStore {
	return new AtomicDexieActiveOverlayJournalStore(
		params.overlayTable,
		params.invalidationTable,
		params.transactionScope,
	);
}

export function buildActiveOverlayJournalEntryId(params: {
	activeShardId: string;
	activeShardGeneration: number;
	sequence: number;
}): string {
	return `${params.activeShardId}@${params.activeShardGeneration}:${params.sequence}`;
}

export function buildOverlayResidentShard(params: {
	activeShardId: string;
	activeShardGeneration: number;
	entries: readonly ActiveOverlayJournalEntry[];
	tokenizeDocumentText?: V3DocumentTokenizer;
}): ResidentShard | null {
	return buildOverlayResidentArtifacts(params).shard;
}

export function buildOverlayResidentArtifacts(params: {
	activeShardId: string;
	activeShardGeneration: number;
	entries: readonly ActiveOverlayJournalEntry[];
	tokenizeDocumentText?: V3DocumentTokenizer;
	buildOptions?: CompactBuildOptions;
}): ActiveOverlayResidentArtifacts {
	const documents = materializeOverlayDocuments(params.entries);
	if (documents.length === 0) {
		return {
			shard: null,
			bodyEvidenceRows: [],
			hanDocEvidenceRows: [],
			hanBodyEvidenceRows: [],
		};
	}
	const artifacts = buildResidentHotBaseArtifacts(documents, params.tokenizeDocumentText);
	return assembleOverlayResidentArtifacts(params, artifacts);
}

/** Keep ordinary edits on the cooperative main-thread path; move only overlays
 * whose final materialized shape can create a long synchronous preparation task. */
export const OVERLAY_WORKER_ROUTE_THRESHOLDS = {
	maxDocumentBytes: 256 * 1024,
	maxTotalBytes: 512 * 1024,
	maxDocumentCount: 256,
} as const;

/** Keep journal materialization and evidence remapping identical to the synchronous path. */
export async function buildOverlayResidentArtifactsCooperatively(
	params: Parameters<typeof buildOverlayResidentArtifacts>[0],
	isCancelled: () => boolean = () => false,
): Promise<ActiveOverlayResidentArtifacts> {
	const documents = materializeOverlayDocuments(params.entries);
	if (documents.length === 0) return { shard: null, bodyEvidenceRows: [], hanDocEvidenceRows: [], hanBodyEvidenceRows: [] };
	if (isCancelled()) throw new Error("Lexical build cancelled");
	// Reuse the production build worker and tokenizer; a single prepare/tokenize call
	// cannot yield internally. No storage session: journal publication remains owned by the caller.
	const buildOptions = params.buildOptions;
	const workerRoute = buildOptions?.routeByOverlaySize !== true ||
		shouldRouteOverlayToWorker(documents);
	const workerConfig = workerRoute ? buildOptions?.config : undefined;
	const artifacts = workerConfig == null
		? await buildResidentHotBaseArtifactsCooperatively(documents, params.tokenizeDocumentText, isCancelled)
		: await buildCompactArtifacts(documents, buildDefaultShardDescriptor({
			shardId: buildOverlayColdEvidenceShardId(params), generation: params.activeShardGeneration,
		}), params.tokenizeDocumentText, { config: workerConfig,
			jiebaBinary: buildOptions?.jiebaBinary, signal: buildOptions?.signal,
			factory: buildOptions?.factory, timeoutMs: buildOptions?.timeoutMs });
	if (isCancelled()) throw new Error("Lexical build cancelled");
	return assembleOverlayResidentArtifacts(params, artifacts);
}

function shouldRouteOverlayToWorker(documents: readonly IndexedDocument[]): boolean {
	if (documents.length > OVERLAY_WORKER_ROUTE_THRESHOLDS.maxDocumentCount) return true;
	let totalBytes = 0;
	for (const document of documents) {
		// `size` is already the source byte count when available. Avoid re-encoding
		//正文 just to choose a route; content.length is a conservative UTF-16 bound.
		const bytes = Math.max(
			document.size ?? 0,
			document.content == null ? 0 : measureDocumentContentBytes(document),
		);
		if (bytes > OVERLAY_WORKER_ROUTE_THRESHOLDS.maxDocumentBytes) return true;
		totalBytes += bytes;
		if (totalBytes > OVERLAY_WORKER_ROUTE_THRESHOLDS.maxTotalBytes) return true;
	}
	return false;
}

function assembleOverlayResidentArtifacts(
	params: Parameters<typeof buildOverlayResidentArtifacts>[0],
	artifacts: ResidentHotBaseArtifacts,
): ActiveOverlayResidentArtifacts {
	const overlayShardId = buildOverlayShardId(params.activeShardId);
	const coldEvidenceShardId = buildOverlayColdEvidenceShardId(params);
	return {
		shard: {
			shardId: overlayShardId,
			coldEvidenceShardId,
			generation: params.activeShardGeneration,
			base: {
				...artifacts.base,
				fuzzyRescue: artifacts.fuzzyRescueIndex,
			},
		},
		bodyEvidenceRows: remapOverlayBodyEvidenceRows(
			artifacts,
			coldEvidenceShardId,
			params.activeShardGeneration,
		),
		hanDocEvidenceRows: remapOverlayHanDocEvidenceRows(
			artifacts,
			coldEvidenceShardId,
			params.activeShardGeneration,
		),
		hanBodyEvidenceRows: remapOverlayHanBodyEvidenceRows(
			artifacts,
			coldEvidenceShardId,
			params.activeShardGeneration,
		),
	};
}

/** The journal prefix survives reloads; uncommitted output never replaces a live prefix. */
export function buildOverlayColdEvidenceShardId(params: {
 activeShardId: string;
 activeShardGeneration: number;
 entries: readonly Pick<ActiveOverlayJournalEntry, "sequence">[];
}): string {
 let sequence = 0;
 for (const entry of params.entries) sequence = Math.max(sequence, entry.sequence);
 return `${params.activeShardId}@overlay-${params.activeShardGeneration}-${sequence}:overlay`;
}

export function buildOverlayShardId(activeShardId: string): string {
	return `${activeShardId}:overlay`;
}

export function materializeOverlayDocuments(
	entries: readonly ActiveOverlayJournalEntry[],
): readonly IndexedDocument[] {
	const documentByKey = new Map<string, IndexedDocument>();
	for (const entry of sortEntries(entries)) {
		const previousKey = buildOverlayPreviousVersionLiveKey(entry);
		if (previousKey != null) {
			documentByKey.delete(previousKey);
		}
		if (entry.operation === "delete") {
			continue;
		}
		if (entry.document != null) {
			documentByKey.set(buildOverlayDocumentLiveKey(entry.document), entry.document);
		}
	}
	return [...documentByKey.values()];
}

function buildOverlayDocumentLiveKey(document: IndexedDocument): string {
	return typeof document.docRef === "number" && document.docRef > 0
		? `docref:${document.docRef}`
		: `path:${document.path}`;
}

function buildOverlayPreviousVersionLiveKey(entry: ActiveOverlayJournalEntry): string | null {
	const previousVersion = entry.previousVersion;
	return previousVersion == null ? null : `docref:${previousVersion.docRef}`;
}

function isEntryForActiveShard(
	entry: ActiveOverlayJournalEntry,
	params: { activeShardId: string; activeShardGeneration: number },
): boolean {
	return (
		entry.activeShardId === params.activeShardId &&
		entry.activeShardGeneration === params.activeShardGeneration
	);
}

function sortEntries(
	entries: readonly ActiveOverlayJournalEntry[],
): readonly ActiveOverlayJournalEntry[] {
	return [...entries].sort((left, right) => left.sequence - right.sequence);
}

function remapOverlayBodyEvidenceRows(
	artifacts: ResidentHotBaseArtifacts,
	shardId: string,
	shardGeneration: number,
): LexicalBodyEvidencePublishRow[] {
	return artifacts.bodyEvidenceRows.map((row) => ({
		...row,
		id: buildLexicalBlockEvidenceRowId({
			shardId,
			shardGeneration,
			docRef: row.docRef,
			generation: row.generation,
			blockOrdinal: row.blockOrdinal,
		}),
		shardId,
		shardGeneration,
	}));
}

function remapOverlayHanDocEvidenceRows(
	artifacts: ResidentHotBaseArtifacts,
	shardId: string,
	shardGeneration: number,
): LexicalHanDocEvidenceRow[] {
	return artifacts.hanDocEvidenceRows.map((row) => ({
		...row,
		id: buildLexicalDocEvidenceRowId({
			shardId,
			shardGeneration,
			docRef: row.docRef,
			generation: row.generation,
		}),
		shardId,
		shardGeneration,
	}));
}

function remapOverlayHanBodyEvidenceRows(
	artifacts: ResidentHotBaseArtifacts,
	shardId: string,
	shardGeneration: number,
): LexicalHanBodyEvidenceRow[] {
	return artifacts.hanBodyEvidenceRows.map((row) => ({
		...row,
		id: buildLexicalBlockEvidenceRowId({
			shardId,
			shardGeneration,
			docRef: row.docRef,
			generation: row.generation,
			blockOrdinal: row.blockOrdinal,
		}),
		shardId,
		shardGeneration,
	}));
}

function toInvalidationRow(entry: ShardInvalidationEntry): ActiveOverlayInvalidationRow {
	return {
		...entry,
		id: `${entry.shardId}@${entry.shardGeneration}:docref:${entry.docRef}@${entry.docGeneration}`,
	};
}
