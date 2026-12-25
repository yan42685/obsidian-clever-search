import "fake-indexeddb/auto";
import { WorkerArtifactPersistence } from "src/services/search/coverage-lexical-v3/compact/worker-persistence";
import * as client from "src/services/search/coverage-lexical-v3/compact/build-client";
import { buildResidentHotBaseArtifacts } from "src/services/search/coverage-lexical-v3/build";
import { buildShardColdEvidenceRows } from "src/services/search/coverage-lexical-v3/build/cold-evidence-rows";
import { runCoverageLexicalV3Maintenance } from "src/services/search/coverage-lexical-v3/maintenance";
import { createMemoryCoverageLexicalV3ProductionStores } from "src/services/search/coverage-lexical-v3/stores";
import { MemoryActiveOverlayJournalStore } from "src/services/search/coverage-lexical-v3/active-overlay-journal";
import {
	MemoryCompactJobManifestStore,
	MemoryCompactTempArtifactStore,
	runCompactMaintenanceHeal,
} from "src/services/search/coverage-lexical-v3/compact";
import { cachePublishedResidentShardArtifacts } from "src/services/search/coverage-lexical-v3/artifact-loader";
import type { ResidentShardDescriptor } from "src/services/search/coverage-lexical-v3/shards";
import type { CompactTempArtifact } from "src/services/search/coverage-lexical-v3/compact/stores";

const descriptor: ResidentShardDescriptor = {
	shardId: "output",
	generation: 1,
	artifactOwner: "output",
	state: "sealed",
	sourceBytes: 100,
	docCount: 1,
	createdOrder: 1,
};
const documents = [
	{
		path: "one.md",
		basename: "one",
		folder: "",
		content: "cache newtarget",
		docRef: 1,
		generation: 1,
	},
];
const artifacts = buildResidentHotBaseArtifacts(documents);
let serial = 0;
async function fixture() {
	const name = `compact-persistence-regression-${++serial}`;
	const db = await new Promise<IDBDatabase>((resolve, reject) => {
		const q = indexedDB.open(name, 1);
		q.onupgradeneeded = () => {
			for (const table of ["temp", "resident", "body", "hanDoc", "hanBody"])
				q.result.createObjectStore(table, {
					keyPath: table === "temp" ? "jobId" : "id",
				});
		};
		q.onsuccess = () => resolve(q.result);
		q.onerror = () => reject(q.error);
	});
	const options = {
		databaseName: name,
		tempTable: "temp",
		residentTable: "resident",
		bodyTable: "body",
		hanDocTable: "hanDoc",
		hanBodyTable: "hanBody",
		jobId: "job",
		createdAt: 1,
	};
	const persistence = new WorkerArtifactPersistence(options, descriptor);
	await persistence.open();
	const read = <T>(table: string, key: string) =>
		new Promise<T | undefined>((resolve, reject) => {
			const q = db.transaction(table).objectStore(table).get(key);
			q.onsuccess = () => resolve(q.result);
			q.onerror = () => reject(q.error);
		});
	return {
		db,
		options,
		persistence,
		read,
		close: () => {
			persistence.close();
			db.close();
		},
	};
}
afterEach(() => jest.restoreAllMocks());

test("D persists the original full-temp and resident formats with no main cold transfer", async () => {
	const f = await fixture();
	try {
		await f.persistence.saveTemp(
			artifacts,
			buildShardColdEvidenceRows(artifacts, descriptor),
		);
		const temp = await f.read<CompactTempArtifact>("temp", "job");
		expect(temp?.shard.base.docTable.docCount).toBe(1);
		expect(temp?.bodyEvidenceRows?.length).toBeGreaterThan(0);
		await f.persistence.publishCold();
		await f.persistence.publishResident();
		const resident = await f.read<{ base: unknown }>("resident", "output@1");
		expect(resident?.base).toEqual(temp?.shard.base);
		await expect(f.persistence.publishCold()).rejects.toThrow("closed");
	} finally {
		f.close();
	}
});

test("an aborted native temp transaction is not acknowledged as durable", async () => {
	const f = await fixture();
	const put = IDBObjectStore.prototype.put;
	const spy = jest
		.spyOn(IDBObjectStore.prototype, "put")
		.mockImplementation(function (
			this: IDBObjectStore,
			...args: Parameters<IDBObjectStore["put"]>
		) {
			const result = put.apply(this, args);
			this.transaction.abort();
			return result;
		});
	try {
		await expect(f.persistence.saveTemp(artifacts, artifacts)).rejects.toThrow(
			"aborted",
		);
		spy.mockRestore();
		expect(await f.read("temp", "job")).toBeUndefined();
	} finally {
		spy.mockRestore();
		f.close();
	}
});

test("missing databases are never created or upgraded by D", async () => {
	const f = await fixture();
	try {
		await expect(
			new WorkerArtifactPersistence(
				{ ...f.options, databaseName: "missing-compact" },
				descriptor,
			).open(),
		).rejects.toThrow("existing");
	} finally {
		f.close();
	}
});

test("versionchange closes the worker connection and rejects subsequent writes", async () => {
	const f = await fixture();
	const post = jest.fn();
	const previous = globalThis.postMessage;
	globalThis.postMessage = post;
	try {
		f.db.close();
		await new Promise<void>((resolve, reject) => {
			const q = indexedDB.open(f.options.databaseName, 2);
			q.onsuccess = () => {
				q.result.close();
				resolve();
			};
			q.onerror = () => reject(q.error);
		});
		expect(post).toHaveBeenCalledWith(
			expect.objectContaining({ type: "error" }),
		);
		await expect(f.persistence.saveTemp(artifacts, artifacts)).rejects.toThrow(
			"closed",
		);
	} finally {
		globalThis.postMessage = previous;
		f.close();
	}
});

// A partial hot object is deliberately returned, exactly like the D protocol.
// Any ready-stage failure must recover from the durable full temp, never that object.
test.each([
	"none",
	"cold",
	"resident",
	"registry",
	"committed",
	"cancel-during-ready",
	"cancel-before-ready",
])(
	"maintenance D %s keeps the publication/recovery boundary",
	async (failure) => {
		const f = await fixture();
		const inputs = [0, 1].map((i) => ({
			...descriptor,
			shardId: `input-${i}`,
			artifactOwner: `input-${i}`,
			docCount: 1,
			createdOrder: i,
		}));
		const stores = createMemoryCoverageLexicalV3ProductionStores({
			registry: inputs,
		});
		const jobs = new MemoryCompactJobManifestStore();
		const temp = new MemoryCompactTempArtifactStore();
		const mainPublish = jest.fn(async () => {});
		const resident = cachePublishedResidentShardArtifacts({
			loadResidentShard: async (d) =>
				d.shardId.startsWith("input-")
					? {
							shardId: d.shardId,
							generation: 1,
							base: {
								...artifacts.base,
								fuzzyRescue: artifacts.fuzzyRescueIndex,
							},
						}
					: undefined,
			publishResidentShardArtifact: mainPublish,
			removeResidentShardArtifact: async () => {},
		});
		const controller = new AbortController();
		const dispose = jest.fn(() => f.persistence.close());
		const order: string[] = [];
		let output = descriptor;
		jest
			.spyOn(client, "buildCompactArtifacts")
			.mockImplementation(async (_docs, d, _tokenize, options) => {
				output = d;
				const full: CompactTempArtifact = {
					jobId: options!.jobId!,
					outputShardId: d.shardId,
					outputDescriptor: d,
					shard: {
						shardId: d.shardId,
						generation: d.generation,
						base: {
							...artifacts.base,
							fuzzyRescue: artifacts.fuzzyRescueIndex,
						},
					},
					...buildShardColdEvidenceRows(artifacts, d),
					createdAt: 1,
				};
				await temp.saveTempArtifact(full);
				if (failure === "cancel-before-ready") controller.abort();
				return {
					...artifacts,
					bodyEvidenceRows: [],
					hanDocEvidenceRows: [],
					hanBodyEvidenceRows: [],
					workerPersistence: {
						markReady: () => {
							order.push("ready");
						},
						publishCold: async () => {
							order.push("cold");
							if (failure === "cold") throw Error("fault");
						},
						publishResident: async () => {
							order.push("resident");
							if (failure === "resident") throw Error("fault");
						},
						dispose,
					},
				};
			});
		const save = jobs.saveJob.bind(jobs);
		jobs.saveJob = async (j) => {
			if (j.status === "committed" && failure === "committed")
				throw Error("fault");
			await save(j);
			if (j.status === "ready_to_commit" && failure === "cancel-during-ready")
				controller.abort();
		};
		const update = stores.shardRegistry.updateShards.bind(stores.shardRegistry);
		const updateSpy = jest
			.spyOn(stores.shardRegistry, "updateShards")
			.mockImplementation(async (rows) => {
				order.push("registry");
				if (failure === "registry") throw Error("fault");
				return update(rows);
			});
		const mainCold = jest.fn(async () => {});
		try {
			const pending = runCoverageLexicalV3Maintenance({
				stores,
				residentShardArtifactStore: resident,
				compactJobStore: jobs,
				compactTempArtifactStore: {
					...temp,
					saveTempArtifact: async () => {
						throw Error("main temp write forbidden");
					},
					loadTempArtifact: temp.loadTempArtifact.bind(temp),
					removeTempArtifact: temp.removeTempArtifact.bind(temp),
				},
				overlayJournalStore: new MemoryActiveOverlayJournalStore(),
				indexedSnapshotReader: {
					readIndexedTextSnapshots: async (refs) =>
						new Map(
							refs.map((r) => [
								`${r.path}\0${r.generation}`,
								{
									path: r.path,
									text: "cache newtarget",
									generation: r.generation,
									source: "indexed" as const,
								},
							]),
						),
					readIndexedMetadata: async () => new Map(),
				},
				coldEvidencePublisher: { publishBodyEvidence: mainCold },
				compactBuildOptions: { signal: controller.signal },
				now: 10,
			});
			if (["none", "cancel-during-ready"].includes(failure)) {
				await pending;
				expect(order).toEqual(["ready", "cold", "resident", "registry"]);
				expect(await resident.loadResidentShard(output)).toEqual(
					expect.objectContaining({ shardId: output.shardId }),
				);
			} else {
				await expect(pending).rejects.toThrow();
				const j = (await jobs.loadJobs())[0];
				if (failure === "cancel-before-ready") {
					expect(j.status).toBe("aborted");
					expect(await temp.loadTempArtifact(j.jobId)).toBeUndefined();
				} else {
					expect(j.status).toBe("ready_to_commit");
					expect(
						(await temp.loadTempArtifact(j.jobId))?.bodyEvidenceRows?.length,
					).toBeGreaterThan(0);
					jobs.saveJob = save;
					updateSpy.mockRestore();
					await runCompactMaintenanceHeal({
						stores,
						residentShardArtifactStore: resident,
						jobStore: jobs,
						tempArtifactStore: temp,
						coldEvidencePublisher: { publishBodyEvidence: mainCold },
					});
					expect((await jobs.loadJobs())[0].status).toBe("committed");
					if (failure !== "committed")
						expect(mainCold).toHaveBeenCalledWith(
							expect.arrayContaining([expect.objectContaining({ docRef: 1 })]),
						);
				}
			}
			if (
				["none", "cancel-during-ready", "cancel-before-ready"].includes(failure)
			) {
				expect(mainPublish).not.toHaveBeenCalled();
				expect(mainCold).not.toHaveBeenCalled();
			}
			expect(dispose).toHaveBeenCalled();
		} finally {
			f.close();
		}
	},
);
