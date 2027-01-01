import test from "node:test";
import assert from "node:assert/strict";
import {createWorkerV2AuthoritySource} from "./worker-authority-source.js";
import {createDurableRoutePublicationAuthority,matchesVerifiedRestoredPublication} from "./durable-route-publication.js";
import {V2_SQL} from "./database-statements.js";
import {authority,keyId,keyHex,operatorConfig,configBindings} from "./operator-authority-fixture-data.js";
const opts={authorityId:authority,commitmentKeyId:keyId};
const cfg={authority,commitmentKeyId:keyId,privateCommitmentKey:Buffer.from(keyHex,"hex")};
const expected=r=>({authority,publicationRevision:r.publicationRevision,bindingRevision:r.bindingRevision,snapshotId:r.snapshotId});
async function makeFixture(){
 const input=await (await createWorkerV2AuthoritySource(configBindings(operatorConfig(),{chunked:true}))(opts)).loadPublishedInput();
 let head,readCount=0;
 const writer=createDurableRoutePublicationAuthority({...cfg,query:async(s,p)=>{
  if(s===V2_SQL.publish){
   head={commitmentKeyId:p[1],commitmentKeyCheck:p[2],publicationRevision:p[5],bindingRevision:p[6],snapshotId:p[7],routeWitnesses:p[8]};
   return [{result:"published"}];
  }
  assert.equal(s,V2_SQL.restore);assert.deepEqual(p,[authority]);readCount++;return [structuredClone(head)];
 }});
 const published=await writer.publish({expectedPublicationRevision:0,expectedBindingRevision:0,input});assert.equal(published.ok,true);
 return {input,published,writer,get head(){return structuredClone(head);},get readCount(){return readCount;}};
}
test("verified restore association is exact and never marks prior publish or copied/foreign results",async()=>{
 const {input,published,writer}=await makeFixture();
 assert.equal(matchesVerifiedRestoredPublication(published,writer,expected(published)),false);
 const restored=await writer.restore(input);assert.equal(restored.ok,true);
 assert.deepEqual(restored,published);assert.notEqual(restored,published);
 assert.equal(restored.publicationWitness,published.publicationWitness);
 assert.equal(Object.isFrozen(restored),true);
 assert.equal(matchesVerifiedRestoredPublication(restored,writer,expected(restored)),true);
 assert.equal(matchesVerifiedRestoredPublication(published,writer,expected(restored)),false);
 assert.equal(matchesVerifiedRestoredPublication({...restored},writer,expected(restored)),false);
 assert.equal(matchesVerifiedRestoredPublication(restored.publicationWitness,writer,expected(restored)),false);
 assert.equal(matchesVerifiedRestoredPublication(restored,createDurableRoutePublicationAuthority({...cfg,query:async()=>[]}),expected(restored)),false);
 for(const delta of [{authority:"f".repeat(64)},{publicationRevision:2},{bindingRevision:2},{snapshotId:"f".repeat(64)},{scope:"f".repeat(64)}])
  assert.equal(matchesVerifiedRestoredPublication(restored,writer,{...expected(restored),...delta}),false);
 assert.equal(matchesVerifiedRestoredPublication(restored,writer,{...expected(restored),get snapshotId(){throw Error("must not invoke accessor");}}),false);
 const again=await writer.restore(input);assert.equal(again.ok,true);assert.notEqual(again,restored);
 assert.equal(matchesVerifiedRestoredPublication(again,writer,expected(again)),true);
});
test("missing, stale, mismatched, malformed or failed synthetic restore cannot mint",async()=>{
 const {input,head,published}=await makeFixture();
 const badRows=[
  [],[head,head],
  [{...head,publicationRevision:"2"}],
  [{...head,bindingRevision:"2"}],
  [{...head,snapshotId:"f".repeat(64)}],
  [{...head,commitmentKeyId:"f".repeat(64)}],
  [{...head,commitmentKeyCheck:"f".repeat(64)}],
  [{...head,routeWitnesses:head.routeWitnesses.map(w=>({...w,credentialGeneration:"f".repeat(64)}))}],
 ];
 for(const rows of badRows){
  const reader=createDurableRoutePublicationAuthority({...cfg,query:async(s)=>{assert.equal(s,V2_SQL.restore);return rows;}});
  const failed=await reader.restore(input);assert.equal(failed.ok,false);
  assert.equal(matchesVerifiedRestoredPublication(failed,reader,expected(published)),false);
 }
 const failedReader=createDurableRoutePublicationAuthority({...cfg,query:async()=>{throw Error("synthetic read failure");}});
 assert.equal(matchesVerifiedRestoredPublication(await failedReader.restore(input),failedReader,expected(published)),false);
});
