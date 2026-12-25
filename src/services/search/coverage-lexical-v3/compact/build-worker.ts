import { WorkerArtifactPersistence } from "./worker-persistence";
import init, { cut_for_search } from "jieba-wasm/pkg/web/jieba_rs_wasm";
import { TokenizerCore } from "../../tokenizer-core";
import { buildResidentHotBaseArtifacts } from "../build";
import { buildShardColdEvidenceRows } from "../build/cold-evidence-rows";
import type { IndexedDocument } from "src/globals/search-types";
import {
	transferableBuffers,
	type CompactBuildRequest,
	type CompactBuildResponse,
} from "./build-protocol";
import type { ResidentShardDescriptor } from "../shards";
const scope = self as unknown as {
	onmessage: (event: MessageEvent<CompactBuildRequest>) => void;
	postMessage: (
		message: CompactBuildResponse,
		transfer?: Transferable[],
	) => void;
};
let storage: WorkerArtifactPersistence | undefined;
let documents: IndexedDocument[] = [];
let tokenizer: TokenizerCore;
let descriptor: ResidentShardDescriptor;
let acknowledge: (() => void) | undefined;
function send(message: CompactBuildResponse): Promise<void> {
	return new Promise((resolve) => {
		acknowledge = resolve;
		scope.postMessage(message, transferableBuffers(message));
	});
}
scope.onmessage = (event) => {
	const request = event.data;
	if (request.type === "ack") {
		acknowledge?.();
		acknowledge = undefined;
		return;
	}
	void (async () => {
		if (request.type === "init") {
			descriptor = request.descriptor;
			if (request.storage) {
				storage = new WorkerArtifactPersistence(request.storage, descriptor);
				await storage.open();
			}
			if (request.config.enableChinesePatch) {
				if (request.jiebaBinary == null)
					throw new Error("Missing cached jieba binary");
				const binary = new Uint8Array(request.jiebaBinary);
				await init(binary);
			}
			tokenizer = new TokenizerCore(request.config, { cut: cut_for_search });
			scope.postMessage({ type: "ack" });
		} else if (
			request.type === "persist-cold" ||
			request.type === "persist-resident"
		) {
			if (!storage) throw new Error("Missing storage session");
			if (request.type === "persist-cold") await storage.publishCold();
			else await storage.publishResident();
			scope.postMessage({ type: "ack" });
		} else if (request.type === "documents") {
			for (const document of request.documents) documents.push(document);
			scope.postMessage({ type: "ack" });
		} else {
			const artifacts = buildResidentHotBaseArtifacts(documents, (text) =>
				tokenizer.tokenizeSequence(text, "index"),
			);
			documents = [];
			const rows = buildShardColdEvidenceRows(artifacts, descriptor);
			if (storage) {
				await storage.saveTemp(artifacts, rows);
				// Retain durable full output in this worker; transfer only a cloned hot view once.
				const hot = structuredClone({
					base: artifacts.base,
					fuzzyRescueIndex: artifacts.fuzzyRescueIndex,
				});
				const output: CompactBuildResponse = {
					type: "done",
					...hot,
					persisted: true,
				};
				scope.postMessage(output, transferableBuffers(output));
				return;
			}
			for (const kind of [
				"bodyEvidenceRows",
				"hanDocEvidenceRows",
				"hanBodyEvidenceRows",
			] as const) {
				for (let offset = 0; offset < rows[kind].length; offset += 64) {
					// Own these buffers: cold evidence may share storage with the hot output.
					await send({
						type: "cold",
						kind,
						rows: structuredClone(rows[kind].slice(offset, offset + 64)),
					});
				}
			}
			const output: CompactBuildResponse = {
				type: "done",
				base: artifacts.base,
				fuzzyRescueIndex: artifacts.fuzzyRescueIndex,
			};
			scope.postMessage(output, transferableBuffers(output));
		}
	})().catch((error) => {
		storage?.close();
		scope.postMessage({ type: "error", message: String(error) });
	});
};
