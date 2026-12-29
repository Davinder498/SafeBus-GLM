import { readFile } from 'node:fs/promises';
import { sha256 } from './migrations.mjs';

const path = 'supabase/migrations/pending/20261229090000_open_tracking_topic.sql';
const digest = 'a228352357c0d1c3616ca80f3ce1ffd5a2b79b394e50a54f979c6b92dda2d2e7';
const definition =
  "CREATE INDEX live_open_tracking_topic ON public.driver_trips USING btree ((('safebus:bus:'::text || safebus_private.live_trip_key(id)))) WHERE (status = ANY (ARRAY['active'::text, 'paused'::text]))";
const remove = 'drop index public.live_open_tracking_topic';

export async function topicIndexSql() {
  const sql = (await readFile(path, 'utf8')).replaceAll('\r\n', '\n');
  if (sha256(sql) !== digest) throw Error('TOPIC_INDEX_SQL_DRIFT');
  return sql;
}

export async function checkTopicIndex(client, expected) {
  const { rows } = await client.query(
    `select
    to_regclass('public.live_open_tracking_topic') is null as absent,
    exists(select from pg_catalog.pg_index i
      where i.indexrelid=to_regclass('public.live_open_tracking_topic')
        and i.indisready and i.indisvalid and pg_get_indexdef(i.indexrelid)=$1) as matches`,
    [definition],
  );
  if (rows[0]?.[expected ? 'matches' : 'absent'] !== true) throw Error('TOPIC_INDEX_DRIFT');
}

// The inverse of this index-only release needs no table data or function replay.
// A failed rehearsal cannot commit. Never drop an object on name alone.
export async function changeTopicIndex(client, mode) {
  if (!['install', 'restore'].includes(mode)) throw Error('TOPIC_INDEX_MODE');
  const install = await topicIndexSql();
  const add = mode === 'install';
  await client.query('begin');
  try {
    await client.query(
      "set local lock_timeout='350ms'; set local statement_timeout='4s'; set local idle_in_transaction_session_timeout='4s'; set local transaction_timeout='12s'",
    );
    const lock = await client.query(
      "select pg_try_advisory_xact_lock(hashtextextended('safebus-schema-deploy',0)) as ok",
    );
    if (lock.rows[0]?.ok !== true) throw Error('TOPIC_INDEX_BUSY');
    await client.query('lock table public.driver_trips in share row exclusive mode nowait');
    const idle = await client.query(
      "select not exists(select from public.driver_trips where status in ('active','paused')) as ok",
    );
    if (idle.rows[0]?.ok !== true) throw Error('TOPIC_INDEX_ACTIVE_TRIPS');
    await checkTopicIndex(client, !add);
    await client.query(add ? install : remove);
    await checkTopicIndex(client, add);
    await client.query('savepoint reverse_index');
    await client.query(add ? remove : install);
    await checkTopicIndex(client, !add);
    await client.query('rollback to savepoint reverse_index');
    await checkTopicIndex(client, add);
  } catch (error) {
    await client.query('rollback');
    throw error;
  }
  if ((await client.query('commit')).command !== 'COMMIT')
    throw Error('TOPIC_INDEX_COMMIT_UNKNOWN');
}
