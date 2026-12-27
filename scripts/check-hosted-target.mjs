import fs from 'node:fs/promises';
import { checkRecipient, recipientPem } from './lib/hosted-schema-transfer.mjs';
import { hostedTarget, pristineState } from './lib/hosted-schema-isolation.mjs';

let db;
try {
  checkRecipient(process.env.SAFEBUS_HOSTED_SCHEMA_UNSEAL_V1, await recipientPem());
  ({ client: db } = hostedTarget(
    process.env.SAFEBUS_HOSTED_DATABASE_URL,
    process.env.SAFEBUS_HOSTED_DATABASE_CA_CERT,
  ));
  await db.connect();
  const baseline = await pristineState(db);
  await fs.appendFile(process.env.GITHUB_OUTPUT, 'empty_baseline=' + baseline + '\n');
  console.log(
    'Pinned hosted target passed the TLS, empty catalog and delivery-hook checks. Provider isolation requires separate verification.',
  );
} catch {
  console.error(
    'Hosted preflight failed. Check target URL, approved CA, emptiness and provider hooks.',
  );
  process.exitCode = 1;
} finally {
  await db?.end().catch(() => {});
}
