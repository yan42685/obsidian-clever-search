import type { IndexedDocument } from "src/globals/search-types";
import type { TokenizerConfig } from "../../tokenizer-core";
import {
	buildResidentHotBaseArtifactsCooperatively,
	type ResidentHotBaseArtifacts,
} from "../build";
import { buildShardColdEvidenceRows } from "../build/cold-evidence-rows";
import type { V3DocumentTokenizer } from "../query";
import type { ResidentShardDescriptor } from "../shards";
import { yieldToSearch } from "../yield-to-search";
import type {
	CompactBuildRequest,
	CompactBuildResponse,
	CompactWorkerStorage,
} from "./build-protocol";
declare const __COMPACT_BUILD_WORKER_SOURCE__: string;
export type CompactWorkerPersistence = Readonly<{
	markReady: () => void;
	publishCold: () => Promise<void>;
	publishResident: () => Promise<void>;
	dispose: () => void;
}>;
export type CompactBuiltArtifacts = ResidentHotBaseArtifacts & {
	workerPersistence?: CompactWorkerPersistence;
};
export type CompactBuildOptions = Readonly<{
	/** Production overlay callers use this to keep small edits on main thread. */
	routeByOverlaySize?: boolean;
	config?: TokenizerConfig;
	storage?: Omit<CompactWorkerStorage, "jobId" | "createdAt">;
	jobId?: string;
	createdAt?: number;
	jiebaBinary?: ArrayBuffer;
	signal?: AbortSignal;
	isCurrent?: () => boolean;
	timeoutMs?: number;
	factory?: (source: string) => Worker;
}>;

/** One worker per compact job. Build failures fall back before durable ready intent. */
export async function buildCompactArtifacts(
	documents: readonly IndexedDocument[],
	descriptor: ResidentShardDescriptor,
	tokenize?: V3DocumentTokenizer,
	options: CompactBuildOptions = {},
): Promise<CompactBuiltArtifacts> {
	const cancelled = () => options.signal?.aborted === true;
	if (cancelled()) throw new Error("Compact cancelled");
	if (
		options.config != null &&
		typeof __COMPACT_BUILD_WORKER_SOURCE__ !== "undefined" &&
		(options.factory != null || typeof Worker !== "undefined")
	) {
		try {
			return await runWorker(
				documents,
				descriptor,
				options,
				__COMPACT_BUILD_WORKER_SOURCE__,
			);
		} catch (error) {
			if (cancelled()) throw error;
		}
	}
	const artifacts = await buildResidentHotBaseArtifactsCooperatively(
		documents,
		tokenize,
		cancelled,
	);
	if (cancelled()) throw new Error("Compact cancelled");
	await yieldToSearch();
	const result = { ...artifacts, ...buildShardColdEvidenceRows(artifacts, descriptor) };
	// A fallback's final metrics/remapping must not share a task with the
	// caller's large durable temp structured clone.
	await yieldToSearch();
	if (cancelled()) throw new Error("Compact cancelled");
	return result;
}

async function runWorker(
	documents: readonly IndexedDocument[],
	descriptor: ResidentShardDescriptor,
	options: CompactBuildOptions,
	source: string,
): Promise<CompactBuiltArtifacts> {
	let keepAlive = false;
	let disposed = false;
	let url: string | undefined;
	let worker: Worker | undefined;
	let waiter:
		| {
				resolve: (response: CompactBuildResponse) => void;
				reject: (error: Error) => void;
		  }
		| undefined;
	let failure: Error | undefined;
	const fail = (error: Error) => {
		failure = error;
		waiter?.reject(error);
	};
	const abort = () => fail(new Error("Compact cancelled"));
	const timer = setTimeout(
		() => fail(new Error("Compact worker timeout")),
		options.timeoutMs ?? 120_000,
	);
	options.signal?.addEventListener("abort", abort, { once: true });
	try {
		if (options.factory != null) worker = options.factory(source);
		else {
			url = URL.createObjectURL(
				new Blob([source], {
					type: "text/javascript",
				}),
			);
			worker = new Worker(url);
		}
		worker.onerror = (event) =>
			fail(new Error(event.message || "Compact worker failed"));
		worker.onmessageerror = () =>
			fail(new Error("Compact worker message decode failed"));
		worker.onmessage = (event: MessageEvent<CompactBuildResponse>) => {
			if (event.data.type === "error") fail(new Error(event.data.message));
			else waiter?.resolve(event.data);
		};
		const exchange = (
			request: CompactBuildRequest,
		): Promise<CompactBuildResponse> => {
			if (failure != null) return Promise.reject(failure);
			return new Promise((resolve, reject) => {
				waiter = { resolve, reject };
				try {
					worker!.postMessage(request);
				} catch (error) {
					reject(error);
				}
			});
		};
		const expectAck = (response: CompactBuildResponse) => {
			if (response.type !== "ack")
				throw new Error("Unexpected compact worker response");
		};
		const jiebaBinary = options.config!.enableChinesePatch
			? options.jiebaBinary
			: undefined;
		expectAck(
			await exchange({
				type: "init",
				config: options.config!,
				descriptor,
				jiebaBinary,
				storage:
					options.storage && options.jobId
						? {
								...options.storage,
								jobId: options.jobId,
								createdAt: options.createdAt ?? Date.now(),
							}
						: undefined,
			}),
		);
		let batch: IndexedDocument[] = [];
		let bytes = 0;
		for (const document of documents) {
			batch.push(document);
			bytes += (document.content?.length ?? 0) * 2;
			if (batch.length >= 32 || bytes >= 256 * 1024) {
				expectAck(await exchange({ type: "documents", documents: batch }));
				batch = [];
				bytes = 0;
				await yieldToSearch();
			}
		}
		if (batch.length > 0)
			expectAck(await exchange({ type: "documents", documents: batch }));
		const cold: Record<string, unknown[]> = {
			bodyEvidenceRows: [],
			hanDocEvidenceRows: [],
			hanBodyEvidenceRows: [],
		};
		let response = await exchange({ type: "build" });
		while (response.type === "cold") {
			for (const row of response.rows) cold[response.kind].push(row);
			await yieldToSearch();
			response = await exchange({ type: "ack" });
		}
		if (response.type !== "done") throw new Error("Unexpected compact output");
		if (options.signal?.aborted) throw new Error("Compact cancelled");
		const dispose = () => {
			if (disposed) return;
			disposed = true;
			keepAlive = false;
			worker?.terminate();
			if (url != null) {
				URL.revokeObjectURL(url);
				url = undefined;
			}
			options.signal?.removeEventListener("abort", abort);
		};
		let workerPersistence: CompactWorkerPersistence | undefined;
		if (response.persisted) {
			if (!options.storage || !options.jobId)
				throw new Error("Unexpected compact persistence");
			keepAlive = true;
			const command = async (type: "persist-cold" | "persist-resident") => {
				let timeout: ReturnType<typeof setTimeout> | undefined;
				try {
					expectAck(
						await Promise.race([
							exchange({ type }),
							new Promise<never>((_, reject) => {
								timeout = setTimeout(() => {
									fail(new Error("Compact storage timeout"));
									reject(new Error("Compact storage timeout"));
								}, options.timeoutMs ?? 120000);
							}),
						]),
					);
				} finally {
					if (timeout) clearTimeout(timeout);
				}
			};
			workerPersistence = {
				markReady: () => {
					options.signal?.removeEventListener("abort", abort);
					if (failure?.message === "Compact cancelled") failure = undefined;
				},
				publishCold: () => command("persist-cold"),
				publishResident: () => command("persist-resident"),
				dispose,
			};
		}
		return {
			...(workerPersistence ? { workerPersistence } : {}),
			base: response.base,
			fuzzyRescueIndex: response.fuzzyRescueIndex,
			...cold,
		} as CompactBuiltArtifacts;
	} finally {
		clearTimeout(timer);
		if (!keepAlive && !disposed) {
			options.signal?.removeEventListener("abort", abort);
			worker?.terminate();
			if (url != null) URL.revokeObjectURL(url);
		}
	}
}
