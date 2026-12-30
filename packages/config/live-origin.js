export const DELL_TRACKING_ORIGIN = 'https://tracking.safebus.kids';
export function liveOrigin(mode, url, delivery) {
  // A reviewed production bundle sends session credentials to a fixed
  // first-party origin only. Neither previews nor arbitrary URLs opt in.
  if (mode !== 'production' || url !== 'https://ckrkfylsyihwouvesypm.supabase.co') return '';
  if (delivery === 'reviewed') return 'https://safebus.kids';
  if (delivery === 'reviewed-dell') return DELL_TRACKING_ORIGIN;
  return '';
}
