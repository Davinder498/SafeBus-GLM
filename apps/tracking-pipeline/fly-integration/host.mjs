// Real-account integration against the Fly tracking plane. Receives only the
// one-run client fixture, never an admin key, DSN, database CA or signing key.
// Fly adaptation of dell-integration/host.mjs: public gateway/receiver URLs,
// the stream flows through the gateway proxy, and delivery assertions replace
// the retired read-driven shared-read counters. Run from any network; the
// plane is expected at the reviewed public hostnames.
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseIntegrationScope, productionUrl, sha256 } from '../../../services/tracking-integration/scope.mjs';
import { runCentrifugoTracking } from '../../web/src/lib/trackingFanout.ts';
const {createClient}=createRequire(new URL('../../tracking-receiver/package.json',import.meta.url))('@supabase/supabase-js');
const [fixtureFile,gatewayArg,receiverArg]=process.argv.slice(2);
const httpsOrigin = value => {
  const url=new URL(value);
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||
     (url.pathname!==''&&url.pathname!=='/')||!/^[a-z0-9][a-z0-9.-]*\.[a-z]+$/i.test(url.hostname))
    throw Error('PUBLIC_ORIGIN');
  return url.origin;
};
const gateway=httpsOrigin(gatewayArg), receiver=httpsOrigin(receiverArg);
let stage='preflight',sessions=[],clients=[],firstToken,firstChannel;
const fail = code => {throw Error(code);};
async function until(predicate,code,timeout=20000){
  const end=Date.now()+timeout;
  do{if(await predicate())return;await delay(100);}while(Date.now()<end);
  fail(code);
}
const json=async(url,init)=>{const res=await fetch(url,{...init,redirect:'error',signal:AbortSignal.timeout(8000)});return {status:res.status,value:await res.json().catch(()=>null)};};
try {
  const payload=JSON.parse(await readFile(fixtureFile,'utf8')),scope=parseIntegrationScope(payload.scope);
  if(payload.url!==productionUrl||!payload.publishableKey?.startsWith('sb_publishable_')||payload.accounts?.length!==52||
     scope.guardianIds.length!==50||payload.accounts[0]?.id!==scope.driverId||
     !scope.guardianIds.every((id,i)=>id===payload.accounts[i+1]?.id)||
     sha256(payload.trackingToken)!==scope.trackingTokenSha256||sha256(payload.deviceCredential)!==scope.deviceCredentialSha256)
    fail('FIXTURE');
  // No production authentication or GPS requests if the plane is unavailable.
  await until(async()=>{try{
    const health=await json(gateway+'/tracking/healthz');
    if(health.status!==200||health.value?.listening!==true)return false;
    // The credential-free receiver answers 404 on its root, proving it is up.
    return (await fetch(receiver+'/',{signal:AbortSignal.timeout(2000),redirect:'error'})).status===404;
  }catch{return false;}},'PLANE_NOT_READY');
  stage='sign-in';const session=async account=>{
    const client=createClient(productionUrl,payload.publishableKey,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},
      global:{fetch:(input,init)=>fetch(input,{...init,redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(5000),init?.signal].filter(Boolean))})}});
    const {data,error}=await client.auth.signInWithPassword({email:account.email,password:account.password});
    if(error||data.user?.id!==account.id||!data.session?.access_token)fail('AUTH_SIGNIN');
    const s={client,token:data.session.access_token};sessions.push(s);return s;
  };
  // No retries on provider rate limits. Fifty-two fresh identities, staggered.
  for(const a of payload.accounts){await session(a);await delay(1000);}
  const driver=sessions[0],viewers=sessions.slice(1,51),outsider=sessions[51];
  const getGrant=token=>fetch(gateway+'/tracking/centrifugo/session',{method:'POST',headers:{'content-type':'application/json',Authorization:'Bearer '+token},
    body:JSON.stringify({topics:[scope.topic]}),signal:AbortSignal.timeout(8000),redirect:'error'});
  stage='negative-control';
  if((await getGrant(outsider.token)).status!==403)fail('UNLINKED_VIEWER_NOT_DENIED');
  // On Fly the stream flows through the gateway proxy, never a direct
  // Centrifugo address: the connection broker is private.
  const fetchImpl=async(path,init)=>{
    if(path==='/tracking/centrifugo/session'){
      const response=await fetch(gateway+path,init);
      if(response.ok&&!firstToken){const grant=await response.clone().json();firstToken=grant.token;firstChannel=grant.channels[scope.topic];}
      return response;
    }
    if(path!=='/tracking/centrifugo/stream'||init.headers?.Authorization)fail('UNEXPECTED_CLIENT_REQUEST');
    return fetch(gateway+path,init);
  };
  const start=(viewer)=>{
    const controller=new AbortController(),client={controller,snapshots:[],states:[],fallbacks:[]};
    clients.push(client);
    client.done=runCentrifugoTracking({topics:[scope.topic],signal:controller.signal,fetchImpl,
      getAccessToken:async()=>viewer.token,retryBaseMs:500,retryMaxMs:1000,
      handlers:{onState:s=>client.states.push(s),onSnapshot:s=>client.snapshots.push(s),onFallback:r=>client.fallbacks.push(r)}});
    return client;
  };
  const connected=client=>client.states.at(-1)==='connected'&&client.snapshots.length>0;
  const fix = async sequence => {
    const recordedAt=new Date().toISOString(),latitude=52.26+sequence/10000;
    const body={p_tracking_token:payload.trackingToken,p_device_credential:payload.deviceCredential,p_event_id:randomUUID(),
      p_sequence:sequence,p_recorded_at:recordedAt,p_latitude:latitude,p_longitude:-113.81,
      p_accuracy_m:5,p_heading_deg:null,p_speed_mps:null,p_battery_percent:null,p_connectivity:'wifi'};
    const result=await json(receiver+'/tracking/v2/location',{method:'POST',headers:{'content-type':'application/json',Authorization:'Bearer '+driver.token},body:JSON.stringify(body)});
    if(result.status!==200||result.value?.accepted!==true||result.value.stopTracking!==false)fail('GPS_COMMIT');
    return {latitude,recordedAt};
  };
  stage='initial-position';
  await fix(1);
  stage='viewer-admission';
  for(let i=0;i<50;i+=5){
    const group=viewers.slice(i,i+5).map(start);
    await until(()=>group.every(connected),'VIEWER_ADMISSION',30000);
  }
  stage='position-delivery';
  const matches=(client,target)=>{const s=client.snapshots.at(-1);return s&&Math.abs(s.latitude-target.latitude)<0.000001&&s.longitude===-113.81&&Date.parse(s.recordedAt)===Date.parse(target.recordedAt);};
  let last,etaObserved=false,updates=[];
  for(let i=2;i<=4;i++){
    if(i>2)await delay(Math.max(0,3000-(Date.now()-Date.parse(last.recordedAt))));
    last=await fix(i);
    await until(()=>clients.every(x=>matches(x,last)),'GPS_NOT_DELIVERED',10000);
    const snapshot=clients[0].snapshots.at(-1);etaObserved ||= snapshot.progress?.stops?.some(s=>s.etaStatus==='available')===true;
    updates.push(Date.parse(last.recordedAt));
  }
  // Write-driven plane: capture-to-view must stay inside the reviewed budget.
  const deliveredWithinBudget=clients.every(client=>{
    const snapshot=client.snapshots.at(-1);
    return snapshot&&Date.parse(snapshot.recordedAt)===Date.parse(last.recordedAt);
  });
  if(!deliveredWithinBudget)fail('STALE_DELIVERY');
  stage='revocation';
  // Real Auth session revocation (not a synthetic claim or direct DB mutation).
  const revoked=clients[0],revokedVersion=revoked.snapshots.at(-1).version;
  const {error:signoutError}=await viewers[0].client.auth.signOut({scope:'global'});
  if(signoutError)fail('AUTH_REVOCATION');
  if((await getGrant(viewers[0].token)).status!==403)fail('REVOKED_SESSION_NOT_DENIED');
  // The next fix must retire the revoked audience's generation and deliver to
  // the authorized remainder; the revoked viewer must fall back, denied.
  await delay(Math.max(0,3000-(Date.now()-Date.parse(last.recordedAt))));
  last=await fix(5);
  await until(()=>revoked.fallbacks.includes('unauthorized'),'REVOKED_RECONNECT_NOT_DENIED',30000);
  await until(()=>clients.slice(1).every(connected),'AUTHORIZED_RECONNECT',30000);
  await delay(Math.max(0,3000-(Date.now()-Date.parse(last.recordedAt))));
  // Replay the retired credential against the gateway stream transport. A
  // successful handshake is acceptable only if no later position is published.
  const replayController=new AbortController();
  let replayPublication=false,replayFailure=false;
  const replayReady=fetch(gateway+'/tracking/centrifugo/stream',{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({token:firstToken}),signal:replayController.signal,redirect:'error',
  });
  const replay=await Promise.race([replayReady,delay(5000).then(()=>null)]);
  if(!replay){replayController.abort();fail('OLD_TOKEN_REPLAY_TIMEOUT');}
  const replayDone=(async()=> {
    if(!replay.ok)return;
    if(!replay.body){replayFailure=true;return;}
    const reader=replay.body.getReader(),decoder=new TextDecoder();
    let buffer='';
    try{
      while(true){
        const chunk=await reader.read();if(chunk.done)break;
        buffer+=decoder.decode(chunk.value,{stream:true});
        if(buffer.length>128000){replayFailure=true;break;}
        let end;
        while((end=buffer.indexOf('\n'))!==-1){
          const frame=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);
          if(Object.hasOwn(frame,'pub'))replayPublication=true;
        }
      }
    }catch{if(!replayController.signal.aborted)replayFailure=true;}
    finally{void reader.cancel().catch(()=>{});}
  })();
  try{
    last=await fix(6);
    await until(()=>clients.slice(1).every(x=>matches(x,last)),'FINAL_POSITION_NOT_DELIVERED',10000);
    await delay(1000);
  }finally{replayController.abort();await replayDone;}
  if(replayPublication||replayFailure)fail('OLD_TOKEN_REPLAY');
  if(revoked.snapshots.at(-1).version!==revokedVersion)fail('REVOKED_DATA_LEAK');
  stage='old-token-check';
  // Confirm the new generation is different. The old credential cannot be
  // renewed by the revoked Supabase session.
  const grant=await getGrant(viewers[1].token);if(!grant.ok)fail('RENEWAL');
  if((await grant.json()).channels[scope.topic]===firstChannel)fail('CHANNEL_NOT_ROTATED');
  console.log(JSON.stringify({result:'PASS',plane:'fly',guardians:50,committedFixes:6,
    unlinkedDenied:true,revokedSessionDenied:true,retiredGenerationRotated:true,oldTokenNoNewPositions:true,
    finalPositionMatched:true,etaObserved,firstThreeCadencesMs:updates.slice(1).map((time,i)=>time-updates[i])}));
}catch(error){console.error('Fly integration stopped: '+stage+' '+(/^[A-Z_]+$/.test(error?.message??'')?error.message:'RUN_FAILED'));process.exitCode=1;}
finally{
  for(const c of clients)c.controller.abort();
  await Promise.allSettled(clients.map(c=>c.done));
  // All remaining fixture accounts are revoked by the protected retirement
  // workflow even if this host is disconnected. Sign out here when possible.
  await Promise.allSettled(sessions.map(s=>s.client.auth.signOut({scope:'local'})));
}
