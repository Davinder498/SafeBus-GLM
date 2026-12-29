import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createTrackingGateway } from '../../apps/tracking-fanout/gateway.mjs';
import { createSnapshotPilot } from '../../apps/tracking-fanout/snapshot-pilot.mjs';

const topic = 'safebus:bus:' + 'a'.repeat(64);
const state = { topic, version: 123, busNumber: '42', tripStatus: 'active', locationState: 'fresh' };
function setup(allowed, onAuthorizedSnapshot, { listening = true } = {}) {
  const db = {
    health: () => ({ listening }),
    readAudience: async () => ({ snapshot: state, allowed }),
  };
  return createTrackingGateway({
    db, maxConnections: 100,
    verify: async bearer => ({ sub: bearer, exp: Math.floor(Date.now()/1000)+60 }),
    onAuthorizedSnapshot,
  });
}
test('50 verified viewers produce one authorized snapshot offer', async () => {
  const offers = [];
  const gateway = setup(Array(50).fill(true), (...args) => offers.push(args));
  const sessions = await Promise.all(Array.from({length:50}, (_,i) => gateway.request(['verify','guardian-'+i])));
  const handles = sessions.map(x => x.handle);
  const result = await gateway.request(['snapshot',topic,handles[0],handles]);
  assert.equal(result.allowed.filter(Boolean).length,50);
  assert.deepEqual(offers,[[topic,state]]);
});
test('denied or malformed audience does not publish', async () => {
  for (const denied of [[false], ['true'], [], null]) {
    let offered = 0;
    const gateway = setup(denied, () => offered++);
    const {handle} = await gateway.request(['verify','guardian']);
    await gateway.request(['snapshot',topic,handle,[handle]]);
    assert.equal(offered,0);
  }
});
test('pilot failures do not change an authorized response', async () => {
  const gateway = setup([true], () => {throw Error('offline');});
  const {handle} = await gateway.request(['verify','guardian']);
  assert.deepEqual(await gateway.request(['snapshot',topic,handle,[handle]]), {snapshot:state,allowed:[true]});
});
test('pilot disabled by default and forbidden on production', () => {
  assert.equal(createSnapshotPilot({}),null);
  assert.throws(() => createSnapshotPilot({SAFEBUS_FANOUT_SNAPSHOT_PILOT:'1',SAFEBUS_FANOUT_TARGET:'production'}));
});
test('bridge uses fixed Unix socket, strips sensitive data, bounds pending requests', () => {
  let actual, body;
  const pilot = createSnapshotPilot({SAFEBUS_FANOUT_SNAPSHOT_PILOT:'1',SAFEBUS_FANOUT_TARGET:'hosted-capacity'}, {
    send: opts => {
      actual=opts;
      const req=new EventEmitter();
      req.end=x=>{body=JSON.parse(x);};
      req.destroy=()=>req.emit('close');
      return req;
    },
  });
  const snapshot={...state, token:'secret',progress:{student:'no'},claims:{sub:'guardian'}};
  for(let i=0;i<64;i++) assert.equal(pilot.offer(topic,snapshot),true);
  assert.equal(pilot.offer(topic,snapshot),false);
  assert.equal(actual.socketPath,'/run/safebus-pipeline/gateway.sock');
  assert.equal(actual.path,'/internal/v1/snapshot');
  assert.equal(body.version,123);
  for(const key of ['claims','progress','token']) assert.equal(Object.hasOwn(body,key),false);
  pilot.close();
  assert.equal(pilot.stats().pending,0);
});
