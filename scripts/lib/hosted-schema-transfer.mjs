import { loadModule, parseSync } from 'libpg-query';
import {
  createPublicKey,
  createPrivateKey,
  privateDecrypt,
  constants,
  createDecipheriv,
} from 'node:crypto';
import { Readable } from 'node:stream';
import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from './migrations.mjs';
import { encryptBackupStream, publicBackupKey } from './security-backup.mjs';
import { SOURCE_REF, HOSTED_REF, SOURCE_FINGERPRINT, appCatalog } from './capacity-bootstrap.mjs';

export const bundleName = 'hosted-schema.sealed';
const maximumPayload = 55_000_000;
const nonSecretKey = new URL('../../config/hosted-schema-recipient.pem', import.meta.url);

export function transferScope(env) {
  const {
    GITHUB_SHA: revision,
    GITHUB_RUN_ID: run,
    GITHUB_RUN_ATTEMPT: attempt,
    GITHUB_REPOSITORY: repository,
    GITHUB_WORKFLOW_REF: workflow,
    GITHUB_REF: ref,
    GITHUB_EVENT_NAME: event,
    SAFEBUS_RELEASE_SHA: requested,
    SAFEBUS_CAPACITY_MODE: mode,
    SAFEBUS_CAPACITY_CONFIRM: confirmation,
  } = env;
  if (
    typeof revision !== 'string' ||
    !/^[0-9a-f]{40}$/.test(revision) ||
    requested !== revision ||
    !/^\d{1,20}$/.test(run) ||
    !/^\d{1,5}$/.test(attempt) ||
    event !== 'workflow_dispatch' ||
    ref !== 'refs/heads/main' ||
    !['rehearse', 'install'].includes(mode) ||
    confirmation !== 'PREPARE_HOSTED_SCHEMA_ONLY' ||
    repository !== 'Davinder498/SafeBus-GLM' ||
    workflow !== repository + '/.github/workflows/prepare-capacity-target.yml@' + ref
  )
    throw Error('REVIEWED_REHEARSAL_REQUIRED');
  return {
    version: 1,
    repository,
    revision,
    run,
    attempt,
    mode,
    source: SOURCE_REF,
    target: HOSTED_REF,
    fingerprint: SOURCE_FINGERPRINT,
  };
}

export async function recipientPem() {
  return (await fs.readFile(nonSecretKey, 'utf8')).replaceAll('\r', '');
}

export function checkRecipient(privateKey, publicKey) {
  const provided = createPublicKey(createPrivateKey(privateKey)).export({
    type: 'spki',
    format: 'der',
  });
  const pinned = publicBackupKey(publicKey).export({ type: 'spki', format: 'der' });
  if (!provided.equals(pinned)) throw Error('HOSTED_RECIPIENT_MISMATCH');
}

// PostgreSQL 17 grammar, loaded before either database job opens a connection.
await loadModule();
const dumpDDL = new Set([
  'CreateSchemaStmt',
  'CreateEnumStmt',
  'CreateDomainStmt',
  'CreateStmt',
  'CreateSeqStmt',
  'AlterSeqStmt',
  'CreateFunctionStmt',
  'ViewStmt',
  'CreateTrigStmt',
  'CreatePolicyStmt',
  'AlterTableStmt',
  'IndexStmt',
  'GrantStmt',
  'AlterDefaultPrivilegesStmt',
  'CompositeTypeStmt',
  'RuleStmt',
]);
const dumpSettings = new Set([
  'client_encoding',
  'standard_conforming_strings',
  'check_function_bodies',
  'xmloption',
  'client_min_messages',
  'row_security',
  'default_tablespace',
  'default_table_access_method',
  'default_with_oids',
]);

export function checkSchema(sql) {
  if (
    typeof sql !== 'string' ||
    sql.length < 1000 ||
    sql.length > 20_000_000 ||
    sql.includes('\0') ||
    /https?:\/\/(?!\[|\(localhost\||['"])|postgres(?:ql)?:\/\/|sb_secret_|-----BEGIN [^\n]+PRIVATE KEY-----|\beyJ[\w-]+\.eyJ[\w-]+\.[\w-]+|\b(?:password|api[_-]?key)\s*[:=]\s*['"][^'"]{12,}/i.test(
      sql,
    )
  )
    throw Error('REVIEW_DELIVERY_OR_CREDENTIALS');
  // The only top-level SELECT emitted by pg_dump is its fixed search_path
  // setup. A PostgreSQL parse tree keeps comments, strings, and function bodies
  // separate from real transaction commands even on the same line.
  let statements;
  try {
    statements = parseSync(sql).stmts;
  } catch {
    throw Error('UNSAFE_SCHEMA_SCOPE');
  }
  const bytes = Buffer.from(sql);
  const seen = new Set();
  for (const { stmt, stmt_location: start = 0, stmt_len: length } of statements) {
    const kind = Object.keys(stmt)[0];
    if (dumpDDL.has(kind)) {
      seen.add(kind);
      continue;
    }
    if (kind === 'VariableSetStmt' && dumpSettings.has(stmt.VariableSetStmt.name)) continue;
    if (
      kind === 'SelectStmt' &&
      length &&
      bytes.toString('utf8', start, start + length).trim() ===
        "SELECT pg_catalog.set_config('search_path', '', false)"
    )
      continue;
    throw Error('UNSAFE_SCHEMA_SCOPE');
  }
  if (!seen.has('CreateStmt') || !seen.has('CreateFunctionStmt')) throw Error('INCOMPLETE_SCHEMA');
}

// The only cross-job file is an authenticated ciphertext. Its exact digest
// travels by the protected export job output, not inside the downloaded file.
export async function sealSnapshot({ directory, recipient, scope, catalog, sql }) {
  checkSchema(sql);
  const definitions = appCatalog(catalog);
  if (
    definitions.eventTriggers.length ||
    definitions.triggers.some((row) => /supabase_functions[.]http_request/i.test(row.definition))
  )
    throw Error('SOURCE_EXTERNAL_TRIGGER');
  const body = Buffer.from(JSON.stringify({ scope, sql, catalog: definitions }));
  const encrypted = path.join(directory, 'schema.enc');
  try {
    if (body.length > maximumPayload) throw Error('SCHEMA_SIZE_LIMIT');
    const envelope = await encryptBackupStream(Readable.from([body]), encrypted, recipient);
    const ciphertext = await fs.readFile(encrypted);
    const blob = Buffer.from(
      JSON.stringify({ envelope, ciphertext: ciphertext.toString('base64') }),
    );
    await fs.writeFile(path.join(directory, bundleName), blob, { flag: 'wx', mode: 0o600 });
    return sha256(blob);
  } finally {
    body.fill(0);
    await fs.rm(encrypted, { force: true });
  }
}

export function unsealSnapshot({ blob, expectedDigest, privateKey, recipient, scope }) {
  if (
    !Buffer.isBuffer(blob) ||
    blob.length > 76_000_000 ||
    !/^[0-9a-f]{64}$/.test(expectedDigest ?? '') ||
    sha256(blob) !== expectedDigest
  )
    throw Error('UNTRUSTED_SCHEMA_ARTIFACT');
  checkRecipient(privateKey, recipient);
  const { envelope, ciphertext } = JSON.parse(blob.toString('utf8'));
  const bytes = Buffer.from(ciphertext, 'base64');
  if (
    envelope?.format !== 1 ||
    envelope.recipientSha256 !==
      sha256(publicBackupKey(recipient).export({ type: 'spki', format: 'pem' })) ||
    envelope.algorithm !== 'RSA-OAEP-SHA256/AES-256-GCM' ||
    envelope.ciphertextSha256 !== sha256(bytes) ||
    Buffer.from(envelope.authTag, 'base64').length !== 16 ||
    Buffer.from(envelope.iv, 'base64').length !== 12 ||
    bytes.length > maximumPayload
  )
    throw Error('INVALID_SCHEMA_ENVELOPE');
  const key = privateDecrypt(
    { key: privateKey, oaepHash: 'sha256', padding: constants.RSA_PKCS1_OAEP_PADDING },
    Buffer.from(envelope.wrappedKey, 'base64'),
  );
  let clear;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(envelope.authTag, 'base64'));
    clear = decipher.update(bytes);
    const tail = decipher.final();
    if (
      tail.length ||
      clear.length !== envelope.plaintextBytes ||
      sha256(clear) !== envelope.plaintextSha256
    )
      throw Error('SCHEMA_SIZE_OR_DIGEST');
    const payload = JSON.parse(clear.toString('utf8'));
    if (JSON.stringify(payload.scope) !== JSON.stringify(scope)) throw Error('SCHEMA_RUN_MISMATCH');
    checkSchema(payload.sql);
    return { sql: payload.sql, catalog: appCatalog(payload.catalog) };
  } finally {
    key.fill(0);
    clear?.fill(0);
  }
}
