import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createAdminFeed} from '../../apps/tracking-fanout/admin-feed.mjs';
import {createFanoutDb} from '../../apps/tracking-fanout/db.mjs';
import {fanoutConfig} from '../../apps/tracking-fanout/config.mjs';

const topic='safebus:admin:00000000-0000-4000-8000-000000000001';
const digest=value=>createHash('sha256').update(value).digest('hex');
const trip=digest('synthetic');
const wake=digest(topic)+':'+trip;
const claims={exp:Math.floor(Date.now()/1000)+120};
const settle=()=>new Promise(resolve=>setImmediate(resolve));

test('admin notifications are scoped, reauthorized and discarded on revocation',async()=>{
  let grant=true;
  const events=[];
  const feed=createAdminFeed({load:async (key,viewer)=>{
    assert.equal(key,topic+':'+trip);
    assert.equal(viewer,claims);
    return grant?{fixes:[{version:1}]}:null;
  }});
  const close=feed.subscribe({topic,claims,send:(_,fix)=>{events.push(fix);return true;},onClose:reason=>events.push(reason)});
  try {
    feed.notify(digest('different scope')+':'+trip);
    feed.notify(digest(topic)+':invalid');
    await settle();
    assert.deepEqual(events,[]);
    feed.notify(wake);
    await settle();
    assert.deepEqual(events,[{version:1,topic}]);
    grant=false;
    feed.notify(wake);
    await settle();
    assert.equal(events[1],'unauthorized');
    grant=true;
    feed.notify(wake);
    await settle();
    assert.equal(events.length,2);
  } finally {close();}
});

test('closing an admin subscription cancels an in-flight commit read',async()=>{
  let resolve;
  const feed=createAdminFeed({load:()=>new Promise(done=>{resolve=done})});
  const events=[];
  const close=feed.subscribe({topic,claims,send:()=>events.push('write'),onClose:reason=>events.push(reason)});
  feed.notify(wake);
  close();
  resolve({fixes:[{}]});
  await settle();
  assert.deepEqual(events,[]);
});

test('only matching grants succeed and duplicate surfaces share the same session check',async()=>{
  let allowed=[true,false];
  const db=createFanoutDb({connectionString:'unused',pool:{query:async(_,params)=>{
    assert.equal(JSON.parse(params[1]).length,2);
    return {rows:[{access:{allowed}}]};
  }}});
  const viewers=[claims,{...claims,sub:'other'},claims];
  assert.deepEqual(await db.authorizedViewers('bus',viewers),[true,false,true]);
  allowed=[true];
  assert.equal(await db.authorizedViewers('bus',viewers),null);
});

test('production uses immediate wake-ups only',()=>{
 const env={
 SAFEBUS_FANOUT_TARGET:'production',SAFEBUS_FANOUT_SUPABASE_URL:'https://ckrkfylsyihwouvesypm.supabase.co',
 SAFEBUS_FANOUT_PUBLISHABLE_KEY:'sb_publishable_test',
 SAFEBUS_FANOUT_DATABASE_URL:'postgres://safebus_tracking_fanout:synthetic@db.ckrkfylsyihwouvesypm.supabase.co/postgres'};
 assert.equal(fanoutConfig(env).coalesceMs,0);
 assert.throws(()=>fanoutConfig({...env,SAFEBUS_FANOUT_COALESCE_MS:'3000'}));
});
