import {
	hasLegacyOversizedShards,
	LEGACY_SHARD_SOURCE_BYTES_LIMIT,
} from "src/services/search/coverage-lexical-v3/legacy-shard-detection";
import { buildDefaultShardDescriptor, type ResidentShardDescriptor } from "src/services/search/coverage-lexical-v3/shards";

const legacy = (overrides: Partial<ResidentShardDescriptor> = {}) => ({
	...buildDefaultShardDescriptor({ shardId: "old-base", generation: 1, docCount: 20,
		sourceBytes: LEGACY_SHARD_SOURCE_BYTES_LIMIT + 1 }),
	...overrides,
});

test("the historical 8 MiB boundary is independent of future shard tuning", () => {
	expect(LEGACY_SHARD_SOURCE_BYTES_LIMIT).toBe(8388608);
});

test.each(["active", "sealing", "sealed"] as const)("detects oversized multi-document %s shards without modifying descriptors", (state) => {
	const row = Object.freeze(legacy({ state }));
	expect(hasLegacyOversizedShards(Object.freeze([row]))).toBe(true);
	expect(row).toEqual(legacy({ state }));
});

test.each([
	legacy({ state: "garbage" }),
	legacy({ state: "compact_temp" }),
	legacy({ shardId: "old-base:overlay" }),
	legacy({ docCount: 0 }),
	legacy({ docCount: 1, sourceBytes: 100 * 1024 * 1024 }),
	legacy({ docCount: Infinity }),
	legacy({ sourceBytes: LEGACY_SHARD_SOURCE_BYTES_LIMIT }),
	legacy({ sourceBytes: LEGACY_SHARD_SOURCE_BYTES_LIMIT - 1 }),
	legacy({ sourceBytes: NaN }),
	legacy({ sourceBytes: Infinity }),
])("ignores non-legacy or invalid descriptors: %j", (row) => {
	expect(hasLegacyOversizedShards([row])).toBe(false);
});

test("empty or normally partitioned registries do not request a rebuild", () => {
	expect(hasLegacyOversizedShards([])).toBe(false);
	expect(hasLegacyOversizedShards(Array.from({ length: 20 }, (_, i) =>
		legacy({ shardId: "base-" + i, sourceBytes: LEGACY_SHARD_SOURCE_BYTES_LIMIT }),
	))).toBe(false);
});
