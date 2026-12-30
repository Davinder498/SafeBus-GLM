import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDellEdge } from '../../apps/tracking-pipeline/dell-operational/edge.mjs';
import { once } from 'node:events';
import { runCentrifugoTracking, runTrackingFanout } from '../../apps/web/src/lib/trackingFanout.ts';

const topic = 'safebus:bus:' + 'a'.repeat(64);
const channel = 'safebus-guardian-' + 'a'.repeat(64) + '-' + 'b'.repeat(32);
const otherChannel = 'safebus-guardian-' + 'a'.repeat(64) + '-' + 'c'.repeat(32);
const sample = (version, extras = {}) => ({
  topic, version, busNumber: 'SYNTHETIC', recordedAt: new Date(100000 + version * 1000).toISOString(),
  tripStatus: 'active', locationState: 'fresh', latitude: 52, longitude: -113, accuracyM: 5, ...extras,
});
const reply = (version, ch = channel) => Response.json({
  token: 'jwt.fake.signature', expiresAt: Math.floor(Date.now() / 1000) + 120,
  channels: { [topic]: ch }, snapshots: [sample(version)],
});
const bytes = frames => new TextEncoder().encode(frames.map(v => JSON.stringify(v) + '\n').join(''));
const connect = {connect: {client: 'test', subs: {[channel]: {}}}};
const pub = (v, ch = channel) => ({channel: ch, pub: {data: sample(v)}});
function fixture(fetchImpl, onState, onSnapshot) {
  const controller = new AbortController();
  const states = [], snapshots = [], fallbacks = [];
  const options = {
    topics: [topic], getAccessToken: async () => 'supabase.synthetic.bearer',
    handlers: {
      onState: state => { states.push(state); onState?.(state, controller); },
      onSnapshot: s => { snapshots.push(s); onSnapshot?.(s, controller); },
      onFallback: reason => { fallbacks.push(reason); },
    },
    signal: controller.signal, fetchImpl, retryBaseMs: 1, retryMaxMs: 1, random: () => 0,
  };
  return {controller, options, states, snapshots, fallbacks};
}
function stream(...frames) {
  return new Response(new ReadableStream({
    start(c) { const b = bytes(frames); c.enqueue(b.slice(0, 8)); c.enqueue(b.slice(8)); },
  }), {headers: {'Content-Type':'application/json'}});
}
test('token stays in POST body, confirmation after connection closes the snapshot race', {timeout:3000}, async () => {
  const calls = [];
  const f = fixture(async (path, init) => {
    calls.push(path);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.ok(!path.includes('token') && !path.includes('?'));
    if (path.endsWith('/stream')) {
      assert.deepEqual(JSON.parse(init.body), {token:'jwt.fake.signature'});
      assert.equal(init.headers.Authorization, undefined);
      // Version 2 happened before connection, version 3 after confirmation.
      return stream(connect, pub(1), pub(2), {}, pub(3));
    }
    assert.equal(init.headers.Authorization, 'Bearer supabase.synthetic.bearer');
    assert.deepEqual(JSON.parse(init.body), {topics:[topic]});
    return reply(calls.length === 1 ? 1 : 2);
  }, null, (s,c) => { if (s.version === 3) c.abort(); });
  await runCentrifugoTracking(f.options);
  assert.deepEqual(calls, ['/tracking/centrifugo/session','/tracking/centrifugo/stream','/tracking/centrifugo/session']);
  assert.ok(f.states.includes('connected'));
  assert.deepEqual(f.snapshots.map(s=>s.version),[2,2,3]);
});
test('channel rotation between issue and confirmation renders no confidential snapshot', {timeout:3000}, async () => {
  let count=0;
  const f=fixture(async path => path.endsWith('/stream') ? stream(connect,pub(2)) :
    ++count===1 ? reply(1) : count===2 ? reply(2,otherChannel) : new Response('',{status:403}));
  await runCentrifugoTracking(f.options);
  assert.deepEqual(f.snapshots,[]);
  assert.deepEqual(f.fallbacks,['permissions_changed','unauthorized']);
  assert.ok(!f.states.includes('connected'));
});
test('forged stream subscription and unrelated publish fail closed', {timeout:3000}, async () => {
  let count=0;
  const f=fixture(async path=>path.endsWith('/stream')?stream(connect,pub(3,otherChannel)):
    ++count<=2?reply(count):new Response('',{status:403}));
  await runCentrifugoTracking(f.options);
  assert.deepEqual(f.snapshots.map(s=>s.version),[2]);
  assert.deepEqual(f.fallbacks,['permissions_changed','unauthorized']);
});
test('server disconnect forces fresh authorization; revoked viewer cannot reconnect', {timeout:3000}, async () => {
  let count=0;
  const f=fixture(async path => path.endsWith('/stream') ? stream(connect, pub(3),
    {disconnect:{code:3501,reason:'authorization_changed'}}, pub(4)) :
    ++count<=2?reply(count):new Response('',{status:403}));
  await runCentrifugoTracking(f.options);
  assert.deepEqual(f.snapshots.map(s=>s.version),[2,3]);
  assert.deepEqual(f.fallbacks,['permissions_changed','unauthorized']);
});
test('confirmation denial emits no initial snapshot', {timeout:3000}, async () => {
  let count=0;
  const f=fixture(async path => path.endsWith('/stream') ? stream(connect,pub(2)) :
    ++count===1?reply(1):new Response('',{status:403}));
  await runCentrifugoTracking(f.options);
  assert.deepEqual(f.snapshots,[]);
  assert.deepEqual(f.fallbacks,['unauthorized']);
});
test('standard builds retain existing SSE delivery', {timeout:3000}, async () => {
  const f=fixture(async (path, init)=>{
    assert.ok(path.startsWith('/tracking/live?'));
    assert.equal(init.method,'GET');
    return new Response('',{status:401});
  });
  await runTrackingFanout(f.options);
  assert.deepEqual(f.fallbacks,['unauthorized']);
});

test('Dell edge forwards only the fixed authenticated relay and token-only stream routes', {timeout:5000}, async () => {
  const calls=[];
  const server=createDellEdge({request:async (url,init)=>{
    calls.push({url,method:init.method,headers:init.headers,body:init.body});
    if(url.endsWith('/healthz'))return Response.json({listening:true,private:'not public'});
    if(url.endsWith('/health'))return new Response('ok');
    if(url.endsWith('/session'))return reply(1);
    if(url.endsWith('/uni_http_stream'))return new Response(bytes([connect,pub(2)]),{headers:{'Content-Type':'application/json'}});
    return new Response('data: {}\n\n',{headers:{'Content-Type':'text/event-stream'}});
  }});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port;
  try{
    const health=await fetch(base+'/tracking/healthz');
    assert.deepEqual(await health.json(),{ready:true});
    assert.equal((await fetch(base+'/tracking/live')).status,401);
    assert.equal((await fetch(base+'/api',{method:'POST'})).status,404);
    const denied=await fetch(base+'/tracking/centrifugo/session',{method:'POST',
      headers:{Origin:'https://unrelated.example',Authorization:'Bearer jwt.fake.signature','Content-Type':'application/json'},
      body:JSON.stringify({topics:[topic]})});
    assert.equal(denied.status,403);
    const preflight=await fetch(base+'/tracking/centrifugo/session',{method:'OPTIONS',
      headers:{Origin:'https://localhost','Access-Control-Request-Method':'POST'}});
    assert.equal(preflight.status,204);
    const grant=await fetch(base+'/tracking/centrifugo/session',{method:'POST',
      headers:{Origin:'https://safebus.kids',Authorization:'Bearer jwt.fake.signature','Content-Type':'application/json',Cookie:'do-not-forward'},
      body:JSON.stringify({topics:[topic]})});
    assert.equal(grant.status,200);
    assert.equal(grant.headers.get('Access-Control-Allow-Origin'),'https://safebus.kids');
    const token=(await grant.json()).token;
    const connected=await fetch(base+'/tracking/centrifugo/stream',{method:'POST',
      headers:{Origin:'https://localhost','Content-Type':'application/json'},body:JSON.stringify({token})});
    assert.equal(connected.status,200);
    await connected.text();
    assert.deepEqual(calls.map(c=>c.url),[
      'http://127.0.0.1:8092/healthz','http://172.30.253.2:8000/health',
      'http://127.0.0.1:8092/tracking/centrifugo/session','http://172.30.253.2:8000/connection/uni_http_stream']);
    assert.deepEqual(calls[2].headers,{Authorization:'Bearer jwt.fake.signature','Content-Type':'application/json'});
    assert.deepEqual(calls[3].headers,{'Content-Type':'application/json'});
    assert.deepEqual(JSON.parse(calls[3].body),{token});
  }finally{
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }
});
