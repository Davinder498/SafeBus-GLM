// Used only by the isolated pinned-image protocol regression, never deployed.
import { createServer } from 'node:http';
import { createDirectGuardianProxy } from './direct-connect.mjs';

const topic = 'safebus:bus:' + 'a'.repeat(64);
let allowed = true;
const handler = createDirectGuardianProxy({
  proxyKey: 'e'.repeat(64),
  verify: async jwt => jwt === 'fixture.jwt.signature' ? {
    sub: '11111111-1111-4111-8111-111111111111',
    session_id: '22222222-2222-4222-8222-222222222222',
    role: 'authenticated', aal: 'aal1', exp: Math.floor(Date.now() / 1000) + 600,
  } : null,
  authorize: async (requested, claims) => allowed && requested === topic &&
    claims.sub === '11111111-1111-4111-8111-111111111111' ? {
    topic, scope: '33333333-3333-4333-8333-333333333333',
    epoch: 'c'.repeat(32), until: null,
  } : null,
});
createServer({ requestTimeout: 5000, headersTimeout: 3000 }, (req, res) => {
  if (req.method === 'POST' && req.url === '/fixture/revoke') {
    allowed = false;
    res.writeHead(204);
    return res.end();
  }
  return handler(req, res);
}).listen(9000, '0.0.0.0');
