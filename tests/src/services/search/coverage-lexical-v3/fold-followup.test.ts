import { buildOverlayResidentArtifacts, buildOverlayResidentArtifactsCooperatively } from "src/services/search/coverage-lexical-v3/active-overlay-journal";
import { buildActiveOverlayJournalEntryId, type ActiveOverlayJournalEntry } from "src/services/search/coverage-lexical-v3/active-overlay-journal";
import { createV3BodyBlockChunkRanges } from "src/services/search/coverage-lexical-v3/query/text";
import { createHash } from "node:crypto";
test("bounded prefix scratch preserves checkpoint, Unicode and whitespace range semantics", () => {
 const surfaces = ["中文。 mixed_case/123 😀 é\r\n", "a".repeat(1024)+" ".repeat(1500)+"汉字。", "\u0000\t \u00a0𠀀éＡ"];
 const golden = [
  ["cb15554bedbcbd75e394485bd7ef08f8c284fba79a43a81d3ab8e486b0b411e7","dd51a1242dccee31027d3b257d4fe7a993aad88c5f34b8a56b96ea9329f120a6","bc2357332905923c4190094eb70eca3ddc7a029217e3261ca64fe03f62cf27cb","eb899e99b33a442b680c3a85cf6e98378fd57108ddc027ded8aa9f318de066aa","99a697abd556109564a0b14e8c7ccd67817c2c18e68c843ada9fba441adde40d","8b65caca9a2d8721540f2f25a66ad5f8775e9e63524db5b5f661e3dde5b8c56c","10ab37b02c4ff7720047b88474862e2612a77f5218344c4909b16aed23c79c59"],
  ["cb15554bedbcbd75e394485bd7ef08f8c284fba79a43a81d3ab8e486b0b411e7","dd51a1242dccee31027d3b257d4fe7a993aad88c5f34b8a56b96ea9329f120a6","bc2357332905923c4190094eb70eca3ddc7a029217e3261ca64fe03f62cf27cb","bc2357332905923c4190094eb70eca3ddc7a029217e3261ca64fe03f62cf27cb","d682f0019c25fcab57a8dd9785d8784d2a77178787f03d32adaac6bbe37b5182","8948a954ac685aca82976ebcfd3b68444d507a7fffd08522a6430978f8bd4c53","8948a954ac685aca82976ebcfd3b68444d507a7fffd08522a6430978f8bd4c53"],
  ["cb15554bedbcbd75e394485bd7ef08f8c284fba79a43a81d3ab8e486b0b411e7","dd51a1242dccee31027d3b257d4fe7a993aad88c5f34b8a56b96ea9329f120a6","bc2357332905923c4190094eb70eca3ddc7a029217e3261ca64fe03f62cf27cb","eb899e99b33a442b680c3a85cf6e98378fd57108ddc027ded8aa9f318de066aa","ee770c2fdf5a43a1c65917c63a9ae6acf4b192e3d0a7aa09b1db4b5cb7487a96","822320551436cf241b4ff20a4b596bbc79fd3e136ceae267c8caf33c4a97442c","f5e0d2e7f04ad47dc869709858c3be6b4bca10be8459316a3e6f3f42d52591da"],
 ];
 for (const [surfaceIndex, base] of surfaces.entries()) for (const [caseIndex, length] of [63,1023,1024,1025,5000,65536,65537].entries()) {
  const text = base.repeat(Math.ceil(length / base.length)).slice(0,length);
  const result = createV3BodyBlockChunkRanges(text,300,345);
  expect(createHash("sha256").update(JSON.stringify(result)).digest("hex")).toBe(golden[surfaceIndex][caseIndex]);
 }
});
test("cooperative overlay preserves latest versions, deletes, rename and evidence locators", async () => {
 const entries: ActiveOverlayJournalEntry[] = [];
 function entry(sequence:number,docRef:number,path:string,generation:number,deleted=false){entries.push({id:buildActiveOverlayJournalEntryId({activeShardId:"a",activeShardGeneration:4,sequence}),sequence,activeShardId:"a",activeShardGeneration:4,operation:deleted?"delete":"append",document:deleted?undefined:{path,basename:path,folder:"f",content:"中文😀 alpha 项目 "+generation,docRef,generation},previousVersion:{shardId:"a:overlay",shardGeneration:4,docRef,docGeneration:generation-1},sourceBytes:100,createdAt:1});}
 entry(1,1,"old.md",1);entry(2,2,"delete.md",1);entry(3,1,"renamed.md",2);entry(4,2,"delete.md",2,true);entry(5,3,"keep.md",1);
 const params={activeShardId:"a",activeShardGeneration:4,entries};
 expect(await buildOverlayResidentArtifactsCooperatively(params)).toEqual(buildOverlayResidentArtifacts(params));
 expect((await buildOverlayResidentArtifactsCooperatively(params)).shard?.base.docTable.docCount).toBe(2);
 await expect(buildOverlayResidentArtifactsCooperatively(params,()=>true)).rejects.toThrow("cancelled");
 expect(await buildOverlayResidentArtifactsCooperatively({...params,entries:[]})).toEqual(buildOverlayResidentArtifacts({...params,entries:[]}));
});
