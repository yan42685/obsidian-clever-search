import type { Database } from "src/services/database/database";
import { yieldToSearch } from "./yield-to-search";

export type DocumentGcCursor = { after?: number; complete?: boolean };

/** Deleted identities are removed only after every durable consumer releases
 * them. nextDocRef is deliberately never reset: a removed identity is not reusable.
 * Values in snapshots, shadows, vectors and resident artifacts are never read. */
export async function collectDeletedDocumentHistory(params: {
	database: Database;
	rootedDocRefs: ReadonlySet<number>;
	cursor: DocumentGcCursor;
	maxRowsToDelete: number;
	isCurrent?: () => boolean;
}): Promise<{ rowsRemoved: number; hasMoreWork: boolean }> {
	const db = params.database.db;
	let rowsRemoved = 0;
	if (params.cursor.complete || params.isCurrent?.() === false) return { rowsRemoved, hasMoreWork: false };
	let page = params.cursor.after == null ? db.docRegistry.orderBy(":id") : db.docRegistry.where(":id").above(params.cursor.after);
	let rows = await page.limit(32).toArray();
	if (rows.length === 0 && params.cursor.after != null) {
		// A reopened sweep must wrap to include identities that became collectible
		// before the previous pass's cursor.
		params.cursor.after = undefined;
		rows = await db.docRegistry.orderBy(":id").limit(32).toArray();
	}
	for (const row of rows) {
		await yieldToSearch();
		if (params.isCurrent?.() === false) return { rowsRemoved, hasMoreWork: false };
		if (rowsRemoved >= params.maxRowsToDelete) return { rowsRemoved, hasMoreWork: true };
		let finished = true;
		if (row.deleted && !params.rootedDocRefs.has(row.docRef)) {
			await db.transaction("rw", [db.docRegistry, db.fileSnapshots, db.hybridDirtyShadows,
				db.lexicalIndexedFileRefs, db.lexicalIndexedMetadata, db.hybridIndexedFileRefs,
				db.hybridChunks, db.hybridChunkVectors, db.lexicalMutationJournal,
				db.pendingDocOperations, db.indexRecoveryState], async () => {
				const current = await db.docRegistry.get(row.docRef);
				if (!current?.deleted || current.path !== row.path || params.isCurrent?.() === false) return;
				const references = await Promise.all([
					db.lexicalIndexedFileRefs.get(row.path), db.lexicalIndexedMetadata.get(row.path),
					db.hybridIndexedFileRefs.get(row.docRef),
					db.hybridChunks.where("docRef").equals(row.docRef).count(),
					db.hybridChunkVectors.where("docRef").equals(row.docRef).count(),
					// Legacy intents may have no docRef; move intents also retain oldPath.
					// Check their small metadata in this same transaction, so a newly
					// inserted intent cannot race the deletion of its source history.
					db.lexicalMutationJournal.filter(record => record.docRef === row.docRef || record.path === row.path || record.oldPath === row.path).limit(1).count(),
					db.pendingDocOperations.filter(record => record.docRef === row.docRef || record.path === row.path || record.oldPath === row.path).limit(1).count(),
					db.indexRecoveryState.where("path").equals(row.path).count(),
				]);
				if (references.some(Boolean)) return;
				for (const table of [db.fileSnapshots, db.hybridDirtyShadows]) {
					const keys = await table.where("docRef").equals(row.docRef)
						.limit(Math.max(1, params.maxRowsToDelete - rowsRemoved)).primaryKeys();
					if (keys.length > params.maxRowsToDelete - rowsRemoved) { finished = false; return; }
					await table.bulkDelete(keys);
					rowsRemoved += keys.length;
					if (await table.where("docRef").equals(row.docRef).count() > 0) { finished = false; return; }
				}
				if (rowsRemoved >= params.maxRowsToDelete) { finished = false; return; }
				await db.docRegistry.delete(row.docRef);
				rowsRemoved += 1;
			});
		}
		if (!finished) return { rowsRemoved, hasMoreWork: true };
		params.cursor.after = row.docRef;
	}
	params.cursor.complete = rows.length < 32;
	return { rowsRemoved, hasMoreWork: !params.cursor.complete };
}
