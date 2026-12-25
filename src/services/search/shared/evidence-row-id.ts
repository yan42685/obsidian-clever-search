import type {
	LexicalDocEvidenceLocator,
	LexicalBlockEvidenceLocator,
} from "./file-snapshot-store";
export function buildLexicalDocEvidenceRowId(
	locator: LexicalDocEvidenceLocator,
): string {
	return `${locator.shardId}:${locator.shardGeneration}:${locator.docRef}:${locator.generation}`;
}

export function buildLexicalBlockEvidenceRowId(
	locator: LexicalBlockEvidenceLocator,
): string {
	return `${locator.shardId}:${locator.shardGeneration}:${locator.docRef}:${locator.generation}:${locator.blockOrdinal}`;
}
