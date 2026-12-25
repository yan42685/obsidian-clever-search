import type {
	LexicalBodyEvidenceRow,
	LexicalHanDocEvidenceRow,
	LexicalHanBodyEvidenceRow,
} from "src/services/database/database";
function hasEntries(values?: ArrayLike<unknown>): boolean {
	return values != null && values.length > 0;
}

type PackedUnsignedLane = Uint8Array | Uint16Array | Uint32Array;

export type LexicalBodyEvidencePublishRow = Omit<
	LexicalBodyEvidenceRow,
	"bodyEvidencePayload"
> & {
	exactShardLocalFamilySlots: ArrayLike<number>;
	exactTokenPositions: ArrayLike<number>;
	supportShardLocalFamilySlots: ArrayLike<number>;
	familySupportMaskByEntry: ArrayLike<number>;
};

type DecodedBodyEvidencePayload = Readonly<{
	exactShardLocalFamilySlots: readonly number[];
	exactTokenPositions: readonly number[];
	supportShardLocalFamilySlots: readonly number[];
	familySupportMaskByEntry: readonly number[];
}>;

const BODY_EVIDENCE_PAYLOAD_VERSION = 1;
const PACKED_LANE_ABSENT = 0;
const PACKED_LANE_U8 = 1;
const PACKED_LANE_U16 = 2;
const PACKED_LANE_U32 = 3;

function encodeBodyEvidencePayload(
	row: LexicalBodyEvidencePublishRow,
): Uint8Array {
	const exactShardLocalFamilySlots = packRequiredUnsignedLane(
		row.exactShardLocalFamilySlots,
	);
	const exactTokenPositions = packRequiredUnsignedLane(row.exactTokenPositions);
	const supportShardLocalFamilySlots = packRequiredUnsignedLane(
		row.supportShardLocalFamilySlots,
	);
	const familySupportMaskByEntry = new Uint8Array(row.familySupportMaskByEntry);
	const lanes = [
		exactShardLocalFamilySlots,
		exactTokenPositions,
		supportShardLocalFamilySlots,
		familySupportMaskByEntry,
	];
	const headerBytes = 2 + lanes.length * 5;
	const payloadBytes = lanes.reduce((sum, lane) => sum + lane.byteLength, 0);
	const payload = new Uint8Array(headerBytes + payloadBytes);
	payload[0] = BODY_EVIDENCE_PAYLOAD_VERSION;
	payload[1] = lanes.length;
	const view = new DataView(
		payload.buffer,
		payload.byteOffset,
		payload.byteLength,
	);
	let headerOffset = 2;
	let laneOffset = headerBytes;
	for (const lane of lanes) {
		payload[headerOffset] = encodePackedLaneKind(lane);
		view.setUint32(headerOffset + 1, lane.length, true);
		payload.set(
			new Uint8Array(lane.buffer, lane.byteOffset, lane.byteLength),
			laneOffset,
		);
		headerOffset += 5;
		laneOffset += lane.byteLength;
	}
	return payload;
}

export function decodeBodyEvidencePayload(
	payload: Uint8Array,
): DecodedBodyEvidencePayload {
	if (payload[0] !== BODY_EVIDENCE_PAYLOAD_VERSION) {
		return {
			exactShardLocalFamilySlots: [],
			exactTokenPositions: [],
			supportShardLocalFamilySlots: [],
			familySupportMaskByEntry: [],
		};
	}
	const laneCount = payload[1] ?? 0;
	const headerBytes = 2 + laneCount * 5;
	const view = new DataView(
		payload.buffer,
		payload.byteOffset,
		payload.byteLength,
	);
	const lanes: readonly number[][] = Array.from(
		{ length: laneCount },
		(_, index) => {
			const headerOffset = 2 + index * 5;
			const kind = payload[headerOffset] ?? PACKED_LANE_ABSENT;
			const length = view.getUint32(headerOffset + 1, true);
			let byteOffset = headerBytes;
			for (let previousIndex = 0; previousIndex < index; previousIndex += 1) {
				const previousKind =
					payload[2 + previousIndex * 5] ?? PACKED_LANE_ABSENT;
				const previousLength = view.getUint32(2 + previousIndex * 5 + 1, true);
				byteOffset += previousLength * packedLaneBytesPerElement(previousKind);
			}
			return unpackUnsignedLane(payload, byteOffset, kind, length);
		},
	);
	return {
		exactShardLocalFamilySlots: lanes[0] ?? [],
		exactTokenPositions: lanes[1] ?? [],
		supportShardLocalFamilySlots: lanes[2] ?? [],
		familySupportMaskByEntry: lanes[3] ?? [],
	};
}

function packRequiredUnsignedLane(
	values: ArrayLike<number>,
): PackedUnsignedLane {
	let maxValue = 0;
	for (let index = 0; index < values.length; index += 1) {
		maxValue = Math.max(maxValue, values[index] ?? 0);
	}
	if (maxValue <= 0xff) {
		return new Uint8Array(Array.from(values));
	}
	if (maxValue <= 0xffff) {
		return new Uint16Array(Array.from(values));
	}
	return new Uint32Array(Array.from(values));
}

function encodePackedLaneKind(lane: PackedUnsignedLane): number {
	if (lane.length === 0) {
		return PACKED_LANE_ABSENT;
	}
	if (lane instanceof Uint8Array) {
		return PACKED_LANE_U8;
	}
	if (lane instanceof Uint16Array) {
		return PACKED_LANE_U16;
	}
	return PACKED_LANE_U32;
}

function packedLaneBytesPerElement(kind: number): 0 | 1 | 2 | 4 {
	switch (kind) {
		case PACKED_LANE_U8:
			return 1;
		case PACKED_LANE_U16:
			return 2;
		case PACKED_LANE_U32:
			return 4;
		default:
			return 0;
	}
}

function unpackUnsignedLane(
	payload: Uint8Array,
	byteOffset: number,
	kind: number,
	length: number,
): number[] {
	const view = new DataView(
		payload.buffer,
		payload.byteOffset,
		payload.byteLength,
	);
	switch (kind) {
		case PACKED_LANE_U8:
			return Array.from(payload.slice(byteOffset, byteOffset + length));
		case PACKED_LANE_U16:
			return Array.from({ length }, (_, index) =>
				view.getUint16(byteOffset + index * 2, true),
			);
		case PACKED_LANE_U32:
			return Array.from({ length }, (_, index) =>
				view.getUint32(byteOffset + index * 4, true),
			);
		default:
			return [];
	}
}

export function encodeLexicalBodyEvidence(
	rows: ReadonlyArray<LexicalBodyEvidencePublishRow>,
) {
	return rows
		.filter(
			(row) =>
				hasEntries(row.exactShardLocalFamilySlots) ||
				hasEntries(row.supportShardLocalFamilySlots),
		)
		.map((row) => ({
			id: row.id,
			shardId: row.shardId,
			shardGeneration: row.shardGeneration,
			docRef: row.docRef,
			generation: row.generation,
			blockOrdinal: row.blockOrdinal,
			bodyEvidencePayload: encodeBodyEvidencePayload(row),
		}));
}

export function encodeLexicalHanDocEvidence(
	rows: ReadonlyArray<LexicalHanDocEvidenceRow>,
) {
	return rows
		.filter(
			(row) =>
				hasEntries(row.identityWitnessMatchKeys) ||
				hasEntries(row.routeWitnessMatchKeys) ||
				hasEntries(row.headingWitnessMatchKeys),
		)
		.map((row) => ({
			id: row.id,
			shardId: row.shardId,
			shardGeneration: row.shardGeneration,
			docRef: row.docRef,
			generation: row.generation,
			identityWitnessMatchKeys:
				row.identityWitnessMatchKeys == null
					? undefined
					: new Int32Array(row.identityWitnessMatchKeys),
			identityWitnessTexts:
				row.identityWitnessTexts == null
					? undefined
					: [...row.identityWitnessTexts],
			identityWitnessSourceMaskByDocEntry: new Uint8Array(
				row.identityWitnessSourceMaskByDocEntry,
			),
			routeWitnessMatchKeys:
				row.routeWitnessMatchKeys == null
					? undefined
					: new Int32Array(row.routeWitnessMatchKeys),
			routeWitnessTexts:
				row.routeWitnessTexts == null ? undefined : [...row.routeWitnessTexts],
			routeWitnessSourceMaskByDocEntry: new Uint8Array(
				row.routeWitnessSourceMaskByDocEntry,
			),
			headingWitnessMatchKeys:
				row.headingWitnessMatchKeys == null
					? undefined
					: new Int32Array(row.headingWitnessMatchKeys),
			headingWitnessTexts:
				row.headingWitnessTexts == null
					? undefined
					: [...row.headingWitnessTexts],
		}));
}

export function encodeLexicalHanBodyEvidence(
	rows: ReadonlyArray<LexicalHanBodyEvidenceRow>,
) {
	return rows
		.filter((row) => hasEntries(row.bodyWitnessMatchKeys))
		.map((row) => ({
			id: row.id,
			shardId: row.shardId,
			shardGeneration: row.shardGeneration,
			docRef: row.docRef,
			generation: row.generation,
			blockOrdinal: row.blockOrdinal,
			bodyWitnessMatchKeys:
				row.bodyWitnessMatchKeys == null
					? undefined
					: new Int32Array(row.bodyWitnessMatchKeys),
			bodyWitnessTexts:
				row.bodyWitnessTexts == null ? undefined : [...row.bodyWitnessTexts],
			bodyWitnessStartOffsets: new Uint32Array(row.bodyWitnessStartOffsets),
		}));
}
