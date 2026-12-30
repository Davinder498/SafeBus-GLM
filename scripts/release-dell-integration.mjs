#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
const {createClient}=createRequire(new URL('../apps/web/package.json',import.meta.url))('@supabase/supabase-js');
import { assertReviewedCheckout, verifiedDatabaseClient } from './lib/security-workflow-evidence.mjs';
import { createEnvironmentBinding, assertEnvironmentIdentity } from './lib/environment-identity.mjs';
import { collectCheckRuns, verifyChecks } from './lib/engineering-artifact-release.mjs';
import { encryptBackupStream, fileDigest, publicBackupKey } from './lib/security-backup.mjs';
import { initializeGatewayConnection, initializeGatewaySession, gatewaySessionAllowed } from '../apps/tracking-fanout/database-role.mjs';
import { productionUrl, sha256 } from '../services/tracking-integration/scope.mjs';
import { fixtureRun, assertUnusedRole, assertUnusedRun, createFixtureAccounts, seedFixture,
  retireFixture, newPassword, gatewayDsn, enableRole } from './lib/dell-integration-release.mjs';

const directory='.safebus-release/dell-integration';
const env=process.env, mode=process.argv[2], sha=env.SAFEBUS_RELEASE_SHA;
const operation=env.SAFEBUS_DELL_OPERATION;
let db, auth, run, stage='context', armed=false;
try{
  if(process.argv.length!==3||!['checks','prepare','activate','retire','probe'].includes(mode)||
    !['activate','retire','probe'].includes(operation)||
    (mode!=='checks'&&mode!=='retire'&&mode!=='probe'&&operation!=='activate')||
    (mode==='probe'&&operation!=='probe')||
    (mode==='retire'&&operation!=='retire'&&!(operation==='activate'&&env.SAFEBUS_DELL_FAILURE_RETIRE==='1'))||
    env.GITHUB_WORKFLOW_REF!=='Davinder498/SafeBus-GLM/.github/workflows/release-dell-integration.yml@refs/heads/main'||
    env.GITHUB_REF!=='refs/heads/main'||env.GITHUB_EVENT_NAME!=='workflow_dispatch'||env.SAFEBUS_DEPLOY_ENV!=='production'||
    !/^[0-9a-f]{40}$/.test(sha??'')||sha!==env.GITHUB_SHA||!/^\d+$/.test(env.GITHUB_RUN_ID??'')||
    env.SAFEBUS_DELL_CONFIRM!==({activate:'ACTIVATE_DELL_QA',retire:'RETIRE_DELL_QA',probe:'PROBE_DELL_QA'}[operation]))throw Error('DELL_CONTEXT');
  run=fixtureRun(env.SAFEBUS_DELL_RUN_UUID);
  assertReviewedCheckout(sha);
  if(mode==='checks'){
    const gh=(path)=>JSON.parse(execFileSync('gh',['api',path],{encoding:'utf8',stdio:['ignore','pipe','pipe']}));
    if(gh('repos/Davinder498/SafeBus-GLM/git/ref/heads/main').object.sha!==sha)throw Error('DELL_MAIN_MOVED');
    verifyChecks(collectCheckRuns(page=>gh(`repos/Davinder498/SafeBus-GLM/commits/${sha}/check-runs?per_page=100&filter=latest&page=${page}`)),sha);
  }else if(mode==='probe'){
    // Protected, no-write session check only. Do not create an Auth user,
    // tenant, trip, credential or temporary gateway login. The privileged
    // connection stays inside the approved GitHub job, never on Dell.
    stage='probe-target';
    if(env.SUPABASE_URL!==productionUrl)throw Error('DELL_TARGET');
    const binding=createEnvironmentBinding({environment:'production',databaseUrl:env.SAFEBUS_DATABASE_URL,supabaseUrl:env.SUPABASE_URL});
    if(binding.projectRefHash!==sha256('ckrkfylsyihwouvesypm'))throw Error('DELL_TARGET');
    db=verifiedDatabaseClient(env.SAFEBUS_DATABASE_URL,env.SAFEBUS_DATABASE_CA_CERT,'safebus-dell-qa-session-probe');
    db.on('error',()=>{process.exitCode=1;});
    await db.connect();
    stage='probe-session';
    if(!await initializeGatewaySession(db))throw Error('DELL_SESSION_SETTINGS');
    await assertEnvironmentIdentity(db,binding);
    await assertUnusedRole(db);
    const {rows:[r]}=await db.query(`select
      exists(select 1 from public.tenants where id=$1 and name=$2 and type='demo' and status='disabled') retired,
      exists(select 1 from public.tenants where type='demo' and name like 'Internal QA - Dell integration %' and status='active') active`,
      [run.tenantId,run.name]);
    if(!r.retired||r.active)throw Error('DELL_RUN_NOT_RETIRED');
    stage='probe-listener';
    await db.query('listen safebus_tracking');
    await db.query('listen safebus_admin_tracking');
    await db.query('listen safebus_tracking_acl');
    const {rows:[channels]}=await db.query("select count(*)::int as total from pg_catalog.pg_listening_channels() as c(channel) where channel in ('safebus_tracking','safebus_admin_tracking','safebus_tracking_acl')");
    if(channels.total!==3)throw Error('DELL_LISTENER_CHANNELS');
    await db.query('unlisten *');
    if(!await gatewaySessionAllowed(db))throw Error('DELL_SESSION_SETTINGS');
    await assertUnusedRole(db);
    console.log('Read-only session and LISTEN probe: PASS. Gateway login remained disabled; no fixtures or credentials created.');
  }else{
    stage='target';
    if(env.SUPABASE_URL!==productionUrl||!env.SAFEBUS_DELL_SERVICE_ROLE_KEY||
      !env.SAFEBUS_DELL_PUBLISHABLE_KEY?.startsWith('sb_publishable_'))throw Error('DELL_REQUIRED_CONFIG');
    const binding=createEnvironmentBinding({environment:'production',databaseUrl:env.SAFEBUS_DATABASE_URL,supabaseUrl:env.SUPABASE_URL});
    if(binding.projectRefHash!==sha256('ckrkfylsyihwouvesypm'))throw Error('DELL_TARGET');
    db=verifiedDatabaseClient(env.SAFEBUS_DATABASE_URL,env.SAFEBUS_DATABASE_CA_CERT,'safebus-dell-qa-release');
    db.on('error',()=>{process.exitCode=1;});await db.connect();await assertEnvironmentIdentity(db,binding);
    auth=createClient(productionUrl,env.SAFEBUS_DELL_SERVICE_ROLE_KEY,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},
      global:{fetch:(input,options)=>fetch(input,{...options,redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(10000),options?.signal].filter(Boolean))})}});
    // Verify the privileged Auth API is reachable without logging any users.
    const {error}=await auth.auth.admin.listUsers({page:1,perPage:1});
    if(error)throw Error('DELL_AUTH_CONFIGURATION');
    if(mode==='prepare'){
      stage='recovery';
      publicBackupKey(env.SAFEBUS_BACKUP_PUBLIC_KEY);
      publicBackupKey(env.SAFEBUS_DELL_INTEGRATION_PUBLIC_KEY);
      await assertUnusedRun(db,run);await assertUnusedRole(db);
      const record={version:1,sha,workflowRun:env.GITHUB_RUN_ID,runId:run.runId,binding,
        priorFixture:'absent',priorGateway:'nologin, no connections, no config, unlimited connlimit',
        remedy:'Retire exact QA UUID; restore disabled fanout login; no other data changes',createdAt:Date.now()};
      await fs.mkdir(directory,{recursive:true,mode:0o700});
      const envelope=await encryptBackupStream(Readable.from([JSON.stringify(record)]),directory+'/recovery.enc',env.SAFEBUS_BACKUP_PUBLIC_KEY);
      await fs.writeFile(directory+'/recovery.json',JSON.stringify({record,envelope})+'\n',{flag:'wx',mode:0o600});
      console.log('Prepared encrypted scoped recovery and verified unused QA scope.');
    }else if(mode==='activate'){
      stage='recovery-check';
      const {record,envelope}=JSON.parse(await fs.readFile(directory+'/recovery.json','utf8'));
      if(record?.version!==1||record.sha!==sha||record.workflowRun!==env.GITHUB_RUN_ID||record.runId!==run.runId||
        JSON.stringify(record.binding)!==JSON.stringify(binding)||Date.now()-record.createdAt<0||Date.now()-record.createdAt>3600000||
        envelope.plaintextSha256!==sha256(JSON.stringify(record))||envelope.ciphertextSha256!==await fileDigest(directory+'/recovery.enc'))
        throw Error('DELL_RECOVERY');
      publicBackupKey(env.SAFEBUS_DELL_INTEGRATION_PUBLIC_KEY);
      await assertUnusedRun(db,run);await assertUnusedRole(db);
      await fs.writeFile(directory+'/armed.json',JSON.stringify({runId:run.runId,sha,workflowRun:env.GITHUB_RUN_ID})+'\n',{flag:'wx',mode:0o600});
      armed=true;
      stage='create-accounts';
      const accounts=await createFixtureAccounts(auth,run);
      const expiresAt=Math.floor(Date.now()/1000)+2700;
      stage='seed-transaction';
      const fixture=await seedFixture(db,run,accounts,expiresAt);
      const password=newPassword(), dsn=gatewayDsn(env.SAFEBUS_DATABASE_URL,password);
      stage='encrypted-delivery';
      const payload={version:1,sha,url:productionUrl,publishableKey:env.SAFEBUS_DELL_PUBLISHABLE_KEY,
        gatewayDsn:dsn,gatewayCa:env.SAFEBUS_DATABASE_CA_CERT,...fixture};
      const envelopeOut=await encryptBackupStream(Readable.from([JSON.stringify(payload)]),directory+'/dell.enc',env.SAFEBUS_DELL_INTEGRATION_PUBLIC_KEY);
      await fs.writeFile(directory+'/dell.envelope.json',JSON.stringify(envelopeOut)+'\n',{flag:'wx',mode:0o600});
      stage='verify-private-login';
      await enableRole(db,password,expiresAt);
      const probe=verifiedDatabaseClient(dsn,env.SAFEBUS_DATABASE_CA_CERT,'safebus-dell-qa-gateway-probe');
      try{
        await probe.connect();
        if(!await initializeGatewayConnection(probe))throw Error('DELL_GATEWAY_ROLE');
        // Verify the same notification channels a private runtime listener
        // will open. No notification payloads are read or logged here.
        await probe.query('listen safebus_tracking');
        await probe.query('listen safebus_admin_tracking');
        await probe.query('listen safebus_tracking_acl');
        await probe.query('unlisten *');
      }finally{await probe.end().catch(()=>{});}
      await fs.writeFile(directory+'/activation.json',JSON.stringify({version:1,sha,runId:run.runId,expiresAt,
        accounts:52,linkedGuardians:50,buses:1,gatewayVerified:true,recipientSha256:envelopeOut.recipientSha256})+'\n',{flag:'wx',mode:0o600});
      console.log('Protected QA fixture committed; gateway login verified. Encrypted credentials prepared; expiry 45 minutes.');
    }else{
      stage='retire';
      if(operation==='activate'){
        let marker;
        try{marker=JSON.parse(await fs.readFile(directory+'/armed.json','utf8'));}
        catch(error){if(error?.code==='ENOENT'){console.log('No fixture was armed by this workflow; nothing to retire.');await db.end();db=undefined;process.exit(0);}throw error;}
        if(marker.runId!==run.runId||marker.sha!==sha||marker.workflowRun!==env.GITHUB_RUN_ID)throw Error('DELL_RETIRE_MARKER');
      }
      const result=await retireFixture(db,auth,run);
      console.log(JSON.stringify({result:'RETIRED',...result}));
    }
  }
}catch(error){
  // Never print raw DB/Auth errors, SQL, passwords, credentials or fixture data.
  const code=typeof error?.message==='string'&&/^DELL_[A-Z_]+$/.test(error.message)?error.message:'DELL_RELEASE_FAILED';
  console.error('Dell integration stopped: '+stage+' '+code);
  if(armed&&db&&auth&&run){
    try{await retireFixture(db,auth,run);console.error('Run-owned fixture retired after failure.');}
    catch{console.error('Fixture retirement incomplete. Run protected RETIRE_DELL_QA for the same UUID immediately.');}
  }
  process.exitCode=1;
}finally{await db?.end().catch(()=>{});}
