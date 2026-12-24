import type { ResidentBase, ResidentIndexView } from "./layout/types";
import type { ExistingShardDocVersion } from "./append-planner";
import { getDocPath } from "./recall";

export type CurrentDocumentVersion = ExistingShardDocVersion &
	Readonly<{ path: string }>;
type Locations = Readonly<{
	byPath: ReadonlyMap<string, readonly number[]>;
	pathsByDocRef: ReadonlyMap<number, ReadonlySet<string>>;
}>;

/** Only caches immutable base locations. Live invalidations are checked on every lookup. */
export class ResidentVersionLookup {
	private readonly locations = new WeakMap<ResidentBase, Locations>();

	collect(
		view: ResidentIndexView,
		paths: readonly string[],
		docRefs: readonly number[],
		isInvalidated: (
			shard: ResidentIndexView["shards"][number],
			docId: number,
		) => boolean,
	): Map<string, CurrentDocumentVersion> {
		const wantedPaths = new Set(paths);
		const indexed = view.shards.map((shard) => ({
			shard,
			locations: this.forBase(shard.base),
		}));
		// Include every path with the requested ref, then resolve path shadowing exactly as
		// the full scan does. A later version with a different ref may shadow that path.
		for (const { locations } of indexed) {
			for (const ref of docRefs)
				for (const path of locations.pathsByDocRef.get(ref) ?? [])
					wantedPaths.add(path);
		}
		const versions = new Map<string, CurrentDocumentVersion>();
		for (const { shard, locations } of indexed) {
			const ids = new Set<number>();
			for (const path of wantedPaths)
				for (const id of locations.byPath.get(path) ?? []) ids.add(id);
			for (const docId of [...ids].sort((a, b) => a - b)) {
				if (isInvalidated(shard, docId)) continue;
				const path = getDocPath(shard.base, docId);
				const docRef = shard.base.docTable.docRefsByDocId[docId];
				const generation = shard.base.docTable.generationByDocId[docId];
				versions.set(path, {
					path,
					docRef,
					docGeneration: Number.isFinite(generation) ? generation : 0,
					shardId: shard.shardId,
					shardGeneration: shard.generation,
				});
			}
		}
		return versions;
	}

	private forBase(base: ResidentBase): Locations {
		const cached = this.locations.get(base);
		if (cached != null) return cached;
		const byPath = new Map<string, number[]>();
		const pathsByDocRef = new Map<number, Set<string>>();
		for (let id = 0; id < base.docTable.docCount; id++) {
			const path = getDocPath(base, id),
				ref = base.docTable.docRefsByDocId[id];
			if (!path || !Number.isFinite(ref) || ref <= 0) continue;
			const ids = byPath.get(path) ?? [];
			ids.push(id);
			byPath.set(path, ids);
			const paths = pathsByDocRef.get(ref) ?? new Set<string>();
			paths.add(path);
			pathsByDocRef.set(ref, paths);
		}
		const locations = { byPath, pathsByDocRef };
		this.locations.set(base, locations);
		return locations;
	}
}
