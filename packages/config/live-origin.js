export function liveOrigin(mode, url, delivery) {
  // A reviewed production bundle sends session credentials to this origin only.
  return mode === 'production' &&
    delivery === 'reviewed' &&
    url === 'https://ckrkfylsyihwouvesypm.supabase.co'
    ? 'https://safebus.kids'
    : '';
}
