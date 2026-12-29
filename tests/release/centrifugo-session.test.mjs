import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createCentrifugoSessions,pilotEnabled} from '../../apps/tracking-fanout/centrifugo-session.mjs';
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
