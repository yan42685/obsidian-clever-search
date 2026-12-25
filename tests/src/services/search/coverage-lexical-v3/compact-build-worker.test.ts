import { readFileSync } from "fs";
import { Worker as NodeWorker } from "worker_threads";
import { buildSync } from "esbuild";
import {
	buildCompactArtifacts,
	type CompactBuildOptions,
} from "src/services/search/coverage-lexical-v3/compact/build-client";
import { buildResidentHotBaseArtifacts } from "src/services/search/coverage-lexical-v3/build";
import { buildShardColdEvidenceRows } from "src/services/search/coverage-lexical-v3/build/cold-evidence-rows";
import type { IndexedDocument } from "src/globals/search-types";
import type { ResidentShardDescriptor } from "src/services/search/coverage-lexical-v3/shards";
import { TokenizerCore } from "src/services/search/tokenizer-core";

const config = {
	enableChinesePatch: false,
	enableStopWordsEn: true,
	enableStopWordsZh: false,
	stopWordsEn: new Set(["the"]),
};
const tokenizer = new TokenizerCore(config, { cut: (text) => [text] });
const tokenize = (text: string) => tokenizer.tokenizeSequence(text, "index");
const documents: IndexedDocument[] = Array.from({ length: 35 }, (_, index) => ({
	path: `notes/note${index}.md`,
	basename: `note${index}`,
	folder: "notes",
	docRef: index + 1,
	generation: 1,
	content: `the cache dataStructure target${index}`,
	headings: "cache",
	tags: "#test",
}));
const descriptor: ResidentShardDescriptor = {
	shardId: "output",
	generation: 1,
	state: "sealed",
	sourceBytes: 4096,
	docCount: documents.length,
	createdOrder: 1,
	artifactOwner: "output",
};
let started: number, terminated: number, done: number, maxBatch: number;
const factory: NonNullable<CompactBuildOptions["factory"]> = (source) => {
	started++;
	const worker = new NodeWorker(
		`const {parentPort}=require('worker_threads');global.self=global;global.postMessage=(data,transfer)=>parentPort.postMessage(data,transfer);global.fetch=()=>{throw Error('network forbidden')};parentPort.on('message',data=>self.onmessage({data}));\n${source}`,
		{ eval: true },
	);
	const adapter = {
		onmessage: null as ((event: MessageEvent) => void) | null,
		onerror: null as ((event: { message: string }) => void) | null,
		onmessageerror: null,
		postMessage(message: { documents?: unknown[] }) {
			maxBatch = Math.max(maxBatch, message.documents?.length ?? 0);
			worker.postMessage(message);
		},
		terminate() {
			terminated++;
			void worker.terminate();
		},
	};
	worker.on("message", (data) => {
		if (data.type === "done") done++;
		adapter.onmessage?.({ data } as MessageEvent);
	});
	worker.on("error", (error) => adapter.onerror?.({ message: error.message }));
	return adapter as unknown as Worker;
};

beforeAll(() => {
	const result = buildSync({
		entryPoints: [
			"src/services/search/coverage-lexical-v3/compact/build-worker.ts",
		],
		bundle: true,
		write: false,
		platform: "browser",
		format: "iife",
		target: "es2020",
		minify: true,
	});
	(globalThis as any).__COMPACT_BUILD_WORKER_SOURCE__ =
		result.outputFiles[0].text;
});
beforeEach(() => {
	started = 0;
	terminated = 0;
	done = 0;
	maxBatch = 0;
});
afterAll(() => {
	delete (globalThis as any).__COMPACT_BUILD_WORKER_SOURCE__;
});

// Normalize cross-realm collection/typed-array prototypes from worker_threads.
function canonical(value: unknown): string {
	return JSON.stringify(value, (_key, item) => {
		if (ArrayBuffer.isView(item))
			return {
				type: item.constructor.name,
				values: Array.from(item as unknown as ArrayLike<number>),
			};
		if (Object.prototype.toString.call(item) === "[object Map]")
			return [...item.entries()];
		if (Object.prototype.toString.call(item) === "[object Set]")
			return [...item.values()];
		return item;
	});
}

function expected() {
	const artifacts = buildResidentHotBaseArtifacts(documents, tokenize);
	return { ...artifacts, ...buildShardColdEvidenceRows(artifacts, descriptor) };
}

test("real worker builds identical hot and cold artifacts with bounded input batches", async () => {
	const result = await buildCompactArtifacts(documents, descriptor, tokenize, {
		config,
		factory,
	});
	expect(canonical(result)).toBe(canonical(expected()));
	expect(started).toBe(1);
	expect(done).toBe(1);
	expect(terminated).toBe(1);
	expect(maxBatch).toBe(32);
	// The caller's live documents remain owned by the main thread.
	expect(documents[0].content).toContain("cache");
});

test("cached binary initializes and performs real Chinese segmentation without a resource fetch", async () => {
	const chineseConfig = { ...config, enableChinesePatch: true };
	const binary = Uint8Array.from(readFileSync("node_modules/jieba-wasm/pkg/web/jieba_rs_wasm_bg.wasm")).buffer;
	const result = await buildCompactArtifacts(
		[{ ...documents[0], content: "知识管理 数据库设计 中文分词" }],
		{ ...descriptor, docCount: 1 },
		() => {
			throw new Error("main fallback must not run");
		},
		{ config: chineseConfig, factory, jiebaBinary: binary },
	);
	expect(binary.byteLength).toBeGreaterThan(0);
	expect(result.base.docTable.docCount).toBe(1);
	expect(done).toBe(1);
	expect(terminated).toBe(1);
	expect(result.hanBodyEvidenceRows.length).toBeGreaterThan(0);
});

test.each(["startup", "runtime", "timeout", "decode"])(
	"%s failure terminates and falls back before publishing",
	async (kind) => {
		let cleanup = 0;
		const failedFactory = (() => {
			if (kind === "startup") throw new Error("startup");
			const worker: any = {
				terminate() {
					cleanup++;
				},
				postMessage() {
					if (kind === "runtime")
						queueMicrotask(() => worker.onerror({ message: "runtime" }));
					if (kind === "decode") queueMicrotask(() => worker.onmessageerror());
				},
			};
			return worker;
		}) as NonNullable<CompactBuildOptions["factory"]>;
		const result = await buildCompactArtifacts(
			documents,
			descriptor,
			tokenize,
			{ config, factory: failedFactory, timeoutMs: 10 },
		);
		expect(canonical(result)).toBe(canonical(expected()));
		expect(cleanup).toBe(kind === "startup" ? 0 : 1);
	},
);

test("cancellation terminates an unresponsive worker and never falls back", async () => {
	const controller = new AbortController();
	let cleanup = 0;
	const pending = buildCompactArtifacts(
		documents,
		descriptor,
		() => {
			throw Error("fallback ran");
		},
		{
			config,
			signal: controller.signal,
			factory: (() => ({
				postMessage() {},
				terminate() {
					cleanup++;
				},
			})) as any,
		},
	);
	controller.abort();
	await expect(pending).rejects.toThrow("Compact cancelled");
	expect(cleanup).toBe(1);
});

test("a pre-cancelled request starts no worker", async () => {
	const controller = new AbortController();
	controller.abort();
	await expect(
		buildCompactArtifacts(documents, descriptor, tokenize, {
			config,
			factory,
			signal: controller.signal,
		}),
	).rejects.toThrow("cancelled");
	expect(started).toBe(0);
});

test("default Blob startup failure revokes its URL before cooperative fallback", async () => {
 const originalWorker = (globalThis as any).Worker;
 const create = jest.spyOn(URL, "createObjectURL").mockReturnValue("blob:compact-test");
 const revoke = jest.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
 (globalThis as any).Worker = class { constructor() { throw Error("CSP rejected"); } };
 try {
  const result = await buildCompactArtifacts(documents, descriptor, tokenize, { config });
  expect(canonical(result)).toBe(canonical(expected()));
  expect(revoke).toHaveBeenCalledWith("blob:compact-test");
 } finally {
  (globalThis as any).Worker = originalWorker; create.mockRestore(); revoke.mockRestore();
 }
});

test("Chinese Worker without a ready cached binary safely falls back",async()=>{
 const result=await buildCompactArtifacts(documents,descriptor,tokenize,{config:{...config,enableChinesePatch:true},factory});
 expect(canonical(result)).toBe(canonical(expected()));expect(done).toBe(0);expect(terminated).toBe(1);
});
