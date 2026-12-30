#!/usr/bin/env node
// Protected login lease for the real Dell gateway. No tenant, user, trip,
// tracking data, database grant or Auth service-role change.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { Readable } from 'node:stream';
import { assertReviewedCheckout, verifiedDatabaseClient } from './lib/security-workflow-evidence.mjs';
import { createEnvironmentBinding, assertEnvironmentIdentity } from './lib/environment-identity.mjs';
import { collectCheckRuns, verifyChecks } from './lib/engineering-artifact-release.mjs';
import { encryptBackupStream, fileDigest, publicBackupKey } from './lib/security-backup.mjs';
import { initializeGatewayConnection } from '../apps/tracking-fanout/database-role.mjs';
import { productionUrl, sha256 } from '../services/tracking-integration/scope.mjs';
import { assertUnusedRole, newPassword, gatewayDsn, scramVerifier, revokeRole } from './lib/dell-integration-release.mjs';

const directory='.safebus-release/dell-operational';
const env=process.env, mode=process.argv[2], sha=env.SAFEBUS_RELEASE_SHA;
const operation=env.SAFEBUS_DELL_OPERATION;
let db, expiry, armed=false, stage='context';
const validExpiry = n => Number.isSafeInteger(n) && n > 1700000000 && n*1000 <= Date.now()+30*86400000;
async function assertNoActiveQA(db) {
  const {rows:[r]}=await db.query("select exists(select 1 from public.tenants where type='demo' and name like 'Internal QA - Dell integration %' and status='active') active");
  if(r.active) throw Error('DELL_QA_STILL_ACTIVE');
}
async function readPlan(binding){
  const {record,envelope}=JSON.parse(await fs.readFile(directory+'/recovery.json','utf8'));
  if(record?.version!==1||record.sha!==sha||record.workflowRun!==env.GITHUB_RUN_ID||
    JSON.stringify(record.binding)!==JSON.stringify(binding)||Date.now()-record.createdAt<0||
    Date.now()-record.createdAt>3600000||!validExpiry(record.expiresAt)||record.expiresAt*1000<=Date.now()||
    envelope.plaintextSha256!==sha256(JSON.stringify(record))||
    envelope.ciphertextSha256!==await fileDigest(directory+'/recovery.enc'))throw Error('DELL_RECOVERY');
  return record;
}
try{
  if(process.argv.length!==3||!['checks','prepare','activate','retire'].includes(mode)||
    !['activate','retire'].includes(operation)||
    (mode!=='checks'&&mode!=='retire'&&operation!=='activate')||
    (mode==='retire'&&operation!=='retire'&&!(operation==='activate'&&env.SAFEBUS_DELL_FAILURE_RETIRE==='1'))||
    env.GITHUB_WORKFLOW_REF!=='Davinder498/SafeBus-GLM/.github/workflows/release-dell-operational.yml@refs/heads/main'||
    env.GITHUB_REF!=='refs/heads/main'||env.GITHUB_EVENT_NAME!=='workflow_dispatch'||env.SAFEBUS_DEPLOY_ENV!=='production'||
    !/^[0-9a-f]{40}$/.test(sha??'')||sha!==env.GITHUB_SHA||!/^\d+$/.test(env.GITHUB_RUN_ID??'')||
    env.SAFEBUS_DELL_CONFIRM!==({activate:'ACTIVATE_DELL_LIVE',retire:'RETIRE_DELL_LIVE'}[operation]))throw Error('DELL_CONTEXT');
  assertReviewedCheckout(sha);
  if(mode==='checks'){
    const gh=(path)=>JSON.parse(execFileSync('gh',['api',path],{encoding:'utf8',stdio:['ignore','pipe','pipe']}));
    if(gh('repos/Davinder498/SafeBus-GLM/git/ref/heads/main').object.sha!==sha)throw Error('DELL_MAIN_MOVED');
    verifyChecks(collectCheckRuns(page=>gh(`repos/Davinder498/SafeBus-GLM/commits/${sha}/check-runs?per_page=100&filter=latest&page=${page}`)),sha);
  } else {
    stage='target';
    if(env.SUPABASE_URL!==productionUrl)throw Error('DELL_TARGET');
    const binding=createEnvironmentBinding({environment:'production',databaseUrl:env.SAFEBUS_DATABASE_URL,supabaseUrl:env.SUPABASE_URL});
    if(binding.projectRefHash!==sha256('ckrkfylsyihwouvesypm'))throw Error('DELL_TARGET');
    db=verifiedDatabaseClient(env.SAFEBUS_DATABASE_URL,env.SAFEBUS_DATABASE_CA_CERT,'safebus-dell-live-release');
    db.on('error',()=>{process.exitCode=1;});
    await db.connect();await assertEnvironmentIdentity(db,binding);
    await assertNoActiveQA(db);
    if(mode==='prepare'){
      stage='recovery';
      await assertUnusedRole(db);
      publicBackupKey(env.SAFEBUS_BACKUP_PUBLIC_KEY);publicBackupKey(env.SAFEBUS_DELL_INTEGRATION_PUBLIC_KEY);
      if(!env.SAFEBUS_DELL_PUBLISHABLE_KEY?.startsWith('sb_publishable_'))throw Error('DELL_REQUIRED_CONFIG');
      const record={version:1,sha,workflowRun:env.GITHUB_RUN_ID,binding,
        priorGateway:'nologin, no connections, no config, unlimited connlimit',
        expiresAt:Math.floor(Date.now()/1000)+30*86400-60,
        remedy:'Restore disabled fanout login using exact expiry; no tenant or data changes',createdAt:Date.now()};
      await fs.mkdir(directory,{recursive:true,mode:0o700});
      const envelope=await encryptBackupStream(Readable.from([JSON.stringify(record)]),directory+'/recovery.enc',env.SAFEBUS_BACKUP_PUBLIC_KEY);
      await fs.writeFile(directory+'/recovery.json',JSON.stringify({record,envelope})+'\n',{flag:'wx',mode:0o600});
      console.log('Prepared encrypted gateway-login recovery; no fixtures or production writes.');
    }else if(mode==='activate'){
      stage='recovery-check';
      const record=await readPlan(binding);expiry=record.expiresAt;
      await assertUnusedRole(db);
      publicBackupKey(env.SAFEBUS_DELL_INTEGRATION_PUBLIC_KEY);
      if(!env.SAFEBUS_DELL_PUBLISHABLE_KEY?.startsWith('sb_publishable_'))throw Error('DELL_REQUIRED_CONFIG');
      const password=newPassword(),dsn=gatewayDsn(env.SAFEBUS_DATABASE_URL,password);
      const payload={version:1,sha,url:productionUrl,publishableKey:env.SAFEBUS_DELL_PUBLISHABLE_KEY,
        gatewayDsn:dsn,gatewayCa:env.SAFEBUS_DATABASE_CA_CERT,expiresAt:expiry};
      const envelope=await encryptBackupStream(Readable.from([JSON.stringify(payload)]),directory+'/dell.enc',env.SAFEBUS_DELL_INTEGRATION_PUBLIC_KEY);
      await fs.writeFile(directory+'/dell.envelope.json',JSON.stringify(envelope)+'\n',{flag:'wx',mode:0o600});
      await fs.writeFile(directory+'/armed.json',JSON.stringify({sha,workflowRun:env.GITHUB_RUN_ID,expiresAt:expiry})+'\n',{flag:'wx',mode:0o600});
      armed=true;stage='enable-restricted-login';
      // Exclusive generated fixed-format values; grants and role restrictions stay unchanged.
      await db.query(`alter role safebus_tracking_fanout login connection limit 4 password '${scramVerifier(password)}' valid until '${new Date(expiry*1000).toISOString()}'`);
      stage='verify-private-login';
      const probe=verifiedDatabaseClient(dsn,env.SAFEBUS_DATABASE_CA_CERT,'safebus-dell-live-connection');
      try{
        await probe.connect();
        if(!await initializeGatewayConnection(probe))throw Error('DELL_GATEWAY_ROLE');
        await probe.query('listen safebus_tracking');
        await probe.query('listen safebus_admin_tracking');
        await probe.query('listen safebus_tracking_acl');
        await probe.query('unlisten *');
      }finally{await probe.end().catch(()=>{});}
      await fs.writeFile(directory+'/activation.json',JSON.stringify({version:1,sha,expiresAt:expiry,gatewayVerified:true,
        recipientSha256:envelope.recipientSha256})+'\n',{flag:'wx',mode:0o600});
      console.log('Restricted gateway login provisioned. No fixture or customer data changed. Lease expires '+new Date(expiry*1000).toISOString());
    }else{
      stage='retire';
      if(operation==='activate'){
        let marker;
        try{marker=JSON.parse(await fs.readFile(directory+'/armed.json','utf8'));}
        catch(error){if(error?.code==='ENOENT'){console.log('No live login armed.');await db.end();db=undefined;process.exit(0);}throw error;}
        if(marker.sha!==sha||marker.workflowRun!==env.GITHUB_RUN_ID)throw Error('DELL_RETIRE_MARKER');
        expiry=marker.expiresAt;
      } else {
        if(!/^\d{10}$/.test(env.SAFEBUS_DELL_EXPIRY??''))throw Error('DELL_ROLE_EXPIRY');
        expiry=Number(env.SAFEBUS_DELL_EXPIRY);
      }
      if(!validExpiry(expiry))throw Error('DELL_ROLE_EXPIRY');
      await revokeRole(db,expiry);
      console.log('Dell live login retired; no grants or data changed.');
    }
  }
}catch(error){
  const code=typeof error?.message==='string'&&/^DELL_[A-Z_]+$/.test(error.message)?error.message:'DELL_RELEASE_FAILED';
  console.error('Dell live release stopped: '+stage+' '+code);
  if(armed&&db){
    try{await revokeRole(db,expiry);console.error('Exact live lease retired after failure.');}
    catch{console.error('Login retirement incomplete. Run protected RETIRE_DELL_LIVE for expiry '+expiry+'.');}
  }
  process.exitCode=1;
}finally{await db?.end().catch(()=>{});}
