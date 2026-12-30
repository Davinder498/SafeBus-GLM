import { createHash, createHmac, randomUUID } from 'node:crypto';
import { parseIntegrationScope, scopeActive } from '../../services/tracking-integration/scope.mjs';

const topicPattern = /^safebus:bus:[a-f0-9]{64}$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const json = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const maxTopics = 1; // Multi-bus and administrator screens keep existing SSE during pilot.
const maxAudience = 512;
const maxPending = 32;
const grantSeconds = 300;

export function productionIntegrationEnabled(env) {
  return env.SAFEBUS_FANOUT_CENTRIFUGO_PILOT==='production-integration' &&
    env.SAFEBUS_FANOUT_TARGET==='production';
}
export function pilotEnabled(env) {
  if (productionIntegrationEnabled(env)) return true;
  if (env.SAFEBUS_FANOUT_CENTRIFUGO_PILOT === undefined) return false;
  if (env.SAFEBUS_FANOUT_CENTRIFUGO_PILOT !== '1' ||
      env.SAFEBUS_FANOUT_TARGET !== 'hosted-capacity')
    throw Error('Centrifugo pilot restricted to hosted-capacity');
  return true;
}

// Operational delivery is separately opted in, never inferred from the QA
// pilot or a URL. The private gateway still verifies every viewer and audience.
export function productionDeliveryEnabled(env) {
  if (env.SAFEBUS_FANOUT_CENTRIFUGO_DELIVERY === undefined) return false;
  if (env.SAFEBUS_FANOUT_CENTRIFUGO_DELIVERY !== 'reviewed-dell' ||
      env.SAFEBUS_FANOUT_TARGET !== 'production' ||
      env.SAFEBUS_FANOUT_CENTRIFUGO_PILOT !== undefined)
    throw Error('Invalid reviewed Dell delivery configuration');
  return true;
}
export function centrifugoEnabled(env) {
  return productionDeliveryEnabled(env) || pilotEnabled(env);
}

// One coordinator per isolated shard. A channel is an unguessable generation
// of a bus, NEVER an authorization grant. Every publication rechecks the whole
// current audience. If membership becomes unsafe, retire the generation,
// disconnect its issued users and stop all publications to that channel.
export function createCentrifugoSessions({ db, verify, signingKey, publish, disconnect,
  maxConnections = 5000, now = Date.now, integrationScope } = {}) {
  if (!db || typeof verify !== 'function' || typeof publish !== 'function' ||
      typeof disconnect !== 'function' || typeof signingKey !== 'string' ||
      signingKey.length < 32 || !Number.isSafeInteger(maxConnections) || maxConnections < 1)
    throw Error('Invalid Centrifugo pilot configuration');
  const scope=integrationScope===undefined?null:parseIntegrationScope(integrationScope,now());
  if (scope && maxConnections>scope.guardianIds.length) maxConnections=scope.guardianIds.length;
  let closed = false, epoch = 0, pending = 0;
  const buses = new Map();
  const sessions = new Map();
  const byIdentity = new Map();
  function issueToken(session) {
    const header = json({ alg:'HS256', typ:'JWT' });
    const payload = json({ sub:session.id, iss:'safebus-tracking-pilot',
      aud:'centrifugo-tracking-pilot', exp:session.exp, iat:Math.floor(now()/1000),
      channels:[...session.topics.values()].map(bus=>bus.channel) });
    return header+'.'+payload+'.'+createHmac('sha256',signingKey).update(header+'.'+payload).digest('base64url');
  }
  function getBus(topic) {
    let bus = buses.get(topic);
    if (!bus) {
      bus = { topic, channel:'safebus-guardian-'+topic.slice(-64)+'-'+randomUUID().replaceAll('-',''),
        members:new Set(), dirty:false, flushing:false, abort:null };
      buses.set(topic,bus);
    }
    return bus;
  }
  function unlink(session) {
    sessions.delete(session.id);
    if (byIdentity.get(session.identity)===session) byIdentity.delete(session.identity);
    for (const bus of session.topics.values()) {
      bus.members.delete(session);
      if (!bus.members.size && buses.get(bus.topic)===bus) {
        bus.abort?.abort();
        buses.delete(bus.topic);
      }
    }
    session.topics.clear();
  }
  // Retiring a generation also invalidates all tokens that contain it.
  // To avoid accidentally dropping a formerly subscribed member from a
  // still-publishing audience, retire connected multi-topic generations too.
  // This conservative pilot can fan out reconnections; optimize only after
  // targeted unsubscribe/disconnect acknowledgement is proven under load.
  function retire(start) {
    const queue=[...start], seen=new Set(), affected=new Set();
    for (let i=0;i<queue.length;i++) {
      const bus=queue[i];
      if (!bus || seen.has(bus) || buses.get(bus.topic)!==bus) continue;
      seen.add(bus);
      buses.delete(bus.topic);
      bus.abort?.abort();
      for (const session of bus.members) {
        if (affected.has(session)) continue;
        affected.add(session);
        for (const other of session.topics.values()) if (!seen.has(other)) queue.push(other);
      }
    }
    for (const session of affected) {
      unlink(session);
      // No further coordinates are sent to retired generations even if the
      // disconnect API is unavailable. The old token never receives new data.
      try { void Promise.resolve(disconnect(session.id)).catch(()=>{}); } catch {}
    }
  }
  function invalidate(key) {
    epoch++;
    if (!/^[a-f0-9]{64}$/.test(key)) { retire(buses.values()); return; }
    const affected=[];
    for (const session of sessions.values())
      if (session.keys.has(key)) affected.push(...session.topics.values());
    retire(affected);
  }
  function disconnected() { epoch++; retire(buses.values()); }
  async function issue(bearer, topics) {
    if (closed || !db.health().listening || pending>=maxPending) throw Error('Pilot unavailable');
    if (typeof bearer!=='string' || !bearer.length || bearer.length>8192 ||
        !Array.isArray(topics) || topics.length<1 || topics.length>maxTopics ||
        topics.some(t=>typeof t!=='string'||!topicPattern.test(t)) ||
        new Set(topics).size!==topics.length) return null;
    if (scope && (!scopeActive(scope,now()) || topics[0]!==scope.topic)) return null;
    pending++;
    const captured=epoch;
    try {
      const claims=await verify(bearer);
      if (!claims || !claims.sub || !claims.session_id || !Number.isSafeInteger(claims.exp)) return null;
      if (scope && !scope.guardianIds.includes(claims.sub)) return null;
      const selected=[...topics].sort();
      const identity=claims.session_id+':'+selected.join(',');
      let exp=Math.min(claims.exp,Math.floor(now()/1000)+grantSeconds);
      if (scope) exp=Math.min(exp,scope.expiresAt);
      const keys=new Set([hash('profile:'+claims.sub)]);
      const snapshots=[];
      for (const topic of selected) {
        const grant=await db.authorize(topic,claims);
        if (!grant || typeof grant.scope!=='string' || (scope && grant.scope!==scope.tenantId)) return null;
        if (grant.until!=null) {
          if (!Number.isFinite(grant.until)) return null;
          exp=Math.min(exp,Math.floor(grant.until));
        }
        keys.add(hash('tenant:'+grant.scope));
        const result=await db.readAudience(topic,[claims],claims);
        if (!result?.snapshot || result.snapshot.topic!==topic ||
            result.allowed?.length!==1 || result.allowed[0]!==true) return null;
        snapshots.push(result.snapshot);
      }
      if (closed || captured!==epoch || !db.health().listening || exp<=now()/1000) return null;
      let session=byIdentity.get(identity);
      if (!session && sessions.size>=maxConnections) throw Error('Pilot admission limit');
      for (const topic of selected) {
        const bus=buses.get(topic);
        if (bus && bus.members.size>=maxAudience && !bus.members.has(session))
          throw Error('Pilot audience limit');
      }
      if (session && (session.claims.sub!==claims.sub || session.topics.size!==selected.length))
        return null;
      // Reuse the same grant generation on an authenticated renewal.
      if (!session) {
        session={id:randomUUID(),identity,claims,keys,exp,topics:new Map()};
        for (const topic of selected) {
          const bus=getBus(topic);bus.members.add(session);session.topics.set(topic,bus);
        }
        sessions.set(session.id,session);byIdentity.set(identity,session);
      } else { session.claims=claims;session.keys=keys;session.exp=exp; }
      const token=issueToken(session);
      const reply={token,expiresAt:exp,channels:Object.fromEntries([...session.topics].map(([t,b])=>[t,b.channel])),snapshots};
      if (Buffer.byteLength(JSON.stringify(reply))>60000) {
        retire(session.topics.values());return null;
      }
      return reply;
    } finally { pending--; }
  }
  async function flush(bus) {
    if (bus.flushing || closed || buses.get(bus.topic)!==bus) return;
    bus.flushing=true;
    try {
      while (bus.dirty && !closed && buses.get(bus.topic)===bus && db.health().listening) {
        bus.dirty=false;
        const captured=epoch;
        const members=[...bus.members];
        if (!members.length) return;
        if (members.some(s=>s.exp<=now()/1000)) { retire([bus]);return; }
        const claims=members.map(s=>s.claims);
        const result=await db.readAudience(bus.topic,claims,claims[0]);
        if (closed || !db.health().listening || buses.get(bus.topic)!==bus) return;
        if (epoch!==captured || members.length!==bus.members.size ||
            members.some(s=>!bus.members.has(s))) { bus.dirty=true;continue; }
        // No partial publication on an old channel: one denied member retires it.
        if (!result?.snapshot || result.snapshot.topic!==bus.topic ||
            !Array.isArray(result.allowed) || result.allowed.length!==members.length ||
            result.allowed.some(x=>x!==true) || members.some(s=>s.exp<=now()/1000)) {
          retire([bus]);return;
        }
        const abort=new AbortController();bus.abort=abort;
        await publish(bus.channel,bus.topic,result.snapshot,abort.signal);
        bus.abort=null;
      }
    } catch { retire([bus]); }
    finally {bus.flushing=false;bus.abort=null;}
  }
  function markDirty(topic) {
    const bus=buses.get(topic);
    if (!bus || closed) return;
    bus.dirty=true;void flush(bus);
  }
  function sweep() {
    const expired=[...sessions.values()].filter(s=>s.exp<=now()/1000);
    retire(expired.flatMap(s=>[...s.topics.values()]));
  }
  const timer=setInterval(sweep,1000);timer.unref?.();
  return {issue,markDirty,invalidate,disconnected,sweep,
    close(){closed=true;clearInterval(timer);disconnected();},
    stats:()=>({sessions:sessions.size,buses:buses.size,pending})};
}
