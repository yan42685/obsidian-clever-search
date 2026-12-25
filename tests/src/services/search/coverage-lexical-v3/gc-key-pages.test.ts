import "fake-indexeddb/auto";
import Dexie from "dexie";
import { runCoverageLexicalV3StorageGc, createCoverageLexicalV3GcSweep, restartCoverageLexicalV3GcSweep } from "src/services/search/coverage-lexical-v3/gc";
import { buildResidentHotBaseArtifacts } from "src/services/search/coverage-lexical-v3/build";

let serial = 0;
async function fixture() {
 const db = new Dexie("gc-key-pages-" + (++serial));
 db.version(1).stores({artifacts:"id,shardId,generation,artifactOwner",snapshots:"snapshotId",registry:"shardId",overlay:"id",invalidations:"id",jobs:"jobId",temp:"jobId",body:"id",hanDoc:"id",hanBody:"id"});
 await db.open();
 const tables:any = Object.fromEntries(Object.entries({residentShardArtifacts:"artifacts",snapshotManifests:"snapshots",shardRegistry:"registry",activeOverlayJournal:"overlay",invalidations:"invalidations",compactJobs:"jobs",compactTempArtifacts:"temp",lexicalBodyEvidence:"body",lexicalHanDocEvidence:"hanDoc",lexicalHanBodyEvidence:"hanBody"}).map(([key,name])=>[key,db.table(name)]));
 return {db,tables};
}
const descriptor = {shardId:"base:colon",generation:1,state:"active" as const,sourceBytes:1,docCount:1,createdOrder:1,artifactOwner:"owner"};
const document = {path:"current.md",basename:"current",folder:"",content:"current target",docRef:7,generation:2};

test("old-schema key pages reuse hot bases and eventually remove all stale rows without value reads",async()=>{
 const {db,tables}=await fixture();
 try {
  const {base}=buildResidentHotBaseArtifacts([document]);
  await tables.shardRegistry.put(descriptor);
  await tables.residentShardArtifacts.put({id:"owner@1",shardId:descriptor.shardId,generation:1,artifactOwner:"owner",base,createdAt:1});
  const current=descriptor.shardId+":1:7:2:0";
  for(const name of ["lexicalBodyEvidence","lexicalHanBodyEvidence"])await tables[name].bulkPut([{id:current},...Array.from({length:520},(_,i)=>({id:"dead:namespace:1:"+(i+1)+":1:0"}))]);
  await tables.lexicalHanDocEvidence.bulkPut([{id:descriptor.shardId+":1:7:2"},{id:descriptor.shardId+":1:7:1"}]);
  await tables.compactTempArtifacts.put({jobId:"orphan",shard:{huge:true}});
  const noRead=()=>{throw Error("unexpected value materialization")};
  for(const name of ["residentShardArtifacts","compactTempArtifacts","lexicalBodyEvidence","lexicalHanDocEvidence","lexicalHanBodyEvidence"])jest.spyOn(tables[name],"toArray").mockImplementation(noRead);
  const get=jest.spyOn(tables.residentShardArtifacts,"get").mockImplementation(noRead);
  const view={version:1 as const,shards:[{shardId:descriptor.shardId,generation:1,base}],shardRegistry:[descriptor]};
  let removed=0;
  for(let i=0;i<20;i++){const r=await runCoverageLexicalV3StorageGc({tables,residentIndexView:view});removed+=r.coldEvidenceRowsRemoved;expect(r.coldEvidenceRowsRemoved+r.compactTempArtifactsRemoved).toBeLessThanOrEqual(256);if(!r.hasMoreWork)break;}
  expect(removed).toBe(1041);expect(get).not.toHaveBeenCalled();
  expect(await tables.lexicalBodyEvidence.toCollection().primaryKeys()).toEqual([current]);
  expect(await tables.lexicalHanBodyEvidence.count()).toBe(1);expect(await tables.lexicalHanDocEvidence.count()).toBe(1);expect(await tables.compactTempArtifacts.count()).toBe(0);
 }finally{await db.delete();}
});

test("cancelled and failed deletes restart without leaking pages or advancing past survivors",async()=>{
 const {db,tables}=await fixture();
 try{
  await tables.lexicalBodyEvidence.bulkPut(Array.from({length:600},(_,i)=>({id:"orphan:1:"+(i+1)+":1:0"})));
  let current=true;const native=tables.lexicalBodyEvidence.delete.bind(tables.lexicalBodyEvidence);
  const deletion=jest.spyOn(tables.lexicalBodyEvidence,"delete").mockImplementation(async(key:any)=>{await native(key);current=false;});
  const cancelled=await runCoverageLexicalV3StorageGc({tables,isCurrent:()=>current});expect(cancelled.coldEvidenceRowsRemoved).toBe(1);
  deletion.mockImplementationOnce(async()=>{throw Error("transaction abort")});
  await expect(runCoverageLexicalV3StorageGc({tables})).rejects.toThrow("transaction abort");deletion.mockRestore();
  db.close();await db.open();
  for(let i=0;i<3;i++)await runCoverageLexicalV3StorageGc({tables});
  expect(await tables.lexicalBodyEvidence.count()).toBe(0);
 }finally{await db.delete();}
});

test("ready Fold generations retain durable outputs until intent settles and terminal residue is reclaimed",async()=>{
 const {db,tables}=await fixture();
 try{
  await tables.compactJobs.put({jobId:"ready",status:"ready_to_commit",outputShardId:"base:colon",fold:{outputGeneration:2}});
  await tables.residentShardArtifacts.put({id:"base:colon@fold-2@2",shardId:"base:colon",generation:2,base:{}});
  await tables.compactTempArtifacts.put({jobId:"ready",shard:{}});
  await tables.lexicalBodyEvidence.put({id:"base:colon:2:7:2:0"});
  await runCoverageLexicalV3StorageGc({tables});
  expect(await tables.residentShardArtifacts.count()).toBe(1);expect(await tables.compactTempArtifacts.count()).toBe(1);expect(await tables.lexicalBodyEvidence.count()).toBe(1);
  await tables.compactJobs.put({jobId:"ready",status:"aborted",outputShardId:"base:colon"});
  await runCoverageLexicalV3StorageGc({tables});
  expect(await tables.residentShardArtifacts.count()).toBe(0);expect(await tables.compactTempArtifacts.count()).toBe(0);expect(await tables.lexicalBodyEvidence.count()).toBe(0);
 }finally{await db.delete();}
});

test("a missing hot view falls back to a single rooted resident read",async()=>{
 const {db,tables}=await fixture();
 try{
  const {base}=buildResidentHotBaseArtifacts([document]);await tables.shardRegistry.put(descriptor);
  await tables.residentShardArtifacts.put({id:"owner@1",shardId:descriptor.shardId,generation:1,base});
  const get=jest.spyOn(tables.residentShardArtifacts,"get");
  await runCoverageLexicalV3StorageGc({tables});expect(get).toHaveBeenCalledTimes(1);expect(get).toHaveBeenCalledWith("owner@1");
 }finally{await db.delete();}
});

test("distinct artifact owners at the same shard generation root the union of snapshot and registry evidence",async()=>{
 const {db,tables}=await fixture();
 try{
  const old=buildResidentHotBaseArtifacts([{...document,generation:1}]).base;
  const current=buildResidentHotBaseArtifacts([document]).base;
  const oldDescriptor={...descriptor,artifactOwner:"previous-owner"};
  await tables.shardRegistry.put(descriptor);
  await tables.snapshotManifests.put({snapshotId:"committed",status:"committed",createdAt:1,shardDescriptors:[oldDescriptor],artifactRefs:[oldDescriptor],overlayJournalRefs:[]});
  await tables.residentShardArtifacts.bulkPut([{id:"owner@1",shardId:descriptor.shardId,generation:1,base:current},{id:"previous-owner@1",shardId:descriptor.shardId,generation:1,base:old}]);
  await tables.lexicalHanDocEvidence.bulkPut([1,2,3].map(generation=>({id:descriptor.shardId+":1:7:"+generation})));
  const get=jest.spyOn(tables.residentShardArtifacts,"get");
  await runCoverageLexicalV3StorageGc({tables,residentIndexView:{version:1,shards:[{shardId:descriptor.shardId,generation:1,base:current}],shardRegistry:[descriptor]}});
  expect(get).toHaveBeenCalledTimes(1);expect(get).toHaveBeenCalledWith("previous-owner@1");
  expect(await tables.lexicalHanDocEvidence.toCollection().primaryKeys()).toEqual([descriptor.shardId+":1:7:1",descriptor.shardId+":1:7:2"]);
 }finally{await db.delete();}
});

test("key pagination crosses multiple live pages and still finds later orphans",async()=>{
 const {db,tables}=await fixture();
 try{
  await tables.shardRegistry.put(descriptor);
  await tables.activeOverlayJournal.put({id:"entry",activeShardId:descriptor.shardId,activeShardGeneration:1,sequence:1});
  const prefix=descriptor.shardId+"@overlay-1-1:overlay:1:";
  await tables.lexicalBodyEvidence.bulkPut([...Array.from({length:600},(_,i)=>({id:prefix+(i+1)+":1:0"})),{id:"zzz-orphan:1:1:1:0"}]);
  const array=jest.spyOn(tables.lexicalBodyEvidence,"toArray").mockImplementation(()=>{throw Error("no payload scan")});
  const result=await runCoverageLexicalV3StorageGc({tables});
  expect(result.coldEvidenceRowsRemoved).toBe(1);expect(await tables.lexicalBodyEvidence.count()).toBe(600);expect(array).not.toHaveBeenCalled();
 }finally{await db.delete();}
});

test("a finite sweep resumes after its scan quota across a live prefix larger than 1024 keys",async()=>{
 const {db,tables}=await fixture();
 try {
  await tables.shardRegistry.put(descriptor);
  await tables.activeOverlayJournal.put({id:"entry",activeShardId:descriptor.shardId,activeShardGeneration:1,sequence:1});
  const prefix=descriptor.shardId+"@overlay-1-1:overlay:1:";
  await tables.lexicalBodyEvidence.bulkPut([...Array.from({length:2500},(_,i)=>({id:prefix+(i+1)+":1:0"})),{id:"zzz-orphan:1:1:1:0"}]);
  const sweep=createCoverageLexicalV3GcSweep();
  const first=await runCoverageLexicalV3StorageGc({tables,sweep});
  expect(first.hasMoreWork).toBe(true);expect(first.coldEvidenceRowsRemoved).toBe(0);
  let done=false;
  for(let i=0;i<5;i++){const result=await runCoverageLexicalV3StorageGc({tables,sweep});if(!result.hasMoreWork){done=true;break;}}
  expect(done).toBe(true);expect(await tables.lexicalBodyEvidence.count()).toBe(2500);
 } finally {await db.delete();}
});

test("a root change reopens completed tables and wraps the preserved cursor",async()=>{
 const {db,tables}=await fixture();
 try{
  await tables.shardRegistry.put(descriptor);
  await tables.activeOverlayJournal.put({id:"entry",activeShardId:descriptor.shardId,activeShardGeneration:1,sequence:1});
  const prefix=descriptor.shardId+"@overlay-1-1:overlay:1:";
  await tables.lexicalBodyEvidence.bulkPut(Array.from({length:1200},(_,i)=>({id:prefix+(i+1)+":1:0"})));
  const sweep=createCoverageLexicalV3GcSweep();
  let result=await runCoverageLexicalV3StorageGc({tables,sweep});
  while(result.hasMoreWork)result=await runCoverageLexicalV3StorageGc({tables,sweep});
  expect(sweep.completed.has(tables.lexicalBodyEvidence)).toBe(true);
  await tables.lexicalBodyEvidence.put({id:"000-newly-collectible:1:1:1:0"});
  restartCoverageLexicalV3GcSweep(sweep);
  result=await runCoverageLexicalV3StorageGc({tables,sweep});
  while(result.hasMoreWork)result=await runCoverageLexicalV3StorageGc({tables,sweep});
  expect(await tables.lexicalBodyEvidence.count()).toBe(1200);
 }finally{await db.delete();}
});

test("cancelling while enumerating one very large resident document never collects its evidence",async()=>{
 const {db,tables}=await fixture();
 try{
  const base:any={docTable:{docCount:1,docRefsByDocId:[7],generationByDocId:[2],bodyBlockStartByDocId:[0],bodyBlockCountByDocId:[600]},bodyBlocks:{blockOrdinalByBlockId:Array.from({length:600},(_,i)=>i)}};
  await tables.shardRegistry.put(descriptor);
  await tables.lexicalBodyEvidence.put({id:descriptor.shardId+":1:7:2:599"});
  await tables.compactTempArtifacts.put({jobId:"orphan"});
  let calls=0;
  const result=await runCoverageLexicalV3StorageGc({tables,residentIndexView:{version:1,shards:[{shardId:descriptor.shardId,generation:1,base}],shardRegistry:[descriptor]},isCurrent:()=>++calls<3});
  expect(result.coldEvidenceRowsRemoved).toBe(0);expect(await tables.lexicalBodyEvidence.count()).toBe(1);expect(await tables.compactTempArtifacts.count()).toBe(1);
  await runCoverageLexicalV3StorageGc({tables,residentIndexView:{version:1,shards:[{shardId:descriptor.shardId,generation:1,base}],shardRegistry:[descriptor]}});
  expect(await tables.lexicalBodyEvidence.count()).toBe(1);expect(await tables.compactTempArtifacts.count()).toBe(0);
 }finally{await db.delete();}
});

test("a bounded pass makes progress in every cold table despite earlier-table debt", async () => {
 const {db,tables}=await fixture();
 try {
  for(const name of ["lexicalBodyEvidence","lexicalHanDocEvidence","lexicalHanBodyEvidence"])
   await tables[name].bulkPut(Array.from({length:300},(_,i)=>({id:`orphan:1:${i+1}:1${name.includes('Doc')?'':':0'}`})));
  const result=await runCoverageLexicalV3StorageGc({tables});
  expect(result.coldEvidenceRowsRemoved).toBeLessThanOrEqual(256);
  for(const name of ["lexicalBodyEvidence","lexicalHanDocEvidence","lexicalHanBodyEvidence"])
   expect(await tables[name].count()).toBeLessThan(300);
 } finally { await db.delete(); }
});

test("terminal jobs and temp are reclaimed while recoverable durable intents survive", async () => {
 const {db,tables}=await fixture();
 try {
  for(const status of ["aborted","failed","building","ready_to_commit","committed"]) {
   await tables.compactJobs.put({jobId:status,status,outputShardId:status});
   await tables.compactTempArtifacts.put({jobId:status});
  }
  await runCoverageLexicalV3StorageGc({tables});
  expect(await tables.compactJobs.toCollection().primaryKeys()).toEqual(["building","committed","ready_to_commit"]);
  expect(await tables.compactTempArtifacts.toCollection().primaryKeys()).toEqual(["building","committed","ready_to_commit"]);
 } finally { await db.delete(); }
});
