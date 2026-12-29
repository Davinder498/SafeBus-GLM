import { randomUUID, randomBytes, createHash, createHmac, pbkdf2Sync } from 'node:crypto';
import { productionUrl, parseIntegrationScope, sha256 } from '../../services/tracking-integration/scope.mjs';

const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const role='safebus_tracking_fanout';
export const accountCount=52; // one driver, 50 linked guardians, one unlinked guardian
export function fixtureRun(runId) {
  if (typeof runId!=='string'||!uuid.test(runId)) throw Error('DELL_RUN_ID');
  return {runId,tenantId:runId,name:'Internal QA - Dell integration '+runId,
    emails:Array.from({length:accountCount},(_,i)=>'dell-qa-'+runId+'-'+i+'@example.test')};
}
export function newPassword(){return 'Dl9!'+randomBytes(32).toString('base64url');}
// PostgreSQL accepts a precomputed SCRAM verifier; the raw password never goes
// into DDL, database logs, console or SQL parameters.
export function scramVerifier(password,salt=randomBytes(16)){
  if (typeof password!=='string'||password.length<30) throw Error('DELL_PASSWORD');
  const salted=pbkdf2Sync(password,salt,4096,32,'sha256');
  const client=createHmac('sha256',salted).update('Client Key').digest();
  const stored=createHash('sha256').update(client).digest('base64');
  const server=createHmac('sha256',salted).update('Server Key').digest('base64');
  salted.fill(0);client.fill(0);
  return 'SCRAM-SHA-256$4096:'+salt.toString('base64')+'$'+stored+':'+server;
}
export function gatewayDsn(adminDsn,password){
  const u=new URL(adminDsn), project=new URL(productionUrl).hostname.split('.')[0];
  if (!['postgres:','postgresql:'].includes(u.protocol)||!['','5432'].includes(u.port)||
      u.pathname!=='/postgres') throw Error('DELL_DSN');
  if(u.hostname==='db.'+project+'.supabase.co') u.username=role;
  else if(u.hostname.endsWith('.pooler.supabase.com')&&decodeURIComponent(u.username).endsWith('.'+project))
    u.username=role+'.'+project;
  else throw Error('DELL_TARGET');
  u.password=password;u.search='';u.hash='';return u.href;
}
export async function roleState(db){
  const {rows}=await db.query(`select rolcanlogin as login,rolconnlimit as limit,rolvaliduntil as expiry,rolconfig as config,
    not(rolsuper or rolinherit or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls) as restricted,
    (select count(*)::int from pg_stat_activity where usename='safebus_tracking_fanout') as connections
    from pg_roles where rolname='safebus_tracking_fanout'`);
  if(rows.length!==1||!rows[0].restricted) throw Error('DELL_ROLE_DRIFT');
  return rows[0];
}
export async function assertUnusedRole(db){
  const r=await roleState(db);
  if(r.login||r.limit!==-1||(r.expiry!==null&&r.expiry!==Infinity&&r.expiry!=='infinity')||r.config!==null||r.connections!==0) throw Error('DELL_ROLE_BUSY');
  return r;
}
export async function enableRole(db,password,expiresAt){
  await assertUnusedRole(db);
  if(!Number.isSafeInteger(expiresAt)||expiresAt*1000<=Date.now()||expiresAt*1000>Date.now()+3600000)
    throw Error('DELL_ROLE_EXPIRY');
  const verifier=scramVerifier(password);
  // Both interpolations are exclusively generated safe, fixed-format values.
  await db.query(`alter role safebus_tracking_fanout login connection limit 4 password '${verifier}' valid until '${new Date(expiresAt*1000).toISOString()}'`);
}
export async function revokeRole(db,expiresAt){
  const state=await roleState(db);
  if(!state.login){
    if(state.limit!==-1||state.config!==null||state.connections!==0) throw Error('DELL_ROLE_DRIFT');
    return;
  }
  if(state.limit!==4||state.config!==null||!state.expiry||new Date(state.expiry).getTime()!==expiresAt*1000)
    throw Error('DELL_ROLE_NOT_OWNED');
  await db.query("alter role safebus_tracking_fanout nologin password null connection limit -1 valid until 'infinity'");
  await db.query("select pg_terminate_backend(pid,5000) from pg_stat_activity where usename='safebus_tracking_fanout' and pid<>pg_backend_pid()");
  // 'infinity' is the restored no-expiry equivalent to the original NULL.
  const after=await roleState(db);
  if(after.login||after.limit!==-1||after.connections!==0) throw Error('DELL_ROLE_REVOKE');
}
export async function findFixtureAccounts(db,run){
  const {rows}=await db.query(`select id,email from auth.users where raw_app_meta_data->>'safebus_dell_integration_run'=$1
    or email=any($2::text[]) order by email`,[run.runId,run.emails]);
  if(rows.length>accountCount||rows.some(r=>!run.emails.includes(r.email)||!uuid.test(r.id))||
     new Set(rows.map(r=>r.email)).size!==rows.length)throw Error('DELL_AUTH_SCOPE');
  // Both marker and exact email must match, not either one alone.
  const {rows:[v]}=await db.query(`select count(*)::int n from auth.users where id=any($1::uuid[])
    and raw_app_meta_data->>'safebus_dell_integration_run'=$2`,[rows.map(r=>r.id),run.runId]);
  if(v.n!==rows.length) throw Error('DELL_AUTH_OWNERSHIP');
  return rows;
}
export async function assertUnusedRun(db,run){
  const {rows:[r]}=await db.query(`select exists(select 1 from public.tenants where id=$1 or name=$2) existing,
    exists(select 1 from public.tenants where type='demo' and name like 'Internal QA - Dell integration %' and status='active') active`,
    [run.tenantId,run.name]);
  if(r.existing||r.active||(await findFixtureAccounts(db,run)).length)throw Error('DELL_RUN_EXISTS');
}
export async function createFixtureAccounts(admin,run){
  const accounts=[];
  for(const [index,email] of run.emails.entries()){
    const password=newPassword();
    const {data,error}=await admin.auth.admin.createUser({email,password,email_confirm:true,
      app_metadata:{safebus_dell_integration_run:run.runId}});
    if(error||!uuid.test(data?.user?.id??'')||data.user.email!==email)throw Error('DELL_AUTH_CREATE');
    accounts.push({id:data.user.id,email,password,role:index===0?'driver':'guardian'});
  }
  return accounts;
}
export async function seedFixture(db,run,accounts,expiresAt){
  const ids=Object.fromEntries(['school','driver','bus','route','forward','reverse','stop1','stop2','assignment','trip','qr','session','device'].map(k=>[k,randomUUID()]));
  const token='sbus_track_v1_'+randomBytes(32).toString('base64url');
  const device='sbus_device_v1_'+randomBytes(32).toString('base64url');
  const driver=accounts[0], label='QA-'+run.runId.replaceAll('-','').slice(0,8);
  if(accounts.length!==accountCount||accounts.some((a,i)=>a.email!==run.emails[i])||
     new Set(accounts.map(a=>a.id)).size!==accountCount)throw Error('DELL_ACCOUNTS');
  await db.query('begin');
  try{
    await db.query("set local lock_timeout='2s'; set local statement_timeout='5s'");
    const owned=await findFixtureAccounts(db,run);
    if(owned.length!==accountCount||accounts.some(a=>!owned.some(x=>x.id===a.id&&x.email===a.email)))throw Error('DELL_AUTH_SCOPE');
    await db.query("insert into public.tenants(id,name,type) values($1,$2,'demo')",[run.tenantId,run.name]);
    for(const a of accounts)
      await db.query("insert into public.profiles(id,tenant_id,full_name,first_name,last_name,email,role,status) values($1,$2,'Internal QA Synthetic','Internal QA','Synthetic',$3,$4,'active')",[a.id,run.tenantId,a.email,a.role]);
    // Marked synthetic gate state only. No signed document, acceptance receipt,
    // Stripe API request, payment method or real subscription is created.
    await db.query("insert into safebus_private.agreement_packages(tenant_id,revision,document_ids,bundle_sha256,status,issued_by) values($1,1,'{}',repeat('0',64),'executed',$2)",[run.tenantId,driver.id]);
    await db.query(`insert into safebus_private.tenant_subscription_projections(tenant_id,external_subscription_id,external_price_id,product_name,status,licensed_bus_count,currency,unit_amount,trial_end,provider_event_created_at)
      values($1,$2,'dell_qa_synthetic','Internal QA synthetic - no billing','trialing',1,'cad',0,to_timestamp($3),now())`,[run.tenantId,'dell_qa_'+run.runId,expiresAt]);
    await db.query("insert into public.schools(id,tenant_id,name) values($1,$2,'Internal QA School')",[ids.school,run.tenantId]);
    await db.query('insert into public.drivers(id,tenant_id,profile_id) values($1,$2,$3)',[ids.driver,run.tenantId,driver.id]);
    await db.query('insert into public.buses(id,tenant_id,school_id,bus_number,license_plate,capacity) values($1,$2,$3,$4,$4,60)',[ids.bus,run.tenantId,ids.school,label]);
    await db.query("insert into public.routes(id,tenant_id,school_id,route_name,route_code,route_type) values($1,$2,$3,'Internal QA Route',$4,'morning')",[ids.route,run.tenantId,ids.school,label]);
    for(const direction of ['forward','reverse'])
      await db.query('insert into public.route_trip_patterns(id,tenant_id,route_id,direction,display_name) values($1,$2,$3,$4,$4)',[ids[direction],run.tenantId,ids.route,direction]);
    for(const [order,id,lat] of [[1,ids.stop1,52.26],[2,ids.stop2,52.27]])
      await db.query('insert into public.route_stops(id,tenant_id,route_id,stop_name,stop_order,latitude,longitude) values($1,$2,$3,$4,$5,$6,-113.81)',[id,run.tenantId,ids.route,'Internal QA Stop '+order,order,lat]);
    await db.query("update public.routes set definition_status='ready' where id=$1 and tenant_id=$2",[ids.route,run.tenantId]);
    await db.query("insert into public.bus_route_assignments(id,tenant_id,bus_id,route_id,trip_type,route_trip_pattern_id) values($1,$2,$3,$4,'morning',$5)",[ids.assignment,run.tenantId,ids.bus,ids.route,ids.forward]);
    const guardianIds=[];
    for(let i=1;i<accountCount;i++){
      const a=accounts[i], gid=randomUUID();
      await db.query("insert into public.guardians(id,tenant_id,profile_id,full_name,first_name,last_name,email,pickup_dropoff_email_enabled) values($1,$2,$3,'Internal QA Synthetic','Internal QA','Synthetic',$4,false)",[gid,run.tenantId,a.id,a.email]);
      if(i===accountCount-1)continue; // real signed-in negative control, no student link
      const student=randomUUID();
      await db.query("insert into public.students(id,tenant_id,school_id,first_name,last_name) values($1,$2,$3,'Internal QA',$4)",[student,run.tenantId,ids.school,'Synthetic '+i]);
      await db.query("insert into public.student_guardians(tenant_id,student_id,guardian_id,access_expires_at,can_receive_notifications,notify_pickup,notify_dropoff) values($1,$2,$3,to_timestamp($4),false,false,false)",[run.tenantId,student,gid,expiresAt]);
      await db.query('insert into public.student_bus_assignments(tenant_id,student_id,bus_route_assignment_id,route_trip_pattern_id,pickup_stop_id,dropoff_stop_id,seat_number) values($1,$2,$3,$4,$5,$6,$7)',[run.tenantId,student,ids.assignment,ids.forward,ids.stop1,ids.stop2,i]);
      guardianIds.push(a.id);
    }
    await db.query("insert into public.driver_trips(id,tenant_id,driver_id,bus_id,route_id,trip_type,route_trip_pattern_id,trip_name_snapshot,bus_number_snapshot) values($1,$2,$3,$4,$5,'morning',$6,'Internal QA trip',$7)",[ids.trip,run.tenantId,ids.driver,ids.bus,ids.route,ids.forward,label]);
    await db.query('insert into public.bus_qr_credentials(id,tenant_id,bus_id,token_hash,created_by) values($1,$2,$3,$4,$5)',[ids.qr,run.tenantId,ids.bus,sha256(randomBytes(32)),driver.id]);
    await db.query(`insert into public.driver_tracking_devices(id,tenant_id,driver_id,profile_id,installation_id,credential_hash,platform,ownership,app_version,privacy_notice_version,privacy_notice_acknowledged_at)
      values($1,$2,$3,$4,$5,safebus_private.hash_driver_device_credential($6),'android','personal','dell-qa','driver-location-byod-v1',now())`,[ids.device,run.tenantId,ids.driver,driver.id,randomUUID(),device]);
    await db.query(`insert into public.bus_tracking_sessions(id,tenant_id,driver_trip_id,driver_id,bus_id,bus_qr_credential_id,session_token_hash,device_id,expires_at)
      values($1,$2,$3,$4,$5,$6,safebus_private.hash_bus_tracking_token($7),$8,to_timestamp($9))`,[ids.session,run.tenantId,ids.trip,ids.driver,ids.bus,ids.qr,token,ids.device,expiresAt]);
    const {rows:[check]}=await db.query(`select
      (select count(*)::int from public.student_guardians where tenant_id=$1 and status='active') links,
      (select count(*)::int from public.student_bus_assignments where tenant_id=$1) assignments,
      (select count(*)::int from public.guardian_notification_outbox where tenant_id=$1) email,
      (select count(*)::int from public.push_notification_outbox where tenant_id=$1) push,
      (select count(*)::int from public.user_notification_category_preferences where profile_id=any($2::uuid[]) and (email_enabled or push_enabled)) preferences,
      (select count(*)::int from public.driver_trips where tenant_id=$1 and status='active') trips`,[run.tenantId,accounts.map(a=>a.id)]);
    if(check.links!==50||check.assignments!==50||check.email||check.push||check.preferences||check.trips!==1)
      throw Error('DELL_FIXTURE_INVARIANTS');
    const scope=parseIntegrationScope({runId:run.runId,tenantId:run.tenantId,driverId:driver.id,guardianIds,
      topic:'safebus:bus:'+sha256(ids.trip+':safebus:bus:v1'),trackingTokenSha256:sha256(token),deviceCredentialSha256:sha256(device),expiresAt});
    await db.query('commit');
    return {scope,trackingToken:token,deviceCredential:device,accounts,tripId:ids.trip};
  }catch(error){await db.query('rollback').catch(()=>{});throw error;}
}
export async function retireFixture(db,admin,run){
  const accounts=await findFixtureAccounts(db,run);
  const {rows}=await db.query('select id,name,type,status from public.tenants where id=$1',[run.tenantId]);
  if(rows.length&&(rows[0].name!==run.name||rows[0].type!=='demo'))throw Error('DELL_TENANT_SCOPE');
  if(rows.length){
    const {rows:[guard]}=await db.query(`select
      (select count(*)::int from public.profiles where tenant_id=$1 and not(id=any($2::uuid[]))) foreign_profiles,
      (select count(*)::int from public.profiles where id=any($2::uuid[]) and tenant_id is distinct from $1) foreign_tenants,
      (select count(*)::int from public.bus_tracking_sessions where tenant_id=$1) sessions,
      (select count(*)::int from public.buses where tenant_id=$1) buses,
      (select count(*)::int from public.driver_trips where tenant_id=$1) trips,
      (select count(*)::int from public.driver_tracking_devices where tenant_id=$1) devices,
      (select extract(epoch from expires_at)::bigint::text from public.bus_tracking_sessions where tenant_id=$1 limit 1) expiry`,
      [run.tenantId,accounts.map(a=>a.id)]);
    if(guard.foreign_profiles||guard.foreign_tenants||guard.sessions!==1||guard.buses!==1||guard.trips!==1||guard.devices!==1)throw Error('DELL_RETIRE_SCOPE');
    // Stop new gateway logins first, then retire only the run-owned records.
    await revokeRole(db,Number(guard.expiry));
    if(rows[0].status==='active'){
      await db.query('begin');
      try{
        await db.query("set local lock_timeout='2s'; set local statement_timeout='5s'");
        await db.query("update public.bus_tracking_sessions set status='revoked',ended_at=coalesce(ended_at,now()) where tenant_id=$1 and status<>'revoked'",[run.tenantId]);
        await db.query("update public.driver_tracking_devices set status='revoked',revoked_at=now() where tenant_id=$1 and status='active'",[run.tenantId]);
        await db.query("update public.bus_qr_credentials set status='revoked',revoked_at=now() where tenant_id=$1 and status='active'",[run.tenantId]);
        await db.query("update public.driver_trips set status='completed',ended_at=now() where tenant_id=$1 and status in ('active','paused')",[run.tenantId]);
        await db.query("update public.student_guardians set status='inactive',can_receive_notifications=false,notify_pickup=false,notify_dropoff=false where tenant_id=$1 and status='active'",[run.tenantId]);
        await db.query("update public.buses set status='inactive' where tenant_id=$1 and status='active'",[run.tenantId]);
        await db.query("update public.profiles set status='disabled' where tenant_id=$1 and id=any($2::uuid[])",[run.tenantId,accounts.map(a=>a.id)]);
        await db.query("update safebus_private.tenant_subscription_projections set status='canceled',canceled_at=now() where tenant_id=$1 and external_subscription_id=$2",[run.tenantId,'dell_qa_'+run.runId]);
        await db.query("update public.tenants set status='disabled' where id=$1 and name=$2 and type='demo'",[run.tenantId,run.name]);
        await db.query('commit');
      }catch(error){await db.query('rollback').catch(()=>{});throw error;}
    }else if(rows[0].status!=='disabled')throw Error('DELL_RETIRE_STATUS');
  }
  // Admin API bans exactly checked marker-owned Auth accounts, not all users.
  let failures=0;
  for(const a of accounts){
    try{const {error}=await admin.auth.admin.updateUserById(a.id,{ban_duration:'876000h'});if(error)failures++;}
    catch{failures++;}
  }
  if(failures)throw Error('DELL_AUTH_RETIRE');
  return {accountsRetired:accounts.length,tenantRetired:rows.length===1};
}
