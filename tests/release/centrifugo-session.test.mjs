import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createCentrifugoSessions,pilotEnabled,centrifugoEnabled,productionDeliveryEnabled} from '../../apps/tracking-fanout/centrifugo-session.mjs';
const topic='safebus:bus:'+'a'.repeat(64), other='safebus:bus:'+'b'.repeat(64);
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const key=value=>createHash('sha256').update(value).digest('hex');
function fixture(){
 let listening=true,denied=new Set(),reads=0,version=1;
 const publications=[],disconnections=[];
 const db={health:()=>({listening}),authorize:async(t,c)=>t===topic&&!denied.has(c.sub)?{scope:'district-a'}:null,
 readAudience:async(t,claims)=>{reads++;return {snapshot:{topic:t,version:version++},allowed:claims.map(c=>!denied.has(c.sub))}}};
 const sessions=createCentrifugoSessions({db,verify:async token=>token==='fake'?null:{sub:token,session_id:token,exp:Math.floor(Date.now()/1000)+600},signingKey:'x'.repeat(64),publish:async(...args)=>publications.push(args),disconnect:async id=>disconnections.push(id)});
 return {sessions,publications,disconnections,denied,reads:()=>reads,lose:()=>{listening=false;sessions.disconnected()}};
}
test('50 guardian sessions share one authorized read and one publication',async()=>{
 const f=fixture();try{
 const grants=[];for(let i=0;i<50;i++)grants.push(await f.sessions.issue('viewer-'+i,[topic]));
 const channels=new Set(grants.map(g=>g.channels[topic]));assert.equal(channels.size,1);
 const claims=JSON.parse(Buffer.from(grants[0].token.split('.')[1],'base64url'));assert.deepEqual(claims.channels,[...channels]);
 const count=f.reads();f.sessions.markDirty(topic);await tick();
 assert.equal(f.reads(),count+1);assert.equal(f.publications.length,1);assert.equal(f.publications[0][0],[...channels][0]);
 }finally{f.sessions.close()}
});
test('reject invalid and unrelated viewers; retire old channel at revocation',async()=>{
 const f=fixture();try{
 assert.equal(await f.sessions.issue('fake',[topic]),null);
 assert.equal(await f.sessions.issue('guardian',[other]),null);
 const a=await f.sessions.issue('a',[topic]);const b=await f.sessions.issue('b',[topic]);
 f.denied.add('a');f.sessions.invalidate(key('profile:a'));f.sessions.markDirty(topic);await tick();
 assert.equal(f.publications.length,0);assert.equal(f.disconnections.length,2);
 assert.equal(await f.sessions.issue('a',[topic]),null);
 const renewed=await f.sessions.issue('b',[topic]);assert.notEqual(renewed.channels[topic],b.channels[topic]);
 f.sessions.markDirty(topic);await tick();assert.equal(f.publications.length,1);
 assert.notEqual(f.publications[0][0],a.channels[topic]);
 }finally{f.sessions.close()}
});
test('denial on read retires channel without publishing; gateway loss fails closed',async()=>{
 const f=fixture();try{
 await f.sessions.issue('a',[topic]);await f.sessions.issue('b',[topic]);f.denied.add('b');f.sessions.markDirty(topic);await tick();
 assert.equal(f.publications.length,0);assert.equal(f.sessions.stats().sessions,0);
 assert.equal(f.disconnections.length,2);await f.sessions.issue('a',[topic]);f.lose();
 assert.equal(f.sessions.stats().sessions,0);await assert.rejects(f.sessions.issue('a',[topic]));
 }finally{f.sessions.close()}
});
test('production cannot enable pilot',()=>{
 assert.equal(pilotEnabled({}),false);assert.throws(()=>pilotEnabled({SAFEBUS_FANOUT_TARGET:'production',SAFEBUS_FANOUT_CENTRIFUGO_PILOT:'1'}));
 assert.equal(pilotEnabled({SAFEBUS_FANOUT_TARGET:'hosted-capacity',SAFEBUS_FANOUT_CENTRIFUGO_PILOT:'1'}),true);
});

import {createTrackingGateway} from '../../apps/tracking-fanout/gateway.mjs';
test('explicit production integration permits only the scoped tenant, bus and guardians until expiry',async()=>{
 const id=n=>'ab000000-0000-0000-0000-'+String(n).padStart(12,'0');
 let clock=Date.now(),reads=0,authorizations=0,wrongScope=false;
 const scope={runId:id(1),tenantId:id(2),driverId:id(3),guardianIds:[id(4)],topic,
   trackingTokenSha256:'f'.repeat(64),deviceCredentialSha256:'e'.repeat(64),expiresAt:Math.floor(clock/1000)+60};
 const db={health:()=>({listening:true}),authorize:async()=>{authorizations++;return {scope:wrongScope?id(9):scope.tenantId}},
  readAudience:async()=>{reads++;return {snapshot:{topic,version:1},allowed:[true]}}};
 const sessions=createCentrifugoSessions({db,verify:async sub=>({sub,session_id:sub,exp:scope.expiresAt+600}),signingKey:'x'.repeat(64),
   publish:async()=>{},disconnect:async()=>{},now:()=>clock,integrationScope:scope});
 try {
  assert.equal(pilotEnabled({SAFEBUS_FANOUT_TARGET:'production',SAFEBUS_FANOUT_CENTRIFUGO_PILOT:'production-integration'}),true);
  assert.throws(()=>pilotEnabled({SAFEBUS_FANOUT_TARGET:'recovery',SAFEBUS_FANOUT_CENTRIFUGO_PILOT:'production-integration'}));
  assert.equal(await sessions.issue(id(9),[topic]),null);
  assert.equal(await sessions.issue(id(4),[other]),null);
  assert.equal(authorizations,0);assert.equal(reads,0);
  wrongScope=true;assert.equal(await sessions.issue(id(4),[topic]),null);assert.equal(reads,0);
  wrongScope=false;assert.equal((await sessions.issue(id(4),[topic])).expiresAt,scope.expiresAt);
  const gateway=createTrackingGateway({db,verify:async()=>{throw Error('must not verify')},maxConnections:1,
    issueCentrifugoSession:sessions.issue,sessionOnly:true});
  await assert.rejects(gateway.request(['verify','actor']));
  await assert.rejects(gateway.request(['snapshot',topic,'ticket']));
  assert.ok(await gateway.request(['centrifugo-session',id(4),[topic]]));
  clock=scope.expiresAt*1000;sessions.sweep();
  assert.equal(sessions.stats().sessions,0);assert.equal(await sessions.issue(id(4),[topic]),null);
  gateway.close();
 }finally{sessions.close()}
});

test('reviewed Dell production delivery is distinct from all temporary pilots',()=>{
 const env={SAFEBUS_FANOUT_TARGET:'production',SAFEBUS_FANOUT_CENTRIFUGO_DELIVERY:'reviewed-dell'};
 assert.equal(productionDeliveryEnabled(env),true);
 assert.equal(centrifugoEnabled(env),true);
 assert.equal(centrifugoEnabled({SAFEBUS_FANOUT_TARGET:'production'}),false);
 assert.throws(()=>centrifugoEnabled({...env,SAFEBUS_FANOUT_TARGET:'recovery'}));
 assert.throws(()=>centrifugoEnabled({...env,SAFEBUS_FANOUT_CENTRIFUGO_PILOT:'production-integration'}));
 assert.throws(()=>centrifugoEnabled({...env,SAFEBUS_FANOUT_CENTRIFUGO_DELIVERY:'1'}));
});
