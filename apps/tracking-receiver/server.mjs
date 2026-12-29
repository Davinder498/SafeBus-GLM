import {once} from 'node:events';
import {chmod, lstat, readFile} from 'node:fs/promises';
import {createClient} from '@supabase/supabase-js';
import pg from 'pg';
import {createReceiver} from './receiver.mjs';
import {receiverConfig} from './config.mjs';
import {receiverDatabaseRoleAllowed} from './database-role.mjs';
import {createPrivateGpsWriter} from './private-writer.mjs';
import {createSupabaseClaimsVerifier,createDirectBatchWriter} from '../../services/tracking-ingestion/direct-batch.mjs';

const writerSocket = '/run/safebus-ingress/writer.sock';
async function checkWriterSocket() {
  if (process.platform !== 'linux' || process.getuid?.() === 0)
    throw Error('Private GPS writer requires separate Linux identity');
  const dir = await lstat('/run/safebus-ingress');
  if (!dir.isDirectory() || dir.isSymbolicLink() || (dir.mode & 7))
    throw Error('Private writer directory not isolated');
  try { await lstat(writerSocket); }
  catch (error) { if (error?.code === 'ENOENT') return; throw error; }
  throw Error('Private writer socket already exists');
}

async function start() {
  let env = process.env;
  if (env.SAFEBUS_RECEIVER_PRIVATE_WRITER !== undefined) {
    if (env.SAFEBUS_RECEIVER_PRIVATE_WRITER !== '1' ||
        env.SAFEBUS_RECEIVER_TARGET !== 'hosted-capacity' ||
        env.SAFEBUS_RECEIVER_DATABASE_URL ||
        !env.CREDENTIALS_DIRECTORY?.startsWith('/')) throw Error('Private writer credential required');
    await checkWriterSocket();
    const dsn = (await readFile(env.CREDENTIALS_DIRECTORY+'/tracking-dsn','utf8')).trim();
    env = {...env, SAFEBUS_RECEIVER_DATABASE_URL: dsn};
  }
  const {url, key, port, connectionString, privateWriter} = receiverConfig(env);
  const ca = await readFile(process.env.SAFEBUS_RECEIVER_DATABASE_CA, 'utf8');
  const pool = new pg.Pool({connectionString, ssl:{ca,rejectUnauthorized:true},
    max:4, connectionTimeoutMillis:2000, application_name:'safebus-gps-receiver',
    ...(privateWriter ? {onConnect: async client => {
      if (!await receiverDatabaseRoleAllowed(client)) throw Error('Unexpected writer role');
    }} : {})});
  pool.on('error', () => console.error('Idle receiver database connection failed'));
  const {auth} = createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},
    global:{fetch:(input,init) => fetch(input,{...init,signal:AbortSignal.any(
      [AbortSignal.timeout(3000),init?.signal].filter(Boolean))})}});
  let receiver;
  let audit;
  try {
    if (!await receiverDatabaseRoleAllowed(pool)) {
      console.error('Receiver database role failed the startup privilege check');
      throw new Error('Unexpected database role');
    }
    receiver = privateWriter ? createPrivateGpsWriter({
      verify: createSupabaseClaimsVerifier({auth, issuer:url+'/auth/v1'}),
      write: createDirectBatchWriter({pool}),
    }) : createReceiver({pool,auth,issuer:url+'/auth/v1'});
    const listening = once(receiver.server,'listening');
    if (privateWriter) receiver.server.listen(writerSocket);
    else receiver.server.listen(port,'127.0.0.1');
    await listening;
    if (privateWriter) {
      await chmod(writerSocket,0o660);
      let checking = false;
      audit = setInterval(async () => {
        if (checking) return;
        checking = true;
        try {
          if (!await receiverDatabaseRoleAllowed(pool)) throw Error('Unexpected writer role');
        } catch {
          console.error('Private GPS writer privilege check failed');
          process.exit(1);
        } finally { checking = false; }
      },60000);
      audit.unref();
    }
    const stop = async () => {
      process.removeListener('SIGINT',stop);
      process.removeListener('SIGTERM',stop);
      clearInterval(audit);
      try { await receiver.close(); } finally { await pool.end(); }
    };
    process.once('SIGINT',stop);
    process.once('SIGTERM',stop);
  } catch (error) {
    clearInterval(audit);
    await receiver?.close().catch(() => {});
    await pool.end();
    throw error;
  }
}
start().catch(() => { console.error('Tracking receiver startup failed'); process.exitCode=1; });

