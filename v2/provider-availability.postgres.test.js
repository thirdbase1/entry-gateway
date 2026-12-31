import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

const port=Number(process.env.GATEWAY_V2_FIXTURE_PORT);
test("staged provider availability and reservation reconciliation", {skip:!port,timeout:90000}, async()=>{
  assert.ok(Number.isInteger(port)&&port>1024&&port<65536);
  const postgres=(await import(process.env.GATEWAY_V2_FIXTURE_DRIVER||"postgres")).default;
  const config={host:"127.0.0.1",port,username:"fixture",password:"",ssl:false,connect_timeout:5};
  const admin=postgres({...config,database:"postgres",max:1});
  const database="gw_v2_availability_fixture_"+randomUUID().replaceAll("-","");
  let s, ddl;
  let assertions=0;
  const eq=(a,b)=>{assert.deepEqual(a,b);assertions++};
  try {
    await admin`CREATE DATABASE ${admin(database)}`;
    s=postgres({...config,database,max:32,idle_timeout:1});
    ddl=postgres({...config,database,max:1});
    const d=c=>c.repeat(64);
    for(const file of ["0006-v2-accounting.sql","0007-v2-dispatch-fence.sql","0008-v2-provider-account-cap.sql","0009-v2-provider-request-binding.sql"])
      await ddl.unsafe(await readFile(new URL("../migrations/"+file,import.meta.url),"utf8"));
    const account=d("c"),second=d("d"),scope=d("a"),scope2=d("b");
    await s.unsafe("INSERT INTO gw_v2_provider_accounts(account,provider_cap) VALUES($1,100),($2,100)",[account,second]);
    await s.unsafe("INSERT INTO gw_v2_budgets(scope,provider_cap,charge_cap) VALUES($1,10000,10000),($2,10000,10000)",[scope,scope2]);
    const call=async(sql,args,client=s)=>(await client.unsafe(sql,args))[0].result;
    const op=(pa=account,sc=scope)=>({scope:sc,op:randomUUID().replaceAll("-","").padEnd(64,"0"),attempt:randomUUID(),q:d("1"),pa});
    const identity=o=>[o.scope,o.op,o.attempt,o.q];
    const claim=(o,bound=false,client=s)=>call("SELECT gw_v2_claim"+(bound?"_provider_bound":"")+"($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11::bigint,$12::bigint,$13"+(bound?",$14":"")+") AS result",[...identity(o),bound?"conifer":"synthetic",d("2"),d("3"),d("4"),d("5"),"paid","10","20",o.pa,...(bound?["key_"+"A".repeat(26)]:[])],client);
    const grant=(o,bound=false,client=s)=>call("SELECT gw_v2_grant_"+(bound?"provider_bound":"dispatch")+"($1,$2,$3::uuid,$4) AS result",identity(o),client);
    const settle=(o,receipt,p,c,state)=>call("SELECT gw_v2_settle($1,$2,$3::uuid,$4,$5,$6::bigint,$7::bigint,$8) AS result",[...identity(o),receipt,String(p),String(c),state]);
    const available=(pa,revision,state="available",until=new Date(Date.now()+600000).toISOString(),client=s)=>call("SELECT gw_v2_set_provider_availability($1,$2::bigint,$3,$4::timestamptz) AS result",[pa,revision,state,until],client);
    const amount=async pa=>(await s.unsafe("SELECT provider_held_spent::int AS n FROM gw_v2_provider_accounts WHERE account=$1",[pa]))[0].n;
    const held=async(pa,limit=200)=>(await s.unsafe("SELECT operation_hash,dispatch_granted FROM gw_v2_provider_held_operations($1,clock_timestamp(),$2)",[pa,limit]));
    const old=op();eq(await claim(old),old.attempt);
    await ddl.unsafe(await readFile(new URL("../migrations/0010-v2-provider-availability.sql",import.meta.url),"utf8"));
    eq(await amount(account),10);
    eq(await grant(old),"not_reserved");eq(await claim(op()),"provider_availability");
    eq(await claim(op(),true),"provider_availability");eq((await held(account)).length,1);
    eq(await available(account,0,"available",null),"invalid");
    eq(await available(account,0,"available",new Date(Date.now()-1000).toISOString()),"invalid");
    eq(await available(account,0,"available",new Date(Date.now()+7200000).toISOString()),"invalid");
    eq(await available(account,0),"updated");
    eq(await grant(old),old.attempt);eq(await grant(old),"not_reserved");
    eq(await available(account,1,"paused",null),"updated");
    eq(await available(account,0),"conflict");
    eq(await claim(op()),"provider_availability");
    // An already dispatched hold remains charged and is still reconcilable.
    eq(await amount(account),10);
    eq(await settle(old,d("6"),3,5,"succeeded"),"settled");
    eq(await settle(old,d("6"),3,5,"succeeded"),"settled");
    eq(await settle(old,d("6"),4,5,"succeeded"),"conflict");
    eq(await amount(account),3);
    eq(await available(account,2),"updated");eq(await available(second,0),"updated");
    const ops=Array.from({length:40},(_,i)=>op(i%2?account:second,i%3?scope:scope2));
    const results=await Promise.all(ops.map(o=>claim(o)));
    const accepted=ops.filter((o,i)=>results[i]===o.attempt);
    eq(accepted.filter(o=>o.pa===account).length,9);
    eq(accepted.filter(o=>o.pa===second).length,10);
    eq(results.filter(r=>r==="provider_budget").length,21);
    eq(await amount(account),93);eq(await amount(second),100);
    eq((await held(account)).length,9);eq((await held(second)).length,10);
    eq((await held(account,1)).length,1);eq((await held(account,201)).length,0);
    const pending=accepted.find(o=>o.pa===account);
    eq(await available(account,3,"unknown",null),"updated");
    eq(await grant(pending),"not_reserved");
    eq(await settle(pending,d("7"),0,0,"refused_before_dispatch"),"settled");
    eq(await amount(account),83);
    const bound=op();
    eq(await available(account,4),"updated");eq(await claim(bound,true),bound.attempt);
    eq(await grant(bound),"not_reserved");eq(await grant(bound,true),bound.attempt);
    eq(await settle(bound,d("8"),0,0,"failed_known"),"unresolved");
    eq(await settle(bound,d("8"),0,0,"refused_before_dispatch"),"unresolved");
    eq(await amount(account),93);
    // Time expiry does not release money or implicitly reopen an account.
    eq(await available(account,5,"available",new Date(Date.now()+1000).toISOString()),"updated");
    await new Promise(r=>setTimeout(r,1200));
    eq(await claim(op()),"provider_availability");
    eq(await grant(accepted.find(o=>o.pa===account&&o!==pending)),"not_reserved");
    eq(await amount(account),93);
    eq((await held(account)).filter(o=>o.dispatch_granted).length,1);
    // CAS is atomic under concurrency; one writer can advance each revision.
    const edits=await Promise.all(Array.from({length:16},()=>available(account,6,"paused",null)));
    eq(edits.filter(x=>x==="updated").length,1);
    eq(edits.filter(x=>x==="conflict").length,15);
    eq(await available(account,6),"conflict");
    // Expiry while waiting for a scope lock cannot grant stale eligibility.
    const waiting=accepted.find(o=>o.pa===account&&o!==pending);
    eq(await available(account,7,"available",new Date(Date.now()+2500).toISOString()),"updated");
    const blocker=await s.reserve(), waiter=await s.reserve();
    let blockedGrant;
    try {
      const pid=(await waiter.unsafe("SELECT pg_backend_pid() AS pid"))[0].pid;
      await blocker.unsafe("BEGIN");
      await blocker.unsafe("SELECT scope FROM gw_v2_budgets WHERE scope=$1 FOR UPDATE",[waiting.scope]);
      blockedGrant=grant(waiting,false,waiter);
      void blockedGrant.catch(()=>{});
      let locked=false;
      for(let i=0;i<80;i++){
        const r=(await s.unsafe("SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1",[pid]))[0];
        if(r?.wait_event_type==="Lock"){locked=true;break;}
        await new Promise(r=>setTimeout(r,20));
      }
      eq(locked,true);
      await new Promise(r=>setTimeout(r,2600));
      await blocker.unsafe("COMMIT");
      eq(await blockedGrant,"not_reserved");
    } finally {
      await blocker.unsafe("ROLLBACK").catch(()=>{});
      if(blockedGrant)await blockedGrant.catch(()=>{});
      blocker.release();waiter.release();
    }
    eq(await amount(account),93);
    // No PUBLIC grants on control-plane or reconciliation functions.
    eq((await s.unsafe("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x WHERE n.nspname='public' AND p.proname IN ('gw_v2_set_provider_availability','gw_v2_provider_held_operations','gw_v2_claim','gw_v2_grant_dispatch','gw_v2_grant_provider_bound') AND x.grantee=0 AND x.privilege_type='EXECUTE'"))[0].n,0);
    console.log("availability integration assertions:",assertions);
  } finally {
    if(ddl)await ddl.end();
    if(s)await s.end();
    await admin`DROP DATABASE IF EXISTS ${admin(database)}`;
    await admin.end();
  }
});
