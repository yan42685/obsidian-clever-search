import "fake-indexeddb/auto";
import Dexie from "dexie";
import { collectDeletedDocumentHistory, type DocumentGcCursor } from "src/services/search/coverage-lexical-v3/document-gc";

let serial = 0;
async function fixture() {
 const db:any = new Dexie("document-history-gc-" + ++serial);
 db.version(1).stores({docRegistry:"docRef,path",docRegistryMeta:"key",fileSnapshots:"id,docRef",hybridDirtyShadows:"id,docRef",lexicalIndexedFileRefs:"path",lexicalIndexedMetadata:"filePath",hybridIndexedFileRefs:"docRef",hybridChunks:"++id,docRef",hybridChunkVectors:"id,docRef",lexicalMutationJournal:"id,docRef",pendingDocOperations:"id,docRef",indexRecoveryState:"id,path"});
 await db.open();
 return {db,database:{db} as any};
}

test("deleted history drains in bounded transactions without reading payloads or reusing identities", async()=>{
 const {db,database}=await fixture();
 try {
  await db.docRegistry.put({docRef:8,path:"deleted.md",deleted:true});
  await db.docRegistryMeta.put({key:"next",value:100});
  await db.fileSnapshots.bulkPut(Array.from({length:80},(_,i)=>({id:`8:${i}`,docRef:8,plainText:"payload"})));
  await db.hybridDirtyShadows.put({id:"8:81",docRef:8,plainText:"shadow"});
  const payloadRead=()=>{throw Error("payload materialization")};
  for(const table of [db.fileSnapshots,db.hybridDirtyShadows]) {
   jest.spyOn(table,"toArray").mockImplementation(payloadRead);
   jest.spyOn(table,"get").mockImplementation(payloadRead);
  }
  const cursor:DocumentGcCursor={};let removed=0;
  for(let n=0;n<20;n++) { const result=await collectDeletedDocumentHistory({database,rootedDocRefs:new Set(),cursor,maxRowsToDelete:10}); expect(result.rowsRemoved).toBeLessThanOrEqual(10); removed+=result.rowsRemoved;if(!result.hasMoreWork)break; }
  expect(removed).toBe(82);expect(await db.docRegistry.count()).toBe(0);expect(await db.fileSnapshots.count()).toBe(0);expect(await db.hybridDirtyShadows.count()).toBe(0);
  expect((await db.docRegistryMeta.get("next")).value).toBe(100);
 } finally {await db.delete();}
});

test.each(["root","live","lexicalIndexedFileRefs","lexicalIndexedMetadata","hybridIndexedFileRefs","hybridChunks","hybridChunkVectors","lexicalMutationJournal","pendingDocOperations","indexRecoveryState"])("keeps identity and history needed by %s", async dependency=>{
 const {db,database}=await fixture();
 try {
  await db.docRegistry.put({docRef:8,path:"keep.md",deleted:dependency!=="live"});
  await db.fileSnapshots.put({id:"8:1",docRef:8,plainText:"old"});
  if(!["root","live"].includes(dependency)) await db[dependency].put({id:"8:job",docRef:8,path:"keep.md",filePath:"keep.md"});
  await collectDeletedDocumentHistory({database,rootedDocRefs:new Set(dependency==="root"?[8]:[]),cursor:{},maxRowsToDelete:20});
  expect(await db.docRegistry.count()).toBe(1);expect(await db.fileSnapshots.count()).toBe(1);
 } finally {await db.delete();}
});

test.each(["lexicalMutationJournal", "pendingDocOperations"])("protects legacy path-only and move source intents in %s until release", async table => {
 const {db,database}=await fixture();
 try {
  await db.docRegistry.bulkPut([{docRef:8,path:"source.md",deleted:true},{docRef:9,path:"target.md",deleted:true}]);
  await db.fileSnapshots.bulkPut([{id:"8:1",docRef:8,plainText:"source"},{id:"9:1",docRef:9,plainText:"target"}]);
  await db[table].put({id:"legacy-move",path:"target.md",oldPath:"source.md"});
  const cursor:DocumentGcCursor={};
  await collectDeletedDocumentHistory({database,rootedDocRefs:new Set(),cursor,maxRowsToDelete:20});
  expect(await db.docRegistry.count()).toBe(2);expect(await db.fileSnapshots.count()).toBe(2);
  await db[table].clear();
  await collectDeletedDocumentHistory({database,rootedDocRefs:new Set(),cursor:{},maxRowsToDelete:20});
  expect(await db.docRegistry.count()).toBe(0);expect(await db.fileSnapshots.count()).toBe(0);
 } finally {await db.delete();}
});

test("failed history deletion rolls back the whole transaction and a fresh lifecycle sweep resumes", async()=>{
 const {db,database}=await fixture();
 try {
  await db.docRegistry.put({docRef:8,path:"deleted.md",deleted:true});
  await db.fileSnapshots.put({id:"8:1",docRef:8,plainText:"history"});
  const remove=jest.spyOn(db.docRegistry,"delete").mockRejectedValueOnce(Error("injected registry delete"));
  await expect(collectDeletedDocumentHistory({database,rootedDocRefs:new Set(),cursor:{},maxRowsToDelete:20})).rejects.toThrow("injected registry delete");
  expect(await db.fileSnapshots.count()).toBe(1);expect(await db.docRegistry.count()).toBe(1);
  remove.mockRestore();
  await collectDeletedDocumentHistory({database,rootedDocRefs:new Set(),cursor:{},maxRowsToDelete:20});
  expect(await db.docRegistry.count()).toBe(0);expect(await db.fileSnapshots.count()).toBe(0);
 } finally {await db.delete();}
});
