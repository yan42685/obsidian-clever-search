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
} from "./build-protocol";
declare const __COMPACT_BUILD_WORKER_SOURCE__: string;
export type CompactBuildOptions = Readonly<{
	config?: TokenizerConfig;
	jiebaBinary?: ArrayBuffer;
	signal?: AbortSignal;
	isCurrent?: () => boolean;
	timeoutMs?: number;
	factory?: (source: string) => Worker;
}>;

/** One worker per compact transaction. Failures fall back before any publication. */
export async function buildCompactArtifacts(
	documents: readonly IndexedDocument[],
	descriptor: ResidentShardDescriptor,
	tokenize?: V3DocumentTokenizer,
	options: CompactBuildOptions = {},
): Promise<ResidentHotBaseArtifacts> {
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
	return { ...artifacts, ...buildShardColdEvidenceRows(artifacts, descriptor) };
}

async function runWorker(
	documents: readonly IndexedDocument[],
	descriptor: ResidentShardDescriptor,
	options: CompactBuildOptions,
	source: string,
): Promise<ResidentHotBaseArtifacts> {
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
			await exchange({ type: "init", config: options.config!, descriptor, jiebaBinary }),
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
		return {
			base: response.base,
			fuzzyRescueIndex: response.fuzzyRescueIndex,
			...cold,
		} as ResidentHotBaseArtifacts;
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", abort);
		worker?.terminate();
		if (url != null) URL.revokeObjectURL(url);
	}
}
