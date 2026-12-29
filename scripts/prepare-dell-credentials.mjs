// Run only on the Ubuntu host, never in a public relay or container.
// Decrypt with the private key created on Dell; neither key nor credentials
// are printed. The destination must be a new directory on the Linux FS.
import fs from 'node:fs/promises';
import path from 'node:path';
import { decryptBackupFile } from './lib/security-backup.mjs';
import { parseIntegrationScope, productionUrl, sha256 } from '../services/tracking-integration/scope.mjs';
const [artifact,keyFile,destination]=process.argv.slice(2);
let created=false;
try{
  if(process.argv.length!==5||process.platform!=='linux'||process.getuid?.()===0||
     !path.isAbsolute(destination)||destination.startsWith('/mnt/'))throw Error('DELL_HOST_PATH');
  const keyInfo=await fs.lstat(keyFile);
  if(!keyInfo.isFile()||keyInfo.uid!==process.getuid()||(keyInfo.mode&0o077))throw Error('DELL_PRIVATE_KEY');
  process.umask(0o077);
  await fs.mkdir(destination,{mode:0o700});created=true;
  const envelope=JSON.parse(await fs.readFile(path.join(artifact,'dell.envelope.json'),'utf8'));
  const receipt=JSON.parse(await fs.readFile(path.join(artifact,'activation.json'),'utf8'));
  const raw=path.join(destination,'payload.json');
  await decryptBackupFile(path.join(artifact,'dell.enc'),raw,envelope,await fs.readFile(keyFile,'utf8'));
  const value=JSON.parse(await fs.readFile(raw,'utf8'));
  const scope=parseIntegrationScope(value.scope);
  const dsn=new URL(value.gatewayDsn);
  if(value.version!==1||value.url!==productionUrl||!value.publishableKey?.startsWith('sb_publishable_')||
    !value.gatewayCa?.includes('-----BEGIN CERTIFICATE-----')||receipt?.gatewayVerified!==true||
    !(/^[0-9a-f]{40}$/).test(value.sha)||receipt.sha!==value.sha||receipt.runId!==scope.runId||receipt.expiresAt!==scope.expiresAt||
    receipt.recipientSha256!==envelope.recipientSha256||scope.guardianIds.length!==50||
    !['safebus_tracking_fanout','safebus_tracking_fanout.ckrkfylsyihwouvesypm'].includes(dsn.username)||
    !dsn.password||!Array.isArray(value.accounts)||value.accounts.length!==52||
    value.accounts[0]?.id!==scope.driverId||!scope.guardianIds.every((id,i)=>id===value.accounts[i+1]?.id)||
    sha256(value.trackingToken)!==scope.trackingTokenSha256||sha256(value.deviceCredential)!==scope.deviceCredentialSha256)
    throw Error('DELL_CREDENTIAL_PACKAGE');
  async function write(name,content){await fs.writeFile(path.join(destination,name),content,{flag:'wx',mode:0o400});}
  await write('production-integration-scope.json',JSON.stringify(scope)+'\n');
  await write('release-sha',value.sha+'\n');
  await write('tracking-dsn',value.gatewayDsn+'\n');
  await write('database-ca.pem',value.gatewayCa+'\n');
  await write('publishable-key',value.publishableKey+'\n');
  await write('client-fixture.json',JSON.stringify({scope,accounts:value.accounts,trackingToken:value.trackingToken,
    deviceCredential:value.deviceCredential,tripId:value.tripId,url:value.url,publishableKey:value.publishableKey})+'\n');
  await fs.unlink(raw);
  console.log('Encrypted integration credentials verified and split into private files. No keys printed.');
}catch{
  if(created)await fs.rm(destination,{recursive:true,force:true}).catch(()=>{});
  console.error('Dell credential preparation failed; verify artifact, key, expiry and destination.');process.exitCode=1;
}
