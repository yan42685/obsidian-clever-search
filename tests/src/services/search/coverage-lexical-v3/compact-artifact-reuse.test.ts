import {
	cachePublishedResidentShardArtifacts,
	createDexieCoverageLexicalV3ResidentShardArtifactStore,
	type CoverageLexicalV3ResidentShardArtifactRow,
} from "src/services/search/coverage-lexical-v3/artifact-loader";
import { buildResidentHotBaseArtifacts } from "src/services/search/coverage-lexical-v3/build";
import type { ResidentShardDescriptor } from "src/services/search/coverage-lexical-v3/shards";

const descriptor: ResidentShardDescriptor = {
	shardId: "output",
	generation: 1,
	artifactOwner: "owner",
	state: "sealed",
	sourceBytes: 128,
	docCount: 1,
	createdOrder: 1,
};
function fixture() {
	const rows = new Map<string, CoverageLexicalV3ResidentShardArtifactRow>();
	const table = {
		get: jest.fn(async (id: string) => rows.get(id)),
		put: jest.fn(async (row: CoverageLexicalV3ResidentShardArtifactRow) => {
			rows.set(row.id, row);
		}),
		delete: jest.fn(async (id: string) => {
			rows.delete(id);
		}),
	};
	const durable = createDexieCoverageLexicalV3ResidentShardArtifactStore(table);
	const cached = cachePublishedResidentShardArtifacts(durable);
	const artifacts = buildResidentHotBaseArtifacts([
		{
			path: "note.md",
			basename: "note",
			folder: "",
			content: "cache target",
			docRef: 1,
			generation: 1,
		},
	]);
	const shard = {
		shardId: descriptor.shardId,
		generation: 1,
		base: artifacts.base,
	};
	return { table, durable, cached, shard };
}

test("maintenance reuses only a successfully persisted artifact with the same immutable identity", async () => {
	const f = fixture();
	await f.cached.publishResidentShardArtifact({
		descriptor,
		shard: f.shard,
		createdAt: 1,
	});
	expect(await f.cached.loadResidentShard(descriptor)).toBe(f.shard);
	expect(f.table.get).not.toHaveBeenCalled();
	expect(
		await f.cached.loadResidentShard({ ...descriptor, artifactOwner: "other" }),
	).toBeUndefined();
	expect(
		await f.cached.loadResidentShard({ ...descriptor, generation: 2 }),
	).toBeUndefined();
	expect(f.table.get).toHaveBeenCalledTimes(2);
});

test("failed durable writes never enter the runtime artifact cache", async () => {
	const f = fixture();
	f.table.put.mockRejectedValueOnce(new Error("disk"));
	await expect(
		f.cached.publishResidentShardArtifact({
			descriptor,
			shard: f.shard,
			createdAt: 1,
		}),
	).rejects.toThrow("disk");
	expect(await f.cached.loadResidentShard(descriptor)).toBeUndefined();
	expect(f.table.get).toHaveBeenCalledTimes(1);
});

test("removal clears the cache and a new maintenance scope starts from durable storage", async () => {
	const f = fixture();
	await f.cached.publishResidentShardArtifact({
		descriptor,
		shard: f.shard,
		createdAt: 1,
	});
	await cachePublishedResidentShardArtifacts(f.durable).loadResidentShard(
		descriptor,
	);
	expect(f.table.get).toHaveBeenCalledTimes(1);
	await f.cached.removeResidentShardArtifact(descriptor);
	expect(await f.cached.loadResidentShard(descriptor)).toBeUndefined();
});
