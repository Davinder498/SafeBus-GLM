import { createClient } from '@supabase/supabase-js';
import { lstat, chmod } from 'node:fs/promises';
import { once } from 'node:events';
import { createPrivateGpsWriter } from './private-writer.mjs';
import { createProductionApiWriter } from './production-api-writer.mjs';
import { createSupabaseClaimsVerifier } from '../../services/tracking-ingestion/direct-batch.mjs';
import { loadIntegrationScope, productionUrl } from '../../services/tracking-integration/scope.mjs';

let startupStage = 'configuration';
async function start() {
  const env=process.env;
  if (env.SAFEBUS_RECEIVER_API_INTEGRATION!=='1' || env.SAFEBUS_RECEIVER_TARGET!=='production' ||
      env.SAFEBUS_RECEIVER_SUPABASE_URL!==productionUrl || env.SAFEBUS_RECEIVER_PRIVATE_WRITER!==undefined ||
      !env.SAFEBUS_RECEIVER_PUBLISHABLE_KEY?.startsWith('sb_publishable_') ||
      Object.keys(env).some(name=>/DATABASE|^PG|SERVICE_ROLE|SUPABASE_SECRET/i.test(name)) ||
      process.platform!=='linux' || !process.getuid?.()) throw Error('Integration mode not authorized');
  startupStage='scope';
  const scope=await loadIntegrationScope(env.CREDENTIALS_DIRECTORY);
  startupStage='socket-directory';
  const dir='/run/safebus-ingress', path=dir+'/writer.sock';
  const stat=await lstat(dir);
  if (!stat.isDirectory() || (stat.mode&0o777)!==0o750 || stat.uid!==process.getuid())
    throw Error('Unsafe writer directory');
  try { await lstat(path); throw Error('Writer socket already exists'); }
  catch (error) { if (error?.code!=='ENOENT') throw error; }
  startupStage='auth-client';
  const key=env.SAFEBUS_RECEIVER_PUBLISHABLE_KEY;
  const {auth}=createClient(productionUrl,key,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},
    global:{fetch:(input,init)=>fetch(input,{...init,redirect:'error',signal:AbortSignal.any(
      [AbortSignal.timeout(3000),init?.signal].filter(Boolean))})}});
  const writer=createPrivateGpsWriter({verify:createSupabaseClaimsVerifier({auth,issuer:productionUrl+'/auth/v1'}),
    write:createProductionApiWriter({scope,key}),maxActive:1,forwardBearer:true});
  startupStage='socket-listen';
  process.umask(0o077);
  const listening=once(writer.server,'listening');
  try { writer.server.listen(path);await listening;await chmod(path,0o660); }
  catch (error) { await writer.close().catch(()=>{});throw error; }
  const expiry=setTimeout(()=>void stop(),Math.max(0,scope.expiresAt*1000-Date.now()));expiry.unref();
  async function stop(){clearTimeout(expiry);await writer.close();}
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
}
start().catch(()=>{console.error('Scoped GPS integration startup failed at '+startupStage);process.exitCode=1;});
