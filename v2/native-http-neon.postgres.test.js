import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
const port=Number(process.env.GATEWAY_V2_FIXTURE_PORT);
// Same deterministic installed-runtime HTTP fixture in a fresh process;
// switch only the dedicated SQL transport to the real Neon driver with a
// test-only loopback HTTP bridge. No external provider or Neon host allowed.
test("installed native HTTP + bounded Neon executor + local PostgreSQL",{skip:!port,timeout:100000},()=>{
 assert.ok(Number.isInteger(port)&&port>1024&&port<65536);
 const env={PATH:process.env.PATH??"/usr/bin:/bin",HOME:process.env.HOME??"/tmp",TMPDIR:process.env.TMPDIR??"/tmp",GATEWAY_V2_FIXTURE_PORT:String(port),GATEWAY_V2_FIXTURE_DRIVER:process.env.GATEWAY_V2_FIXTURE_DRIVER??"postgres",GATEWAY_V2_FIXTURE_NATIVE_HTTP_NEON:"1",...(process.env.GATEWAY_V2_FIXTURE_AI_SDK_DIR?{GATEWAY_V2_FIXTURE_AI_SDK_DIR:process.env.GATEWAY_V2_FIXTURE_AI_SDK_DIR}:{})};
 const result=spawnSync(process.execPath,["--test","v2/native-http.postgres.test.js"],{env,encoding:"utf8",timeout:90000});
 assert.equal(result.error,undefined);
 assert.equal(result.status,0,result.stdout+result.stderr);
 assert.match(result.stdout,/Neon HTTP wire/);assert.match(result.stdout,/ℹ pass 1/);assert.match(result.stdout,/ℹ skipped 0/);
});
