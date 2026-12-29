import { validFix } from '../../services/tracking-ingestion/direct-batch.mjs';
import { parseIntegrationScope, productionUrl, scopeActive, sha256 } from '../../services/tracking-integration/scope.mjs';

const status = n => ({status:n,body:{error:n===401?'unauthorized':n===403?'forbidden':'temporarily_unavailable'}});
const rpc = productionUrl+'/rest/v1/rpc/ingest_driver_location_event';

// Deliberately per-fix HTTPS, not the SQL microbatch capacity path. No
// service-role or writable database connection; the existing RPC makes the
// authorization and commit decision with the authenticated driver JWT.
export function createProductionApiWriter({scope, key, send=fetch, now=Date.now}) {
  scope=parseIntegrationScope(scope,now());
  if (typeof key!=='string' || !key.startsWith('sb_publishable_') || typeof send!=='function')
    throw Error('Invalid integration API configuration');
  let calls=0, last=-Infinity, active=false;
  return async items => {
    if (!Array.isArray(items) || items.length !== 1) throw Error('Only one fixture driver allowed');
    const {id,claims,fix,bearer}=items[0];
    const result = r => new Map([[id,r]]);
    const time=now();
    if (!scopeActive(scope,time) || claims?.sub!==scope.driverId ||
        claims.role!=='authenticated' || !(claims.exp*1000>time) ||
        typeof bearer!=='string' || !/^Bearer [A-Za-z0-9._~-]+$/.test(bearer) ||
        !validFix(fix) || sha256(fix.p_tracking_token)!==scope.trackingTokenSha256 ||
        sha256(fix.p_device_credential)!==scope.deviceCredentialSha256 ||
        fix.p_sequence>20 || Math.abs(Date.parse(fix.p_recorded_at)-time)>60000)
      return result(status(403));
    if (active || calls>=100 || time-last<1000) return result(status(503));
    calls++;last=time;active=true;
    try {
      const response=await send(rpc,{method:'POST',redirect:'error',
        headers:{apikey:key,authorization:bearer,'content-type':'application/json'},
        body:JSON.stringify(fix),signal:AbortSignal.timeout(3000)});
      if ([401,403].includes(response.status)) return result(status(response.status));
      if (response.status!==200 || !scopeActive(scope,now())) return result(status(503));
      const body=await response.json();
      if (typeof body?.accepted!=='boolean' || typeof body?.stopTracking!=='boolean')
        return result(status(503));
      return result({status:200,body:{accepted:body.accepted,stopTracking:body.stopTracking,
        ...(typeof body.duplicate==='boolean'?{duplicate:body.duplicate}:{}),
        ...(typeof body.tripState==='string'&&body.tripState.length<=32?{tripState:body.tripState}:{}),
        ...(typeof body.recordedAt==='string'&&body.recordedAt.length<=40&&Number.isFinite(Date.parse(body.recordedAt))?{recordedAt:body.recordedAt}:{}),
        ...(body.nextPingInMs===3000?{nextPingInMs:3000}:{}),
        ...(['stale_fix','trip_not_active','invalid_fix','impossible_jump','out_of_order'].includes(body.rejectionReason)?
          {rejectionReason:body.rejectionReason}:{})}});
    } catch { return result(status(503)); }
    finally { active=false; }
  };
}
