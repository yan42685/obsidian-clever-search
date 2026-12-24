import { chooseInternalCompactPlan } from "src/services/search/coverage-lexical-v3/compact/planner";
import { reuseResidentShardArtifacts } from "src/services/search/coverage-lexical-v3/artifact-loader";
import {
	buildResidentHotBaseArtifacts,
	buildResidentHotBaseArtifactsCooperatively,
	buildResidentHotBaseArtifactsStreaming,
} from "src/services/search/coverage-lexical-v3/build";
import { ResidentVersionLookup } from "src/services/search/coverage-lexical-v3/version-lookup";
import { getDocPath } from "src/services/search/coverage-lexical-v3/recall";
import { CoverageLexicalV3Engine } from "src/services/search/coverage-lexical-v3/engine";
import {
	estimateDocumentSourceBytes,
	withMeasuredContentSize,
} from "src/services/search/coverage-lexical-v3/append-planner";
import { splitDocumentsBySourceBytes } from "src/services/search/coverage-lexical-v3/active-shard-publisher";
import type { ResidentIndexView } from "src/services/search/coverage-lexical-v3/layout/types";
const docs = Array.from({ length: 32 }, (_, i) => ({
	path: "n/" + i + ".md",
	basename: "project" + i,
	folder: "n",
	content: "中文检索 alpha beta 项目 " + i,
	docRef: i + 1,
	generation: 1,
}));
function shard(id: string, input = docs) {
	const a = buildResidentHotBaseArtifacts(input);
	return {
		shardId: id,
		generation: 1,
		base: { ...a.base, fuzzyRescue: a.fuzzyRescueIndex },
	};
}
function full(view: ResidentIndexView, invalid: Set<string>) {
	const map = new Map<string, any>();
	for (const s of view.shards)
		for (let id = 0; id < s.base.docTable.docCount; id++) {
			if (invalid.has(s.shardId + ":" + id)) continue;
			const path = getDocPath(s.base, id),
				docRef = s.base.docTable.docRefsByDocId[id],
				gen = s.base.docTable.generationByDocId[id];
			if (path && docRef > 0 && Number.isFinite(docRef))
				map.set(path, {
					path,
					docRef,
					docGeneration: Number.isFinite(gen) ? gen : 0,
					shardId: s.shardId,
					shardGeneration: s.generation,
				});
		}
	return map;
}
test("targeted locations preserve full-scan path shadowing, ref fallback and ordering across reloads", () => {
	const lookup = new ResidentVersionLookup();
	const base = shard("sealed");
	for (let round = 0; round < 8; round++) {
		const changed = docs
			.slice(0, 16)
			.map((d, i) => ({
				...d,
				path: i % 3 === 0 ? "renamed/" + i + ".md" : d.path,
				docRef: i % 5 === 0 ? 100 + i : d.docRef,
				generation: round + 2,
			}));
		const view: ResidentIndexView = {
			version: 1,
			shards: [base, shard("active:overlay", changed)],
		};
		const invalid = new Set(["sealed:" + round, "sealed:" + (round + 1)]);
		const refs = [1, 2, 6, round + 1],
			paths = ["n/1.md", "n/6.md", "renamed/0.md"];
		const got = lookup.collect(view, paths, refs, (s, id) =>
			invalid.has(s.shardId + ":" + id),
		);
		const expected = full(view, invalid);
		for (const path of paths) expect(got.get(path)).toEqual(expected.get(path));
		for (const ref of refs)
			expect([...got.values()].find((x) => x.docRef === ref)).toEqual(
				[...expected.values()].find((x) => x.docRef === ref),
			);
	}
});
test("cooperative artifacts are identical, yield to host and honor cancellation", async () => {
	const expected = buildResidentHotBaseArtifacts(docs);
	let ticked = false;
	const timer = setTimeout(() => {
		ticked = true;
	}, 0);
	const result = await buildResidentHotBaseArtifactsCooperatively(
		docs,
		(text) => {
			const end = Date.now() + 1;
			while (Date.now() < end) {}
			return text.split(/\s+/);
		},
	);
	clearTimeout(timer);
	expect(ticked).toBe(true);
	expect(result.base.docTable.docCount).toBe(32);
	expect(await buildResidentHotBaseArtifactsCooperatively(docs)).toEqual(
		expected,
	);
	await expect(
		buildResidentHotBaseArtifactsCooperatively(docs, undefined, () => true),
	).rejects.toThrow("cancelled");
});
test("UTF8 chunking preserves oversized documents and source totals", () => {
	const input = docs.map((d) => ({
		...d,
		content: "中文😀".repeat(20),
		size: 1,
	}));
	const chunks = splitDocumentsBySourceBytes(input, 700);
	expect(chunks.flat()).toEqual(input);
	for (const chunk of chunks)
		expect(
			chunk.reduce((n, d) => n + estimateDocumentSourceBytes(d), 0),
		).toBeLessThanOrEqual(700);
	expect(splitDocumentsBySourceBytes([input[0]], 1)).toEqual([[input[0]]]);
	expect(
		estimateDocumentSourceBytes({ ...input[0], content: undefined, size: 300 }),
	).toBeGreaterThan(300);
});
test("streaming cold evidence is addressed by output shard and generation", async () => {
	const rows: any[] = [];
	const a = await buildResidentHotBaseArtifactsStreaming(
		docs,
		undefined,
		{
			publishBodyEvidence: async (x) => {
				rows.push(...x);
			},
			publishHanDocEvidence: async (x) => {
				rows.push(...x);
			},
			publishHanBodyEvidence: async (x) => {
				rows.push(...x);
			},
		},
		{ shardId: "base-7", shardGeneration: 19 },
	);
	expect(a.base.docTable.docCount).toBe(32);
	expect(rows.length).toBeGreaterThan(0);
	expect(
		rows.every((x) => x.shardId === "base-7" && x.shardGeneration === 19),
	).toBe(true);
});
test("single and multi-shard exact fuzzy Top20 matches previous merged lookup behavior", () => {
	for (const shards of [
		[shard("a")],
		[shard("a", docs.slice(0, 16)), shard("b", docs.slice(16))],
	]) {
		const engine = new CoverageLexicalV3Engine();
		engine.loadResidentIndexView({ version: 1, shards });
		for (const query of ["alpha", "project1", "projet1", "中文检索"]) {
			const got = engine.search(query);
			const merged = new Map<string, Uint32Array>();
			let count = 0,
				bytes = 0;
			for (const s of shards) {
				const f = s.base.fuzzyRescue;
				count += f.indexedMetadataFamilyCount;
				bytes += f.bytes;
				for (const [
					k,
					v,
				] of f.candidateMetadataShardLocalFamilySlotsByFuzzyLookupKey)
					merged.set(k, v);
			}
			engine.setFuzzyRescueIndex({
				candidateMetadataShardLocalFamilySlotsByFuzzyLookupKey:
					shards.length === 1 ? merged : new Map(),
				indexedMetadataFamilyCount: count,
				bytes,
				fuzzyLookupKeyCount: shards.length === 1 ? merged.size : 0,
			});
			expect(engine.search(query).rankedCandidates.slice(0, 20)).toEqual(
				got.rankedCandidates.slice(0, 20),
			);
		}
	}
});

test("body UTF8 is measured once per exact content value, old size cannot override it", () => {
	const d = { ...docs[0], content: "中文😀 abc", size: 1 };
	const encoder = jest.spyOn(TextEncoder.prototype, "encode");
	try {
		withMeasuredContentSize(d);
		for (let i = 0; i < 4; i++)
			expect(estimateDocumentSourceBytes(d)).toBeGreaterThan(
				Buffer.byteLength(d.content),
			);
		expect(encoder.mock.calls.filter((x) => x[0] === d.content)).toHaveLength(
			1,
		);
		const old = d.content;
		d.content = "new 中文😀";
		estimateDocumentSourceBytes(d);
		expect(encoder.mock.calls.filter((x) => x[0] === old)).toHaveLength(1);
		expect(encoder.mock.calls.filter((x) => x[0] === d.content)).toHaveLength(
			1,
		);
	} finally {
		encoder.mockRestore();
	}
});
test("query snapshot retains original generation and invalidations across overlay switch", () => {
	const engine = new CoverageLexicalV3Engine();
	engine.loadResidentIndexView({ version: 1, shards: [shard("base")] });
	const pinned = engine.snapshotForSearch();
	const before = pinned.search("alpha");
	engine.loadOverlayResidentShard(
		shard(
			"base:overlay",
			docs
				.slice(0, 1)
				.map((d) => ({ ...d, content: "replacement", generation: 2 })),
		),
	);
	engine.loadShardInvalidations([
		{
			shardId: "base",
			shardGeneration: 1,
			docRef: 1,
			docGeneration: 1,
			reason: "superseded",
			createdAt: 1,
		},
	]);
	expect(pinned.search("alpha").rankedCandidates).toEqual(
		before.rankedCandidates,
	);
	expect(pinned.getResidentIndexView()?.shards).toHaveLength(1);
	expect(engine.getResidentIndexView()?.shards).toHaveLength(2);
});

test("reload only reuses exact artifact owner, id and generation with full-loader fallback", async () => {
	const a = shard("a"),
		descriptor = {
			shardId: "a",
			generation: 1,
			state: "active" as const,
			sourceBytes: 500,
			docCount: 32,
			createdOrder: 0,
			artifactOwner: "owner-a",
		};
	const fallback = { loadResidentShard: jest.fn(async () => undefined) };
	const loader = reuseResidentShardArtifacts(
		{ version: 1, shards: [a], shardRegistry: [descriptor] },
		fallback,
	);
	expect(await loader.loadResidentShard(descriptor)).toBe(a);
	expect(fallback.loadResidentShard).not.toHaveBeenCalled();
	await loader.loadResidentShard({ ...descriptor, artifactOwner: "other" });
	await loader.loadResidentShard({ ...descriptor, generation: 2 });
	expect(fallback.loadResidentShard).toHaveBeenCalledTimes(2);
});

test('automatic internal compact defers legacy oversized live payloads and still allows small live output',()=>{
 const descriptor={shardId:'legacy',generation:1,state:'sealed' as const,sourceBytes:32*1024*1024,staleSourceBytes:8*1024*1024,docCount:100,createdOrder:0,artifactOwner:'legacy'};
 expect(chooseInternalCompactPlan([descriptor])).toBeNull();
 expect(chooseInternalCompactPlan([{...descriptor,staleSourceBytes:28*1024*1024}])?.kind).toBe('internal');
});
