import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';

export const productionUrl = 'https://ckrkfylsyihwouvesypm.supabase.co';
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const topic = /^safebus:bus:[0-9a-f]{64}$/;
const keys = ['runId','tenantId','driverId','guardianIds','topic','trackingTokenSha256',
  'deviceCredentialSha256','expiresAt'];
export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const scopeActive = (scope, now = Date.now()) => scope.expiresAt * 1000 > now;
export function parseIntegrationScope(value, now = Date.now()) {
  if (!value || Array.isArray(value) || typeof value !== 'object' ||
      Object.keys(value).length !== keys.length || keys.some(k => !Object.hasOwn(value,k)) ||
      ![value.runId,value.tenantId,value.driverId].every(v => typeof v === 'string' && uuid.test(v)) ||
      typeof value.topic !== 'string' || !topic.test(value.topic) ||
      ![value.trackingTokenSha256,value.deviceCredentialSha256].every(v => typeof v === 'string' && digest.test(v)) ||
      !Array.isArray(value.guardianIds) || value.guardianIds.length < 1 || value.guardianIds.length > 50 ||
      value.guardianIds.some(v => typeof v !== 'string' || !uuid.test(v) || v === value.driverId) ||
      new Set(value.guardianIds).size !== value.guardianIds.length ||
      !Number.isSafeInteger(value.expiresAt) || !scopeActive(value,now) ||
      value.expiresAt * 1000 > now + 60 * 60 * 1000) throw Error('Invalid integration scope');
  return Object.freeze({...value, guardianIds:Object.freeze([...value.guardianIds])});
}
// The gateway and writer receive separate copies from the protected release.
// Reject symlinks, shared/writable files and oversized/untrusted manifests.
export async function loadIntegrationScope(directory) {
  if (typeof directory !== 'string' || !directory.startsWith('/')) throw Error('Private scope required');
  const file = await open(directory+'/production-integration-scope.json',constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 8192 || (stat.mode & 0o277) ||
        (stat.uid !== 0 && stat.uid !== process.getuid?.())) throw Error('Unsafe integration scope');
    return parseIntegrationScope(JSON.parse(await file.readFile('utf8')));
  } finally { await file.close(); }
}
