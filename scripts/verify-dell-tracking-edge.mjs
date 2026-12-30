// Release readiness gate, not a capacity or synthetic fixture test.
const response = await fetch('https://tracking.safebus.kids/tracking/healthz', {
  redirect:'error', cache:'no-store', signal:AbortSignal.timeout(10000),
});
if (!response.ok || !(response.headers.get('Content-Type') ?? '').startsWith('application/json') ||
    (await response.json()).ready !== true) throw Error('Reviewed Dell tracking edge not ready');
console.log('Reviewed Dell edge available; private notification connection and broker ready.');
