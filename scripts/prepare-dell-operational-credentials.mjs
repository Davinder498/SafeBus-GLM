// Run only on the Ubuntu host, never in a public relay or container.
// Decrypt with the private key created on Dell; neither key nor credentials
// are printed. The destination must be a new directory on the Linux FS.
import fs from 'node:fs/promises';
import path from 'node:path';
import { decryptBackupFile } from './lib/security-backup.mjs';
import { readDellPrivateKey } from './lib/dell-private-key.mjs';
import { productionUrl } from '../services/tracking-integration/scope.mjs';
import { fanoutConfig } from '../apps/tracking-fanout/config.mjs';
const [artifact,keyFile,destination]=process.argv.slice(2);
let created=false;
try{
  if(process.argv.length!==5||process.platform!=='linux'||process.getuid?.()===0||
     !path.isAbsolute(destination)||destination.startsWith('/mnt/'))throw Error('DELL_HOST_PATH');
  const privateKey=await readDellPrivateKey(keyFile);
  process.umask(0o077);
  await fs.mkdir(destination,{mode:0o700});created=true;
  const envelope=JSON.parse(await fs.readFile(path.join(artifact,'dell.envelope.json'),'utf8'));
  const receipt=JSON.parse(await fs.readFile(path.join(artifact,'activation.json'),'utf8'));
  const raw=path.join(destination,'payload.json');
  await decryptBackupFile(path.join(artifact,'dell.enc'),raw,envelope,privateKey);
  const value=JSON.parse(await fs.readFile(raw,'utf8'));
  if(value.version!==1||value.url!==productionUrl||!value.gatewayCa?.includes('-----BEGIN CERTIFICATE-----')||
    receipt?.version!==1||receipt.gatewayVerified!==true||!(/^[0-9a-f]{40}$/).test(value.sha)||
    receipt.sha!==value.sha||receipt.expiresAt!==value.expiresAt||
    !Number.isSafeInteger(value.expiresAt)||value.expiresAt*1000<=Date.now()||
    value.expiresAt*1000>Date.now()+30*86400000||
    receipt.recipientSha256!==envelope.recipientSha256)throw Error('DELL_CREDENTIAL_PACKAGE');
  fanoutConfig({SAFEBUS_FANOUT_TARGET:'production',SAFEBUS_FANOUT_SUPABASE_URL:value.url,
    SAFEBUS_FANOUT_PUBLISHABLE_KEY:value.publishableKey,SAFEBUS_FANOUT_DATABASE_URL:value.gatewayDsn});
  async function write(name,content){await fs.writeFile(path.join(destination,name),content,{flag:'wx',mode:0o400});}
  await write('release-sha',value.sha+'\n');
  await write('tracking-dsn',value.gatewayDsn+'\n');
  await write('database-ca.pem',value.gatewayCa+'\n');
  await write('publishable-key',value.publishableKey+'\n');
  await write('tracking-expiry',String(value.expiresAt)+'\n');
  await fs.unlink(raw);
  console.log('Encrypted live credentials prepared; lease expiry '+value.expiresAt+'. No keys printed.');
}catch{
  if(created)await fs.rm(destination,{recursive:true,force:true}).catch(()=>{});
  console.error('Dell live credential preparation failed; verify artifact, key, expiry and destination.');process.exitCode=1;
}
