import * as client from "src/services/search/coverage-lexical-v3/compact/build-client";
import { publishFoldWithDurableIntent } from "src/services/search/coverage-lexical-v3/fold-publisher";
import { buildResidentHotBaseArtifacts } from "src/services/search/coverage-lexical-v3/build";
import { buildShardColdEvidenceRows } from "src/services/search/coverage-lexical-v3/build/cold-evidence-rows";
import { MemoryActiveOverlayJournalStore } from "src/services/search/coverage-lexical-v3/active-overlay-journal";
import { MemoryCompactJobManifestStore, MemoryCompactTempArtifactStore, runCompactMaintenanceHeal } from "src/services/search/coverage-lexical-v3/compact";
import { createMemoryCoverageLexicalV3ProductionStores } from "src/services/search/coverage-lexical-v3/stores";
import { cachePublishedResidentShardArtifacts } from "src/services/search/coverage-lexical-v3/artifact-loader";
import type { ResidentShardDescriptor } from "src/services/search/coverage-lexical-v3/shards";
import type { CompactTempArtifact } from "src/services/search/coverage-lexical-v3/compact/stores";

const active: ResidentShardDescriptor = {shardId:"active-1",generation:1,state:"active",artifactOwner:"old-owner",createdOrder:1,sourceBytes:0,docCount:0};
const document={path:"fold.md",basename:"fold",folder:"",content:"target cache",docRef:1,generation:2};
const entries=[{id:"active-1@1:1",sequence:1,activeShardId:"active-1",activeShardGeneration:1,operation:"append" as const,document,sourceBytes:12,createdAt:1}];
async function fixture() {
 const stores=createMemoryCoverageLexicalV3ProductionStores({registry:[active]});
 const jobs=new MemoryCompactJobManifestStore(),temp=new MemoryCompactTempArtifactStore(),journal=new MemoryActiveOverlayJournalStore(entries);
 const shards=new Map();
 const resident=cachePublishedResidentShardArtifacts({loadResidentShard:async d=>shards.get(d.artifactOwner),publishResidentShardArtifact:async a=>{shards.set(a.descriptor.artifactOwner,a.shard);},removeResidentShardArtifact:async d=>{shards.delete(d.artifactOwner);}});
 const output={...active,generation:2,artifactOwner:"active-1@fold-2",sourceBytes:12,docCount:1};
 const cold=jest.fn(async (_rows: readonly unknown[])=>{});
 return {stores,jobs,temp,journal,resident,output,cold,params:{stores,residentShardArtifactStore:resident,overlayJournalStore:journal,compactJobStore:jobs,compactTempArtifactStore:temp,activeShard:active,outputDescriptor:output,entries,documents:[document],coldEvidencePublisher:{publishBodyEvidence:cold},now:10}};
}
afterEach(()=>jest.restoreAllMocks());

test("no Worker Fold retains the original full-temp format and commits the new active generation",async()=>{
 const f=await fixture();
 await publishFoldWithDurableIntent(f.params);
 const job=(await f.jobs.loadJobs())[0],temp=await f.temp.loadTempArtifact(job.jobId);
 expect(job.status).toBe("committed");expect(temp?.bodyEvidenceRows?.length).toBeGreaterThan(0);
 expect(await f.stores.shardRegistry.loadRegistry()).toEqual([f.output]);
 expect(await f.journal.loadEntries({activeShardId:active.shardId,activeShardGeneration:1})).toEqual([]);
 expect(await f.resident.loadResidentShard(f.output)).toEqual(temp?.shard);
});

test.each(["none","cold","resident","registry","journal","committed","cancel-before-ready","cancel-during-ready","configuration","generation","prefix","invalidation"])("Fold D boundary: %s",async failure=>{
 const f=await fixture(),controller=new AbortController();let current=true;
 const saveTemp=f.temp.saveTempArtifact.bind(f.temp), saveJob=f.jobs.saveJob.bind(f.jobs), publish=f.resident.publishResidentShardArtifact.bind(f.resident);
 const registry=f.stores.shardRegistry.updateShards.bind(f.stores.shardRegistry), remove=f.journal.removeEntries.bind(f.journal);
 const dispose=jest.fn(),markReady=jest.fn();
 jest.spyOn(f.temp,"saveTempArtifact").mockImplementation(async()=>{throw Error("main full-temp write forbidden");});
 const load=jest.spyOn(f.temp,"loadTempArtifact"),mainResident=jest.spyOn(f.resident,"publishResidentShardArtifact");
 mainResident.mockImplementation(async()=>{throw Error("main resident write forbidden");});
 jest.spyOn(client,"buildCompactArtifacts").mockImplementation(async (documents,descriptor)=>{
  const artifacts=buildResidentHotBaseArtifacts(documents),rows=buildShardColdEvidenceRows(artifacts,descriptor);
  const job=(await f.jobs.loadJobs())[0];
  const full: CompactTempArtifact={jobId:job.jobId,outputShardId:descriptor.shardId,outputDescriptor:descriptor,shard:{shardId:descriptor.shardId,generation:descriptor.generation,base:{...artifacts.base,fuzzyRescue:artifacts.fuzzyRescueIndex}},...rows,createdAt:10};
  await saveTemp(full);
  if(failure==="cancel-before-ready")controller.abort();
  if(failure==="configuration")current=false;
  if(failure==="generation")await f.stores.shardRegistry.updateShard({...active,generation:3});
  if(failure==="prefix")await f.journal.appendEntries([{...entries[0],id:"active-1@1:2",sequence:2}]);
  if(failure==="invalidation")await f.stores.invalidations.appendInvalidations([{shardId:active.shardId,shardGeneration:1,docRef:1,docGeneration:1,reason:"deleted",createdAt:10}]);
  return {...artifacts,bodyEvidenceRows:[],hanDocEvidenceRows:[],hanBodyEvidenceRows:[],workerPersistence:{markReady,dispose,
   publishCold:async()=>{if(failure==="cold")throw Error("fault");},
   publishResident:async()=>{if(failure==="resident")throw Error("fault");await publish({descriptor,shard:full.shard,createdAt:10});},
  }};
 });
 f.jobs.saveJob=async job=>{if(failure==="committed"&&job.status==="committed")throw Error("fault");await saveJob(job);if(failure==="cancel-during-ready"&&job.status==="ready_to_commit")controller.abort();};
 const registrySpy=jest.spyOn(f.stores.shardRegistry,"updateShards").mockImplementation(async rows=>{if(failure==="registry")throw Error("fault");await registry(rows);});
 f.journal.removeEntries=async ids=>{if(failure==="journal")throw Error("fault");await remove(ids);};
 const task=publishFoldWithDurableIntent({...f.params,compactBuildOptions:{signal:controller.signal,isCurrent:()=>current}});
 if(["none","cancel-during-ready"].includes(failure)) {
  await task;expect(markReady).toHaveBeenCalledTimes(1);expect(load).not.toHaveBeenCalled();expect(mainResident).not.toHaveBeenCalled();expect(f.cold).not.toHaveBeenCalled();
 } else {
  await expect(task).rejects.toThrow();
  const job=(await f.jobs.loadJobs())[0];
  const before=["cancel-before-ready","configuration","generation","prefix","invalidation"].includes(failure);
  expect(job.status).toBe(before?"aborted":"ready_to_commit");
  if(before){expect(await f.temp.loadTempArtifact(job.jobId)).toBeUndefined();expect(markReady).not.toHaveBeenCalled();}
  else {
   expect((await f.temp.loadTempArtifact(job.jobId))?.bodyEvidenceRows?.length).toBeGreaterThan(0);
   f.jobs.saveJob=saveJob;registrySpy.mockRestore();f.journal.removeEntries=remove;mainResident.mockImplementation(publish);
   // Old active shard has the same ID: recovery must still replay cold/resident before registry.
   await runCompactMaintenanceHeal({stores:f.stores,residentShardArtifactStore:f.resident,overlayJournalStore:f.journal,jobStore:f.jobs,tempArtifactStore:f.temp,coldEvidencePublisher:{publishBodyEvidence:f.cold}});
   expect((await f.jobs.loadJobs())[0].status).toBe("committed");
   expect(await f.stores.shardRegistry.loadRegistry()).toEqual([f.output]);
   expect(await f.journal.loadEntries({activeShardId:active.shardId,activeShardGeneration:1})).toEqual([]);
   if(["cold","resident","registry"].includes(failure))expect(f.cold).toHaveBeenCalled();
   // Cleanup must never delete a newer active artifact sharing the input shard ID.
   await runCompactMaintenanceHeal({stores:f.stores,residentShardArtifactStore:f.resident,overlayJournalStore:f.journal,jobStore:f.jobs,tempArtifactStore:f.temp});
   expect(await f.resident.loadResidentShard(f.output)).toBeDefined();expect(await f.stores.shardRegistry.loadRegistry()).toEqual([f.output]);
  }
 }
 expect(dispose).toHaveBeenCalled();
});


test("maintenance stops after a durable Fold when unload cancels during ready",async()=>{
 const f=await fixture(),controller=new AbortController();
 const empty=buildResidentHotBaseArtifacts([]);
 await f.resident.publishResidentShardArtifact({descriptor:active,shard:{shardId:active.shardId,generation:1,base:{...empty.base,fuzzyRescue:empty.fuzzyRescueIndex}},createdAt:1});
 const save=f.jobs.saveJob.bind(f.jobs);
 f.jobs.saveJob=async job=>{await save(job);if(job.status==="ready_to_commit")controller.abort();};
 const {runCoverageLexicalV3Maintenance}=await import("src/services/search/coverage-lexical-v3/maintenance");
 await expect(runCoverageLexicalV3Maintenance({...f.params,indexedSnapshotReader:{readIndexedTextSnapshots:async()=>new Map(),readIndexedMetadata:async()=>new Map()},overlayFoldEntryThreshold:1,compactBuildOptions:{signal:controller.signal}})).resolves.toEqual(expect.objectContaining({stateChanged:true}));
 expect((await f.jobs.loadJobs())[0].status).toBe("committed");
});
