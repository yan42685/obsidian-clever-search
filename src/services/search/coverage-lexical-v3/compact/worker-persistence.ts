import type { CompactWorkerStorage } from "./build-protocol";
import type { ResidentShardDescriptor } from "../shards";
import type { ResidentHotBaseArtifacts } from "../build";
import type { CompactTempArtifact } from "./stores";
import { DexieCompactTempArtifactStore } from "./stores";
import { DexieCoverageLexicalV3ResidentShardArtifactStore } from "../artifact-loader";
import {
	encodeLexicalBodyEvidence,
	encodeLexicalHanDocEvidence,
	encodeLexicalHanBodyEvidence,
} from "../../shared/lexical-evidence-codec";

/** Owns only an existing database connection, never its schema or visibility registry. */
export class WorkerArtifactPersistence {
	private db?: IDBDatabase;
	private transactions = new Set<IDBTransaction>();
	private artifact?: CompactTempArtifact;
	private closed = false;

	constructor(
		private options: CompactWorkerStorage,
		private descriptor: ResidentShardDescriptor,
	) {}

	async open(): Promise<void> {
		await new Promise<void>((resolve, reject) => {
			const request = indexedDB.open(this.options.databaseName);
			request.onupgradeneeded = () => {
				request.transaction?.abort();
				reject(
					new Error("Compact requires an existing database; upgrade forbidden"),
				);
			};
			request.onerror = () =>
				reject(request.error ?? new Error("Compact storage open failed"));
			request.onblocked = () => {
				this.close();
				reject(new Error("Compact storage open blocked"));
			};
			request.onsuccess = () => {
				const db = request.result;
				if (this.closed) {
					db.close();
					reject(new Error("Compact storage closed"));
					return;
				}
				this.db = db;
				db.onversionchange = () => {
					this.close();
					globalThis.postMessage({
						type: "error",
						message: "Compact storage version changed",
					});
				};
				try {
					for (const [name, key] of [
						[this.options.tempTable, "jobId"],
						[this.options.residentTable, "id"],
						[this.options.bodyTable, "id"],
						[this.options.hanDocTable, "id"],
						[this.options.hanBodyTable, "id"],
					]) {
						if (!db.objectStoreNames.contains(name))
							throw new Error("Missing existing object store " + name);
						if (
							db.transaction(name, "readonly").objectStore(name).keyPath !== key
						)
							throw new Error("Unexpected object store key " + name);
					}
					resolve();
				} catch (error) {
					this.close();
					reject(error);
				}
			};
		});
	}

	private write(name: string, rows: readonly unknown[]): Promise<void> {
		if (this.closed || !this.db)
			return Promise.reject(new Error("Compact storage closed"));
		return new Promise((resolve, reject) => {
			const tx = this.db!.transaction(name, "readwrite");
			this.transactions.add(tx);
			// Only transaction completion is durable success, never request.onsuccess.
			tx.oncomplete = () => {
				this.transactions.delete(tx);
				resolve();
			};
			tx.onabort = () => {
				this.transactions.delete(tx);
				reject(tx.error ?? new Error("Compact storage transaction aborted"));
			};
			try {
				const store = tx.objectStore(name);
				for (const row of rows) store.put(row);
			} catch (error) {
				tx.abort();
				reject(error);
			}
		});
	}

	async saveTemp(
		artifacts: ResidentHotBaseArtifacts,
		rows: Pick<
			ResidentHotBaseArtifacts,
			"bodyEvidenceRows" | "hanDocEvidenceRows" | "hanBodyEvidenceRows"
		>,
	): Promise<void> {
		this.artifact = {
			jobId: this.options.jobId,
			outputShardId: this.descriptor.shardId,
			outputDescriptor: this.descriptor,
			shard: {
				shardId: this.descriptor.shardId,
				generation: this.descriptor.generation,
				base: { ...artifacts.base, fuzzyRescue: artifacts.fuzzyRescueIndex },
			},
			bodyEvidenceRows: rows.bodyEvidenceRows,
			hanDocEvidenceRows: rows.hanDocEvidenceRows,
			hanBodyEvidenceRows: rows.hanBodyEvidenceRows,
			createdAt: this.options.createdAt,
		};
		// Reuse the original full-temp writer; no format fork or reference-only artifact.
		await new DexieCompactTempArtifactStore({
			put: (row) => this.write(this.options.tempTable, [row]),
			get: async () => {
				throw new Error("Worker temp read forbidden");
			},
			toArray: async () => [],
			delete: async () => {
				throw new Error("Worker temp delete forbidden");
			},
		}).saveTempArtifact(this.artifact);
	}

	async publishCold(): Promise<void> {
		if (!this.artifact) throw new Error("Missing built compact artifact");
		const publish = async <T>(
			rows: readonly T[] | undefined,
			table: string,
			encode: (rows: readonly T[]) => readonly unknown[],
		) => {
			for (let offset = 0; offset < (rows?.length ?? 0); offset += 64) {
				const encoded = encode(rows!.slice(offset, offset + 64));
				if (encoded.length) await this.write(table, encoded);
			}
		};
		await publish(
			this.artifact.bodyEvidenceRows,
			this.options.bodyTable,
			encodeLexicalBodyEvidence,
		);
		await publish(
			this.artifact.hanDocEvidenceRows,
			this.options.hanDocTable,
			encodeLexicalHanDocEvidence,
		);
		await publish(
			this.artifact.hanBodyEvidenceRows,
			this.options.hanBodyTable,
			encodeLexicalHanBodyEvidence,
		);
	}

	async publishResident(): Promise<void> {
		if (!this.artifact) throw new Error("Missing built compact artifact");
		await new DexieCoverageLexicalV3ResidentShardArtifactStore({
			put: (row) => this.write(this.options.residentTable, [row]),
			get: async () => {
				throw new Error("Worker resident read forbidden");
			},
			delete: async () => {
				throw new Error("Worker resident delete forbidden");
			},
		}).publishResidentShardArtifact({
			descriptor: this.descriptor,
			shard: this.artifact.shard,
			createdAt: this.options.createdAt,
		});
		this.close();
	}

	close(): void {
		this.closed = true;
		for (const tx of this.transactions) {
			try {
				tx.abort();
			} catch {}
		}
		this.transactions.clear();
		this.db?.close();
	}
}
