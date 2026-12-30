import assert from 'node:assert/strict';
import test from 'node:test';
import { createPrivateGpsWriter } from '../../apps/tracking-receiver/private-writer.mjs';
import { receiverConfig } from '../../apps/tracking-receiver/config.mjs';

const fix = i => ({
  p_tracking_token: 'sbus_track_v1_'+'a'.repeat(40),
  p_device_credential: 'sbus_device_v1_'+String(i).padStart(40,'0'),
  p_event_id: '00000000-0000-0000-0000-'+String(i).padStart(12,'0'),
  p_sequence: 1, p_recorded_at: new Date().toISOString(), p_latitude: 52.1,
  p_longitude: -113.5, p_accuracy_m: 4, p_heading_deg: null, p_speed_mps: null,
  p_battery_percent: 99, p_connectivity: 'cellular',
});
const item = i => ({bearer:'Bearer driver'+i,fix:fix(i)});
const verified = async bearer => bearer === 'denied' ? null : {sub:bearer,exp:Math.floor(Date.now()/1000)+60};
const result = {status:200,body:{accepted:true,stopTracking:false}};
test('private writer batches verified identities into one commit and never acknowledges early', async () => {
  let writes=0, release, committed=false;
  const gate=new Promise(resolve=>release=resolve);
  const writer=createPrivateGpsWriter({verify:verified,write:async items=>{
    writes++;assert.equal(items.length,50);
    assert.ok(items.every(e=>e.claims.sub.startsWith('driver')));
    await gate;committed=true;
    return new Map(items.map(e=>[e.id,result]));
  }});
  let settled=false;
  const pending=writer.submit(Array.from({length:50},(_,i)=>item(i))).then(r=>{settled=true;return r});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(writes,1);assert.equal(settled,false);
  release();
  const outcomes=await pending;
  assert.equal(committed,true);
  assert.ok(outcomes.every(r=>r.status===200));
});
test('forged claims, malformed fixes and denied bearers do not enter the database',async()=>{
  let writes=0;
  const writer=createPrivateGpsWriter({verify:verified,write:async items=>{writes++;assert.equal(items.length,1);return new Map([[items[0].id,result]])}});
  const received=await writer.submit([{...item(1),claims:{sub:'admin'}},{...item(2),bearer:'Bearer denied'},{...item(3),fix:{}},item(4)]);
  assert.deepEqual(received.map(r=>r.status),[400,401,400,200]);assert.equal(writes,1);
});
test('duplicate device and principal are bounded across concurrent batches',async()=>{
  let release;const gate=new Promise(resolve=>release=resolve);
  const writer=createPrivateGpsWriter({verify:verified,write:async items=>{await gate;return new Map(items.map(e=>[e.id,result]))}});
  const pending=writer.submit([item(1)]);
  await new Promise(resolve=>setImmediate(resolve));
  const duplicate=await writer.submit([{...item(1),bearer:'Bearer other'},{...item(2),bearer:'Bearer driver1'}]);
  assert.deepEqual(duplicate.map(r=>r.status),[503,503]);release();await pending;
});
test('failed commit returns a retryable response, not success',async()=>{
  const writer=createPrivateGpsWriter({verify:verified,write:async()=>{throw Error('synthetic failure')}});
  assert.deepEqual((await writer.submit([item(1),item(2)])).map(r=>r.status),[503,503]);
});
test('private writer configuration is blocked for production and unknown targets',()=>{
  const p='abcdefghijklmnopqrst';
  const env={SAFEBUS_RECEIVER_PRIVATE_WRITER:'1',SAFEBUS_RECEIVER_TARGET:'hosted-capacity',
   SAFEBUS_RECEIVER_SUPABASE_URL:'https://'+p+'.supabase.co',SAFEBUS_RECEIVER_PUBLISHABLE_KEY:'sb_publishable_fixture',
   SAFEBUS_RECEIVER_DATABASE_URL:'postgres://safebus_gps_receiver:fixture@db.'+p+'.supabase.co/postgres'};
  assert.equal(receiverConfig(env,{projectRef:p}).privateWriter,true);
  assert.throws(()=>receiverConfig({...env,SAFEBUS_RECEIVER_TARGET:'production'},{projectRef:p}));
  assert.throws(()=>receiverConfig({...env,SAFEBUS_RECEIVER_TARGET:'recovery'},{projectRef:p}));
  assert.throws(()=>receiverConfig(env,{projectRef:'ckrkfylsyihwouvesypm'}));
});

import { createProductionApiWriter } from '../../apps/tracking-receiver/production-api-writer.mjs';
import { loadIntegrationScope, safeScopeCredential, parseIntegrationScope, sha256, productionUrl } from '../../services/tracking-integration/scope.mjs';

const id = n => 'ab000000-0000-0000-0000-'+String(n).padStart(12,'0');
const apiFixture = () => {
  const scope = {
    runId:id(1),tenantId:id(2),driverId:id(3),guardianIds:[id(4)],
    topic:'safebus:bus:'+'a'.repeat(64),trackingTokenSha256:sha256(fix(1).p_tracking_token),
    deviceCredentialSha256:sha256(fix(1).p_device_credential),expiresAt:Math.floor(Date.now()/1000)+600,
  };
  return {scope,claims:{sub:scope.driverId,role:'authenticated',exp:scope.expiresAt}};
};
test('production scope requires exact synthetic identifiers, one bus, short expiry, at most 50 guardians',()=>{
  const {scope}=apiFixture();
  assert.deepEqual(parseIntegrationScope(scope),scope);
  for (const invalid of [{...scope,guardianIds:[scope.driverId]},
    {...scope,guardianIds:Array.from({length:51},(_,i)=>id(100+i))},
    {...scope,topic:'safebus:admin:'+scope.tenantId},
    {...scope,expiresAt:Math.floor(Date.now()/1000)+7200},
    {...scope,unknown:true}]) assert.throws(()=>parseIntegrationScope(invalid));
});
test('scoped production API writer denies foreign driver and device, no early acknowledgement',async()=>{
  const {scope,claims}=apiFixture();
  let calls=0,release;
  const gate=new Promise(resolve=>release=resolve);
  const api=createProductionApiWriter({scope,key:'sb_publishable_fixture',send:async(url,options)=>{
    calls++;assert.equal(url,productionUrl+'/rest/v1/rpc/ingest_driver_location_event');
    assert.equal(options.headers.authorization,'Bearer valid-jwt');
    assert.equal(options.redirect,'error');
    assert.deepEqual(JSON.parse(options.body),f);
    await gate;
    return {status:200,json:async()=>({accepted:true,duplicate:false,stopTracking:false,recordedAt:f.p_recorded_at,nextPingInMs:3000})};
  }});
  const f=fix(1);
  const item={id:id(10),claims,fix:f,bearer:'Bearer valid-jwt'};
  for (const bad of [{...item,claims:{...claims,sub:id(90)}},{...item,fix:fix(2)},
    {...item,fix:{...f,p_sequence:21}},{...item,fix:{...f,p_tracking_token:fix(1).p_tracking_token+'a'}}])
    assert.equal((await api([bad])).get(item.id).status,403);
  assert.equal(calls,0);
  const writer=createPrivateGpsWriter({verify:async()=>claims,write:api,maxActive:1,forwardBearer:true});
  let settled=false;
  const pending=writer.submit([{bearer:item.bearer,fix:f}]).then(r=>{settled=true;return r});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);assert.equal(settled,false);
  release();assert.equal((await pending)[0].body.nextPingInMs,3000);
});
test('normal SQL writer never receives bearer; expired integration and API failures fail closed',async()=>{
  const {scope,claims}=apiFixture();
  let time=Date.now(),calls=0;
  const api=createProductionApiWriter({scope,key:'sb_publishable_fixture',now:()=>time,send:async()=>{
    calls++;return {status:500};
  }});
  const item={id:id(10),claims,fix:fix(1),bearer:'Bearer token'};
  assert.equal((await api([item])).get(item.id).status,503);
  time=scope.expiresAt*1000;
  assert.equal((await api([item])).get(item.id).status,403);assert.equal(calls,1);
  const writer=createPrivateGpsWriter({verify:async()=>claims,write:async items=>{
    assert.equal(Object.hasOwn(items[0],'bearer'),false);return new Map([[items[0].id,result]]);
  }});
  assert.equal((await writer.submit([{bearer:'Bearer token',fix:fix(1)}]))[0].status,200);
});

import {fixtureRun, gatewayDsn, scramVerifier, assertUnusedRole, enableRole, revokeRole, accountCount}
  from '../../scripts/lib/dell-integration-release.mjs';
test('protected fixture has exactly 52 marker-owned example.test accounts and rejects malformed identifiers',()=>{
  const scope=fixtureRun('ab000000-0000-4000-8000-000000000001');
  assert.equal(scope.emails.length,accountCount);
  assert.equal(new Set(scope.emails).size,52);
  assert.ok(scope.emails.every(e=>e.endsWith('@example.test')));
  assert.throws(()=>fixtureRun("x';delete from auth.users"));
});
test('gateway credential targets only approved production direct/session pooler address',()=>{
  const pw='Dl9!'+ 'a'.repeat(40);
  const direct=gatewayDsn('postgres://postgres:old@db.ckrkfylsyihwouvesypm.supabase.co:5432/postgres',pw);
  assert.equal(new URL(direct).username,'safebus_tracking_fanout');
  const pooled=gatewayDsn('postgres://postgres.ckrkfylsyihwouvesypm:old@aws-0-ca-central-1.pooler.supabase.com:5432/postgres',pw);
  assert.equal(new URL(pooled).username,'safebus_tracking_fanout.ckrkfylsyihwouvesypm');
  for(const bad of ['postgres://postgres:old@db.other.supabase.co/postgres',
    'postgres://postgres.ckrkfylsyihwouvesypm:old@test.pooler.supabase.com:6543/postgres',
    'postgres://postgres:old@attacker.example/postgres'])assert.throws(()=>gatewayDsn(bad,pw));
  assert.match(scramVerifier(pw,Buffer.alloc(16)),/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
  assert.ok(!scramVerifier(pw).includes(pw));
});
test('temporary gateway login accepts only an unused role and exact owned expiry; raw password never enters SQL',async()=>{
  const expiry=Math.floor(Date.now()/1000)+60,pw='Dl9!'+ 'a'.repeat(40);
  let state={login:false,limit:-1,expiry:null,config:null,restricted:true,connections:0};
  const sql=[];
  const db={query:async text=>{
    sql.push(text);
    if(text.startsWith('alter role')&&text.includes('nologin'))state={...state,login:false,limit:-1,expiry:Infinity,connections:0};
    else if(text.startsWith('alter role'))state={...state,login:true,limit:4,expiry:new Date(expiry*1000)};
    return {rows:[state]};
  }};
  await assertUnusedRole(db);await enableRole(db,pw,expiry);
  assert.ok(sql.some(s=>s.includes('connection limit 4 password')&&s.includes('SCRAM-SHA-256')));
  assert.ok(sql.every(s=>!s.includes(pw)));
  await assert.rejects(enableRole(db,pw,expiry));
  await assert.rejects(revokeRole(db,expiry+1));
  await revokeRole(db,expiry);await assertUnusedRole(db);
  assert.ok(sql.every(s=>!/^grant |^revoke /i.test(s)));
});

import { mkdtemp, writeFile, chmod, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDellPrivateKey } from '../../scripts/lib/dell-private-key.mjs';

test('Dell key reader opens one private regular file and rejects symlinks and shared files',
  { skip: process.platform !== 'linux' }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dell-private-key-'));
    try {
      const key = join(directory, 'test-key');
      const fixture = 'fixture key content';
      await writeFile(key, fixture, { mode: 0o600, flag: 'wx' });
      assert.equal(await readDellPrivateKey(key), fixture);
      const alias = join(directory, 'alias');
      await symlink(key, alias);
      await assert.rejects(readDellPrivateKey(alias));
      await chmod(key, 0o644);
      await assert.rejects(readDellPrivateKey(key), /DELL_PRIVATE_KEY/);
      await assert.rejects(readDellPrivateKey(directory), /DELL_PRIVATE_KEY/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

test('root-owned systemd 0440 credential is accepted only inside a protected system service directory',()=>{
  const dir='/run/credentials/safebus-qa-writer.service', uid=995;
  const file={isFile:()=>true,size:1024,uid:0,mode:0o100440};
  const directory={isDirectory:()=>true,uid:0,mode:0o40550};
  assert.equal(safeScopeCredential(file,dir,directory,uid),true);
  for(const mode of [0o600,0o640,0o444,0o460,0o470,0o4400,0o440|0o2000])
    assert.equal(safeScopeCredential({...file,mode},dir,directory,uid),false);
  for(const mode of [0o577,0o570,0o551,0o777])
    assert.equal(safeScopeCredential(file,dir,{...directory,mode},uid),false);
  assert.equal(safeScopeCredential({...file,uid},dir,directory,uid),false);
  assert.equal(safeScopeCredential(file,dir,{...directory,uid:1234},uid),false);
  assert.equal(safeScopeCredential(file,dir,{...directory,isDirectory:()=>false},uid),false);
  assert.equal(safeScopeCredential(file,'/tmp/shared.service',directory,uid),false);
  assert.equal(safeScopeCredential(file,'/run/credentials/../shared.service',directory,uid),false);
  assert.equal(safeScopeCredential({...file,mode:0o400,uid},'/tmp/private',directory,uid),true);
  assert.equal(safeScopeCredential({...file,size:8193},dir,directory,uid),false);
});
test('scope loader reads an owner-only 0400 manifest and rejects shared, writable or linked file', {skip:process.platform!=='linux'},async()=>{
  const directory=await mkdtemp(join(tmpdir(),'dell-scope-'));
  const file=join(directory,'production-integration-scope.json');
  try {
    const {scope}=apiFixture();
    await writeFile(file,JSON.stringify(scope),{mode:0o400,flag:'wx'});
    assert.deepEqual(await loadIntegrationScope(directory),scope);
    for (const mode of [0o440,0o600,0o644]) {
      await chmod(file,mode);
      await assert.rejects(loadIntegrationScope(directory),/Unsafe integration scope/);
    }
    await rm(file);
    await symlink('/dev/null',file);
    await assert.rejects(loadIntegrationScope(directory));
  } finally {await rm(directory,{recursive:true,force:true});}
});

import { initializeGatewayConnection, initializeGatewaySession } from '../../apps/tracking-fanout/database-role.mjs';

test('gateway initializes and verifies read-only settings after pooler connection before any role check',async()=>{
  // Model Supavisor discarding read-only/timeout startup parameters.
  const statements=[];
  let readOnly=false,path='public',timeout=0;
  const connection={query:async(sql)=>{
    statements.push(sql);
    if(sql==='set default_transaction_read_only=on')readOnly=true;
    else if(sql==='set search_path=pg_catalog')path='pg_catalog';
    else if(sql==='set statement_timeout=2200')timeout=2200;
    else if(sql.includes('pg_catalog.pg_settings'))return {rows:[{allowed:readOnly&&path==='pg_catalog'&&timeout===2200}]};
    else {
      assert.ok(sql.includes('with fanout as'));
      assert.equal(readOnly,true);
      assert.equal(path,'pg_catalog');
      return {rows:[{allowed:true}]};
    }
    return {rows:[]};
  }};
  assert.equal(await initializeGatewayConnection(connection),true);
  assert.equal(statements.length,5);
  assert.deepEqual(statements.slice(0,3),['set default_transaction_read_only=on','set search_path=pg_catalog','set statement_timeout=2200']);
});
test('gateway denies an unverified session before role or tracking queries',async()=>{
  let n=0;
  const lostSetting={query:async()=>({rows:++n===4?[{allowed:false}]:[]})};
  assert.equal(await initializeGatewayConnection(lostSetting),false);
  assert.equal(n,4);
  const rejected={query:async()=>{throw Error('SET denied');}};
  await assert.rejects(initializeGatewaySession(rejected),/SET denied/);
  let m=0;
  const deniedRole={query:async()=>({rows:++m===4?[{allowed:true}]:m===5?[{allowed:false}]:[]})};
  assert.equal(await initializeGatewayConnection(deniedRole),false);
  assert.equal(m,5);
});
