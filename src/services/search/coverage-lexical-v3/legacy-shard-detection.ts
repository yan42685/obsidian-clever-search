import { isReadableShardState, type ResidentShardDescriptor } from "./shards";

// Historical compatibility boundary: do not follow future shard tuning here.
export const LEGACY_SHARD_SOURCE_BYTES_LIMIT = 8 * 1024 * 1024;

export function hasLegacyOversizedShards(
	registry: readonly ResidentShardDescriptor[],
): boolean {
	return registry.some((shard) =>
		isReadableShardState(shard.state) &&
		!shard.shardId.endsWith(":overlay") &&
		Number.isSafeInteger(shard.docCount) && shard.docCount > 1 &&
		Number.isFinite(shard.sourceBytes) &&
		shard.sourceBytes > LEGACY_SHARD_SOURCE_BYTES_LIMIT,
	);
}
