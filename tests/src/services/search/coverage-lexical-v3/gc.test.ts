import { runCoverageLexicalV3StorageGc } from "src/services/search/coverage-lexical-v3/gc";
import { buildResidentHotBaseArtifacts } from "src/services/search/coverage-lexical-v3/build";
import {
	buildLexicalBlockEvidenceRowId,
	buildLexicalDocEvidenceRowId,
} from "src/services/search/shared/file-snapshot-store";

class MemoryTable<Row extends { id?: string; snapshotId?: string; jobId?: string }> {
	rows = new Map<string, Row>();

	constructor(rows: readonly Row[] = [], private readonly keyOf: (row: Row) => string) {
		for (const row of rows) {
			this.rows.set(keyOf(row), row);
		}
	}

	async toArray(): Promise<Row[]> {
		return [...this.rows.values()];
	}

	async delete(key: string): Promise<void> {
		this.rows.delete(key);
	}
}

describe("coverage lexical v3 storage gc", () => {
	test("removes orphan artifacts stale overlay entries invalidations and compact temp artifacts", async () => {
		const residentShardArtifacts = new MemoryTable(
			[
				{ id: "active-1@1", shardId: "active-1", generation: 1, artifactOwner: "active-1", base: {}, createdAt: 1 },
				{ id: "orphan@1", shardId: "orphan", generation: 1, artifactOwner: "orphan", base: {}, createdAt: 1 },
			],
			(row) => row.id!,
		);
		const snapshotManifests = new MemoryTable(
			[
				{
					snapshotId: "snapshot-1",
					schemaVersion: 1,
					createdAt: 1,
					registryGeneration: 1,
					shardDescriptors: [
						{
							shardId: "active-1",
							generation: 1,
							state: "active",
							sourceBytes: 10,
							docCount: 1,
							createdOrder: 1,
							artifactOwner: "active-1",
						},
					],
					activeShardId: "active-1",
					overlayIncluded: true,
					artifactRefs: [{ shardId: "active-1", generation: 1, artifactOwner: "active-1" }],
					overlayJournalRefs: [{ entryId: "active-1@1:1", activeShardId: "active-1", activeShardGeneration: 1, sequence: 1 }],
					invalidationCount: 1,
					status: "committed",
				},
				{ snapshotId: "building", status: "building", createdAt: 2 },
			],
			(row) => row.snapshotId!,
		);
		const shardRegistry = new MemoryTable(
			[
				{
					shardId: "active-1",
					generation: 1,
					state: "active",
					sourceBytes: 10,
					docCount: 1,
					createdOrder: 1,
					artifactOwner: "active-1",
				},
			],
			(row: any) => row.shardId,
		);
		const activeOverlayJournal = new MemoryTable(
			[
				{ id: "active-1@1:1", activeShardId: "active-1", activeShardGeneration: 1, sequence: 1, operation: "append", sourceBytes: 1, createdAt: 1 },
				{ id: "active-1@1:2", activeShardId: "active-1", activeShardGeneration: 1, sequence: 2, operation: "append", sourceBytes: 1, createdAt: 2 },
				{ id: "old-active@1:1", activeShardId: "old-active", activeShardGeneration: 1, sequence: 1, operation: "append", sourceBytes: 1, createdAt: 1 },
			],
			(row) => row.id!,
		);
		const invalidations = new MemoryTable(
			[
				{ id: "active", shardId: "active-1", shardGeneration: 1, docRef: 1, docGeneration: 1, reason: "superseded", createdAt: 1 },
				{ id: "active-overlay", shardId: "active-1:overlay", shardGeneration: 1, docRef: 2, docGeneration: 1, reason: "superseded", createdAt: 1 },
				{ id: "old", shardId: "old-active", shardGeneration: 1, docRef: 1, docGeneration: 1, reason: "deleted", createdAt: 1 },
			],
			(row) => row.id!,
		);
		const compactJobs = new MemoryTable<any>([], (row) => row.jobId!);
		const compactTempArtifacts = new MemoryTable(
			[
				{
					jobId: "orphan-job",
					outputShardId: "sealed-2",
					outputDescriptor: {
						shardId: "sealed-2",
						generation: 1,
						state: "sealed",
						sourceBytes: 1,
						docCount: 1,
						createdOrder: 1,
						artifactOwner: "sealed-2",
					},
					shard: {},
					createdAt: 1,
				},
			],
			(row) => row.jobId!,
		);
		const lexicalBodyEvidence = new MemoryTable(
			[
				{ id: "active-overlay-evidence", shardId: "active-1:overlay", shardGeneration: 1 },
				{ id: "old-overlay-evidence", shardId: "old-active:overlay", shardGeneration: 1 },
			],
			(row) => row.id!,
		);

		const result = await runCoverageLexicalV3StorageGc({
			tables: {
				residentShardArtifacts: residentShardArtifacts as any,
				snapshotManifests: snapshotManifests as any,
				shardRegistry: shardRegistry as any,
				activeOverlayJournal: activeOverlayJournal as any,
				invalidations: invalidations as any,
				compactJobs: compactJobs as any,
				compactTempArtifacts: compactTempArtifacts as any,
				lexicalBodyEvidence: lexicalBodyEvidence as any,
			},
		});

		expect(result).toMatchObject({
			orphanArtifactRowsRemoved: 1,
			snapshotManifestsRemoved: 1,
			overlayEntriesRemoved: 1,
			invalidationsRemoved: 1,
			compactTempArtifactsRemoved: 1,
			coldEvidenceRowsRemoved: 1,
		});
		expect([...residentShardArtifacts.rows.keys()]).toEqual(["active-1@1"]);
		expect([...activeOverlayJournal.rows.keys()]).toEqual([
			"active-1@1:1",
			"active-1@1:2",
		]);
		expect([...invalidations.rows.keys()]).toEqual(["active", "active-overlay"]);
		expect([...lexicalBodyEvidence.rows.keys()]).toEqual(["active-overlay-evidence"]);
	});

	test("removes stale resident cold evidence rows inside a reused shard key", async () => {
		const artifacts = buildResidentHotBaseArtifacts([
			{
				path: "current.md",
				basename: "current",
				folder: "",
				content: "current body target",
				docRef: 7,
				generation: 2,
			},
		]);
		const descriptor = {
			shardId: "base-0",
			generation: 1,
			state: "active" as const,
			sourceBytes: 10,
			docCount: 1,
			createdOrder: 1,
			artifactOwner: "base-0",
		};
		const currentDocEvidenceId = buildLexicalDocEvidenceRowId({
			shardId: "base-0",
			shardGeneration: 1,
			docRef: 7,
			generation: 2,
		});
		const staleDocEvidenceId = buildLexicalDocEvidenceRowId({
			shardId: "base-0",
			shardGeneration: 1,
			docRef: 7,
			generation: 1,
		});
		const currentBlockEvidenceId = buildLexicalBlockEvidenceRowId({
			shardId: "base-0",
			shardGeneration: 1,
			docRef: 7,
			generation: 2,
			blockOrdinal: 0,
		});
		const staleBlockEvidenceId = buildLexicalBlockEvidenceRowId({
			shardId: "base-0",
			shardGeneration: 1,
			docRef: 7,
			generation: 1,
			blockOrdinal: 0,
		});
		const residentShardArtifacts = new MemoryTable(
			[
				{
					id: "base-0@1",
					shardId: "base-0",
					generation: 1,
					artifactOwner: "base-0",
					base: artifacts.base,
					createdAt: 1,
				},
			],
			(row) => row.id!,
		);
		const snapshotManifests = new MemoryTable<any>([], (row) => row.snapshotId!);
		const shardRegistry = new MemoryTable<any>([descriptor], (row) => row.shardId);
		const activeOverlayJournal = new MemoryTable<any>([], (row) => row.id!);
		const invalidations = new MemoryTable<any>([], (row) => row.id!);
		const compactJobs = new MemoryTable<any>([], (row) => row.jobId!);
		const compactTempArtifacts = new MemoryTable<any>([], (row) => row.jobId!);
		const lexicalBodyEvidence = new MemoryTable(
			[
				{ id: currentBlockEvidenceId, shardId: "base-0", shardGeneration: 1 },
				{ id: staleBlockEvidenceId, shardId: "base-0", shardGeneration: 1 },
			],
			(row) => row.id!,
		);
		const lexicalHanDocEvidence = new MemoryTable(
			[
				{ id: currentDocEvidenceId, shardId: "base-0", shardGeneration: 1 },
				{ id: staleDocEvidenceId, shardId: "base-0", shardGeneration: 1 },
			],
			(row) => row.id!,
		);
		const lexicalHanBodyEvidence = new MemoryTable(
			[
				{ id: currentBlockEvidenceId, shardId: "base-0", shardGeneration: 1 },
				{ id: staleBlockEvidenceId, shardId: "base-0", shardGeneration: 1 },
			],
			(row) => row.id!,
		);

		const result = await runCoverageLexicalV3StorageGc({
			tables: {
				residentShardArtifacts: residentShardArtifacts as any,
				snapshotManifests: snapshotManifests as any,
				shardRegistry: shardRegistry as any,
				activeOverlayJournal: activeOverlayJournal as any,
				invalidations: invalidations as any,
				compactJobs: compactJobs as any,
				compactTempArtifacts: compactTempArtifacts as any,
				lexicalBodyEvidence: lexicalBodyEvidence as any,
				lexicalHanDocEvidence: lexicalHanDocEvidence as any,
				lexicalHanBodyEvidence: lexicalHanBodyEvidence as any,
			},
		});

		expect(result.coldEvidenceRowsRemoved).toBe(3);
		expect([...lexicalBodyEvidence.rows.keys()]).toEqual([currentBlockEvidenceId]);
		expect([...lexicalHanDocEvidence.rows.keys()]).toEqual([currentDocEvidenceId]);
		expect([...lexicalHanBodyEvidence.rows.keys()]).toEqual([currentBlockEvidenceId]);
	});

	test("roots the latest same-ms committed snapshot deterministically", async () => {
		const residentShardArtifacts = new MemoryTable(
			[
				{
					id: "old@1",
					shardId: "old",
					generation: 1,
					artifactOwner: "old",
					base: {},
					createdAt: 1,
				},
				{
					id: "new@1",
					shardId: "new",
					generation: 1,
					artifactOwner: "new",
					base: {},
					createdAt: 2,
				},
			],
			(row) => row.id!,
		);
		const descriptor = (shardId: string) => ({
			shardId,
			generation: 1,
			state: "sealed" as const,
			sourceBytes: 1,
			docCount: 1,
			createdOrder: 1,
			artifactOwner: shardId,
		});
		const snapshotManifests = new MemoryTable(
			[
				{
					snapshotId: "v3-snapshot-20",
					schemaVersion: 1,
					createdAt: 20,
					registryGeneration: 1,
					shardDescriptors: [descriptor("old")],
					activeShardId: null,
					overlayIncluded: true,
					artifactRefs: [{ shardId: "old", generation: 1, artifactOwner: "old" }],
					overlayJournalRefs: [],
					invalidationCount: 0,
					status: "committed" as const,
				},
				{
					snapshotId: "v3-snapshot-20-10",
					schemaVersion: 1,
					createdAt: 20,
					registryGeneration: 1,
					shardDescriptors: [descriptor("new")],
					activeShardId: null,
					overlayIncluded: true,
					artifactRefs: [{ shardId: "new", generation: 1, artifactOwner: "new" }],
					overlayJournalRefs: [],
					invalidationCount: 0,
					status: "committed" as const,
				},
			],
			(row) => row.snapshotId!,
		);

		await runCoverageLexicalV3StorageGc({
			tables: {
				residentShardArtifacts: residentShardArtifacts as any,
				snapshotManifests: snapshotManifests as any,
				shardRegistry: new MemoryTable<any>([], (row) => row.shardId) as any,
				activeOverlayJournal: new MemoryTable<any>([], (row) => row.id!) as any,
				invalidations: new MemoryTable<any>([], (row) => row.id!) as any,
				compactJobs: new MemoryTable<any>([], (row) => row.jobId!) as any,
				compactTempArtifacts: new MemoryTable<any>([], (row) => row.jobId!) as any,
			},
		});

		expect([...residentShardArtifacts.rows.keys()]).toEqual(["new@1"]);
		expect([...snapshotManifests.rows.keys()]).toEqual(["v3-snapshot-20-10"]);
	});
});


test("cold GC keeps the durable overlay prefix and removes failed and superseded namespaces", async () => {
 const table=(rows: any[]=[],key="id")=>new MemoryTable<any>(rows,row=>row[key]);
 const active={shardId:"active-1",generation:1,state:"active",artifactOwner:"active-1",createdOrder:1,sourceBytes:0,docCount:0};
 const cold=(sequence:number)=>({id:"cold"+sequence,shardId:`active-1@overlay-1-${sequence}:overlay`,shardGeneration:1});
 const body=table([cold(1),cold(2),cold(3)]);
 const tables={residentShardArtifacts:table(),snapshotManifests:table(),shardRegistry:table([active],"shardId"),activeOverlayJournal:table([1,2].map(sequence=>({id:"active-1@1:"+sequence,sequence,activeShardId:"active-1",activeShardGeneration:1,operation:"append",sourceBytes:1,createdAt:1}))),invalidations:table(),compactJobs:table([],"jobId"),compactTempArtifacts:table([],"jobId"),lexicalBodyEvidence:body};
 await runCoverageLexicalV3StorageGc({tables});
 expect([...body.rows.keys()]).toEqual(["cold2"]);
});
