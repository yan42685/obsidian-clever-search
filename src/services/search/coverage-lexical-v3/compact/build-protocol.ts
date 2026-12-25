import type { IndexedDocument } from "src/globals/search-types";
import type { TokenizerConfig } from "../../tokenizer-core";
import type { ResidentHotBaseArtifacts } from "../build";
import type { ResidentShardDescriptor } from "../shards";

export type CompactWorkerStorage = Readonly<{
	databaseName: string;
	tempTable: string;
	residentTable: string;
	bodyTable: string;
	hanDocTable: string;
	hanBodyTable: string;
	jobId: string;
	createdAt: number;
}>;
export type CompactBuildRequest =
	| {
			type: "init";
			config: TokenizerConfig;
			descriptor: ResidentShardDescriptor;
			jiebaBinary?: ArrayBuffer;
			storage?: CompactWorkerStorage;
	  }
	| { type: "documents"; documents: readonly IndexedDocument[] }
	| { type: "build" }
	| { type: "persist-cold" | "persist-resident" }
	| { type: "ack" };
export type CompactBuildResponse =
	| { type: "ack" }
	| {
			type: "cold";
			kind: "bodyEvidenceRows" | "hanDocEvidenceRows" | "hanBodyEvidenceRows";
			rows: readonly unknown[];
	  }
	| {
			type: "done";
			persisted?: boolean;
			base: ResidentHotBaseArtifacts["base"];
			fuzzyRescueIndex: ResidentHotBaseArtifacts["fuzzyRescueIndex"];
	  }
	| { type: "error"; message: string };

/** Only newly allocated worker output buffers are transferred; never live search buffers. */
export function transferableBuffers(value: unknown): ArrayBuffer[] {
	const buffers = new Set<ArrayBuffer>();
	const visited = new Set<object>();
	const visit = (item: unknown): void => {
		if (item instanceof ArrayBuffer) buffers.add(item);
		else if (ArrayBuffer.isView(item)) buffers.add(item.buffer as ArrayBuffer);
		else if (item != null && typeof item === "object" && !visited.has(item)) {
			visited.add(item);
			const children =
				item instanceof Map || item instanceof Set
					? item.values()
					: Object.values(item);
			for (const child of children) visit(child);
		}
	};
	visit(value);
	return [...buffers];
}
