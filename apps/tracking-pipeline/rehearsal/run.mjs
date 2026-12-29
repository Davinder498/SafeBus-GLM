// Synthetic integration only. Never read any application environment or database.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPrivateGpsWriter } from '../../tracking-receiver/private-writer.mjs';
import { createCentrifugoSessions } from '../../tracking-fanout/centrifugo-session.mjs';
import { createCentrifugoPublisher } from '../../tracking-fanout/centrifugo-publisher.mjs';
import { serveGateway, connectGateway } from '../../tracking-fanout/private-link.mjs';
import { createTrackingGateway } from '../../tracking-fanout/gateway.mjs';
import { createFanoutServer } from '../../tracking-fanout/server.mjs';
import { runCentrifugoTracking } from '../../web/src/lib/trackingFanout.ts';

const mode = process.env.SAFEBUS_REHEARSAL_MODE;
if (!['docker','loopback'].includes(mode)) throw Error('Synthetic rehearsal mode required');
const docker = mode === 'docker';
const loopback = value => {
  if (!/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(value ?? ''))
    throw Error('Disposable loopback endpoint required');
  return value;
};
const cent = docker ? 'http://centrifugo:8000' : loopback(process.env.SAFEBUS_REHEARSAL_CENTRIFUGO_URL);
const broker = docker ? null : loopback(process.env.SAFEBUS_REHEARSAL_BROKER_URL);
const signingKey = docker ? (await readFile('/rehearsal/signing-key','utf8')).trim() :
  process.env.SAFEBUS_REHEARSAL_SIGNING_KEY;
assert.ok(signingKey?.length >= 32);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate, label, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (!await predicate()) {
    if (Date.now() >= deadline) throw Error('Timed out: ' + label);
    await delay(40);
  }
}
const hash = value => createHash('sha256').update(value).digest('hex');
const topic = 'safebus:bus:' + hash(randomUUID());
const project = 'synthetic-rehearsal';
const now = () => new Date().toISOString();
const ids = Array.from({length:50}, () => randomUUID());
const denied = new Set();
const auth = new Map(ids.map(id => ['guardian-'+id, {
  sub:id,session_id:randomUUID(),exp:Math.floor(Date.now()/1000)+600,
}]));
const driverId = randomUUID();
auth.set('driver-synthetic', {sub:driverId,session_id:randomUUID(),exp:Math.floor(Date.now()/1000)+600});
const verify = async token => auth.get(token) ?? null;
let version = 1, publishCount = 0, audienceReads = 0, commits = 0;
let available = true;
let state = {
  topic, version, busNumber:'SYNTHETIC-42', recordedAt:now(), tripStatus:'active',
  locationState:'fresh', latitude:52,longitude:-113,accuracyM:5,
  progress:{revision:'a'.repeat(64),position:0,source:'stop_sequence',
    stops:[{order:0,serviceState:'next',etaStatus:'available',etaMinMinutes:2},
      {order:1,serviceState:'upcoming',etaStatus:'available',etaMinMinutes:4}]},
};
const isAllowed = (t, c) => t === topic && ids.includes(c.sub) && !denied.has(c.sub);
const db = {
  health: () => ({listening:available}),
  authorize: async (t,c) => isAllowed(t,c) ? {scope:'synthetic-district'} : null,
  readAudience: async (t,claims,rep) => {
    if (claims.length > 1) audienceReads++;
    return {snapshot:isAllowed(t,rep)?structuredClone(state):null,allowed:claims.map(c=>isAllowed(t,c))};
  },
};
// Only the loopback test's Go httptest server replaces the Unix socket.
const publisher = createCentrifugoPublisher(broker ? {
  send: (options, cb) => request(broker + options.path, {
    method: options.method, headers: options.headers, agent:false,
  }, cb),
} : {});
const sessions = createCentrifugoSessions({db, verify, signingKey,
  publish:async (...args) => { await publisher.publish(...args); publishCount++; },
  disconnect: publisher.disconnect,
});
const dir = await mkdtemp(join(tmpdir(),'safebus-synthetic-'));
const gatewayPath = join(dir,'gateway.sock');
const gateway = docker
  ? serveGateway({db,verify,project,maxConnections:100,
      issueCentrifugoSession:sessions.issue,onPeerDisconnect:sessions.disconnected})
  : createTrackingGateway({db,verify,maxConnections:100,issueCentrifugoSession:sessions.issue});
const link = docker ? connectGateway({path:gatewayPath,project,
  onTopic:()=>{},onAdmin:()=>{},onAccessChanged:()=>{},onDisconnect:()=>{}}) : {
    health:db.health, verify, authorize:db.authorize,
    issueCentrifugoSession:(bearer,topics)=>gateway.request(['centrifugo-session',bearer,topics]),
    close:()=>{},
  };
const relay = createFanoutServer({core:{stats:()=>({})},authorize:link.authorize,
  verify:link.verify,health:link.health,maxConnections:100,
  issueCentrifugoSession:link.issueCentrifugoSession});
const writer = createPrivateGpsWriter({verify,write:async items => {
  const outcomes = new Map();
  for (const item of items) {
    if (item.claims.sub !== driverId) {
      outcomes.set(item.id,{status:403,body:{error:'forbidden'}});continue;
    }
    // Fake commit: the actual fixed writer, batching, socket, broker and
    // stream are exercised; there is no external database transaction.
    version++;
    state={...state,version,recordedAt:item.fix.p_recorded_at,
      latitude:item.fix.p_latitude,longitude:item.fix.p_longitude};
    commits++;
    sessions.markDirty(topic);
    outcomes.set(item.id,{status:200,body:{accepted:true,stopTracking:false}});
  }
  return outcomes;
}});
let relayOrigin;
const clients=[];
let firstToken;
let generation;
const fetchImpl = async (path,init) => {
  if (path === '/tracking/centrifugo/session') {
    const response=await fetch(relayOrigin+path,init);
    if (response.ok && !firstToken) {
      const grant=await response.clone().json();
      firstToken=grant.token;generation=grant.channels[topic];
    }
    return response;
  }
  if (path !== '/tracking/centrifugo/stream') throw Error('Unexpected client endpoint');
  assert.equal(init.headers?.Authorization,undefined);
  return fetch(cent+'/connection/uni_http_stream',init);
};
function start(id, token='guardian-'+id) {
  const controller=new AbortController();
  const client={id,controller,snapshots:[],states:[],fallbacks:[]};
  clients.push(client);
  client.done=runCentrifugoTracking({topics:[topic],signal:controller.signal,
    fetchImpl,getAccessToken:async()=>token,retryBaseMs:500,retryMaxMs:1000,
    handlers:{
      onState:s=>client.states.push(s),onSnapshot:s=>client.snapshots.push(s),
      onFallback:r=>client.fallbacks.push(r),
    }});
  return client;
}
const fix = sequence => ({
  p_tracking_token:'sbus_track_v1_'+'a'.repeat(48),p_device_credential:'sbus_device_v1_'+'b'.repeat(48),
  p_event_id:randomUUID(),p_sequence:sequence,p_recorded_at:now(),
  p_latitude:52+sequence/10000,p_longitude:-113,p_accuracy_m:5,
  p_heading_deg:null,p_speed_mps:null,p_battery_percent:null,p_connectivity:'wifi',
});
async function sendFix(sequence) {
  const payload=fix(sequence);
  if (!docker) {
    const [result]=await writer.submit([{bearer:'Bearer driver-synthetic',fix:payload}]);
    assert.equal(result.status,200);assert.equal(result.body.accepted,true);
    return;
  }
  const response=await fetch('http://gps-ingress-pilot:8088/tracking/v2/location',{
    method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer driver-synthetic'},
    body:JSON.stringify(payload),signal:AbortSignal.timeout(7000),
  });
  assert.equal(response.status,200);assert.equal((await response.json()).accepted,true);
}
try {
  await waitFor(async()=>{try{return (await fetch(cent+'/health',{signal:AbortSignal.timeout(1000)})).ok}catch{return false}},'Centrifugo health');
  if (docker) { await gateway.listen(gatewayPath);link.start(); }
  relayOrigin='http://127.0.0.1:'+(await relay.listen(0)).port;
  await waitFor(()=>link.health().listening,'private gateway');
  if (docker) {
    const socket='/run/safebus-ingress/writer.sock';
    writer.server.listen(socket);await once(writer.server,'listening');await chmod(socket,0o660);
    await waitFor(async()=>{try{
      const res=await fetch('http://gps-ingress-pilot:8088/',{signal:AbortSignal.timeout(1000)});
      return res.status===404;
    }catch{return false}},'Go ingress');
  }
  // Stagger setup so the real gateway's 32-request admission bound is respected.
  for (let i=0;i<50;i+=10) {
    const group=ids.slice(i,i+10).map(id=>start(id));
    await waitFor(()=>group.every(c=>c.states.at(-1)==='connected'&&c.snapshots.length),'guardian admission');
  }
  // A valid token grants precisely its server-chosen generation; requesting
  // another channel in the transport handshake must not grant access.
  const forgedChannel='safebus-guardian-'+'f'.repeat(64)+'-'+'a'.repeat(32);
  const attack=await fetch(cent+'/connection/uni_http_stream',{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({token:firstToken,subs:{[forgedChannel]:{}}}),
    signal:AbortSignal.timeout(3000),
  });
  if (attack.body) {
    const ar=attack.body.getReader();
    const decoder=new TextDecoder();
    let raw='';
    while(!raw.includes('\n')) {
      const chunk=await ar.read();if(chunk.done)break;raw+=decoder.decode(chunk.value,{stream:true});
      assert.ok(raw.length<128000);
    }
    if(raw.includes('\n')){
      const frame=JSON.parse(raw.slice(0,raw.indexOf('\n')));
      assert.ok(!Object.hasOwn(frame.connect?.subs??{},forgedChannel));
    }
    void ar.cancel().catch(()=>{});
  }
  const unauthorizedApi=await fetch(cent+'/api/publish',{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({channel:generation,data:{synthetic:true}}),
    signal:AbortSignal.timeout(3000),
  });
  assert.notEqual(unauthorizedApi.status,200,'unauthenticated server API accepted');
  const unrelated=start('unrelated','unrelated-synthetic');
  await waitFor(()=>unrelated.fallbacks.includes('unauthorized'),'unrelated viewer denial');
  assert.equal(unrelated.snapshots.length,0);
  const startCount=publishCount, readCount=audienceReads;
  for(let sequence=1;sequence<=3;sequence++){
    if(sequence>1)await delay(3000);
    await sendFix(sequence);
    const expected=version;
    await waitFor(()=>clients.slice(0,50).every(c=>c.snapshots.at(-1)?.version===expected),'shared position '+sequence);
    assert.ok(clients.slice(0,50).every(c=>c.snapshots.at(-1).latitude===state.latitude));
    assert.ok(clients.slice(0,50).every(c=>c.snapshots.at(-1).progress?.stops[0].etaMinMinutes===2));
  }
  assert.equal(publishCount-startCount,3);
  assert.equal(audienceReads-readCount,3);
  const revoked=clients[0];denied.add(revoked.id);
  sessions.invalidate(hash('profile:'+revoked.id));
  const revokedVersion=revoked.snapshots.at(-1).version;
  await waitFor(()=>revoked.fallbacks.includes('unauthorized'),'revocation and denied reconnect',18000);
  await waitFor(()=>clients.slice(1,50).every(c=>c.states.at(-1)==='connected'),'authorized reconnect',18000);
  // Replay the old legitimate token. The retired generation must never receive
  // a future coordinate, even if Centrifugo still accepts its JWT before expiry.
  const oldStream=await fetch(cent+'/connection/uni_http_stream',{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({token:firstToken}),signal:AbortSignal.timeout(6000),
  });
  const oldReader=oldStream.body?.getReader();
  const oldFirst=oldReader ? await oldReader.read() : {done:true};
  await sendFix(4);
  await waitFor(()=>clients.slice(1,50).every(c=>c.snapshots.at(-1)?.version===version),'new generation final position');
  assert.equal(revoked.snapshots.at(-1).version,revokedVersion);
  if (!oldFirst.done) {
    const initial=new TextDecoder().decode(oldFirst.value);
    assert.ok(!initial.includes('"pub"'),'retired channel replayed coordinates');
    const oldNext=await Promise.race([oldReader.read(),delay(1000).then(()=>null)]);
    if (oldNext && !oldNext.done)
      assert.ok(!new TextDecoder().decode(oldNext.value).includes('"pub"'),'retired channel received coordinates');
  }
  void oldReader?.cancel().catch(()=>{});
  const versionBeforeLoss=version;
  available=false;sessions.disconnected();if (docker) gateway.disconnect();
  await waitFor(()=>clients.slice(1,50).every(c=>c.states.at(-1)!=='connected'),'gateway loss');
  assert.equal(version,versionBeforeLoss);
  console.log(JSON.stringify({result:'PASS',mode,guardians:50,fixes:commits,
    sharedReads:3,sharedPublications:3,revokedDenied:true,unrelatedDenied:true,
    oldTokenNoNewPositions:true,unauthorizedSubscriptionDenied:true,unauthenticatedApiDenied:true,finalPositionMatched:true,etaMatched:true,gatewayLossObserved:true,
    originalChannel:generation}));
} finally {
  for(const c of clients)c.controller.abort();
  sessions.close();link.close();
  await Promise.allSettled(clients.map(c=>c.done));
  relay.server.closeAllConnections();
  await relay.close();
  await gateway.close();await writer.close();
  await rm(dir,{recursive:true,force:true});
}
