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
