import type { ResidentHotBaseArtifacts } from "./builder";
import type { ResidentShardDescriptor } from "../shards";
import type { ResidentShardColdEvidenceRows } from "../active-shard-publisher";
import {
	buildLexicalBlockEvidenceRowId,
	buildLexicalDocEvidenceRowId,
} from "../../shared/evidence-row-id";
export function buildShardColdEvidenceRows(
	artifacts: ResidentHotBaseArtifacts,
	descriptor: Pick<ResidentShardDescriptor, "shardId" | "generation">,
): ResidentShardColdEvidenceRows {
	return {
		bodyEvidenceRows: artifacts.bodyEvidenceRows.map((row) => ({
			...row,
			id: buildLexicalBlockEvidenceRowId({
				shardId: descriptor.shardId,
				shardGeneration: descriptor.generation,
				docRef: row.docRef,
				generation: row.generation,
				blockOrdinal: row.blockOrdinal,
			}),
			shardId: descriptor.shardId,
			shardGeneration: descriptor.generation,
		})),
		hanDocEvidenceRows: artifacts.hanDocEvidenceRows.map((row) => ({
			...row,
			id: buildLexicalDocEvidenceRowId({
				shardId: descriptor.shardId,
				shardGeneration: descriptor.generation,
				docRef: row.docRef,
				generation: row.generation,
			}),
			shardId: descriptor.shardId,
			shardGeneration: descriptor.generation,
		})),
		hanBodyEvidenceRows: artifacts.hanBodyEvidenceRows.map((row) => ({
			...row,
			id: buildLexicalBlockEvidenceRowId({
				shardId: descriptor.shardId,
				shardGeneration: descriptor.generation,
				docRef: row.docRef,
				generation: row.generation,
				blockOrdinal: row.blockOrdinal,
			}),
			shardId: descriptor.shardId,
			shardGeneration: descriptor.generation,
		})),
	};
}
