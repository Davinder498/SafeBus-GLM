import { supabase, supabaseConfigError } from '@/lib/supabase';
import { TRACKING_FANOUT_ENABLED } from '@/lib/trackingFanout';
import type {
  AdminLiveTrip,
  AdminMapViewportBounds,
  FleetIssueLabel,
  LocationFreshness,
} from '@/types/adminLiveMonitoring';

function requireSupabase() {
  if (!supabase) {
    throw new Error(supabaseConfigError ?? 'Supabase is not configured.');
  }
  return supabase;
}

interface AdminLiveFleetRpcRow {
  trip_id?: string;
  bus_label: string | null;
  route_name: string | null;
  driver_name: string | null;
  trip_type: string | null;
  status: string;
  started_at: string;
  latest_latitude: number | null;
  latest_longitude: number | null;
  latest_location_at: string | null;
  speed_mps: number | null;
  location_status: LocationFreshness | null;
  issue_label: FleetIssueLabel | null;
  next_stop_name: string | null;
  eta_status: string | null;
  eta_label: string | null;
  eta_updated_at: string | null;
}

function normalizeLocationStatus(value: LocationFreshness | null): LocationFreshness {
  if (value === 'live' || value === 'stale' || value === 'missing' || value === 'invalid')
    return value;
  return 'missing';
}

function normalizeIssueLabel(
  value: FleetIssueLabel | null,
  status: LocationFreshness,
): FleetIssueLabel {
  if (
    value === 'OK' ||
    value === 'Stale GPS' ||
    value === 'Missing GPS' ||
    value === 'Speed unavailable' ||
    value === 'Needs attention'
  ) {
    return value;
  }
  if (status === 'missing') return 'Missing GPS';
  if (status === 'stale') return 'Stale GPS';
  if (status === 'invalid') return 'Needs attention';
  return 'Needs attention';
}

function mapRow(row: AdminLiveFleetRpcRow): AdminLiveTrip {
  const locationStatus = normalizeLocationStatus(row.location_status);
  return {
    tripId: row.trip_id ?? null,
    busLabel: row.bus_label,
    routeName: row.route_name,
    driverName: row.driver_name,
    tripType: row.trip_type,
    status: row.status,
    startedAt: row.started_at,
    latestLatitude: row.latest_latitude,
    latestLongitude: row.latest_longitude,
    latestLocationAt: row.latest_location_at,
    speedMps: row.speed_mps,
    locationStatus,
    issueLabel: normalizeIssueLabel(row.issue_label, locationStatus),
    nextStopName: row.next_stop_name,
    etaStatus: row.eta_status,
    etaLabel: row.eta_label,
    etaUpdatedAt: row.eta_updated_at,
  };
}

export async function fetchAdminLiveTrips(
  bounds?: AdminMapViewportBounds | null,
): Promise<AdminLiveTrip[]> {
  const client = requireSupabase();

  let { data, error } = bounds
    ? await client.rpc('get_admin_live_fleet_monitoring_in_viewport', {
        p_south_latitude: bounds.southLatitude,
        p_west_longitude: bounds.westLongitude,
        p_north_latitude: bounds.northLatitude,
        p_east_longitude: bounds.eastLongitude,
      })
    : TRACKING_FANOUT_ENABLED
      ? await client.rpc('get_admin_live_fleet_tracking' as 'get_admin_live_fleet_monitoring')
      : await client.rpc('get_admin_live_fleet_monitoring');

  // Older deployments need their established authorized fleet view. Never
  // retry access denials through another endpoint.
  if (
    !bounds &&
    TRACKING_FANOUT_ENABLED &&
    (error?.code === 'PGRST202' || error?.code === '42883')
  ) {
    ({ data, error } = await client.rpc('get_admin_live_fleet_monitoring'));
  }

  if (error) {
    if (import.meta.env.DEV) {
      console.error('Failed to load admin live fleet monitoring', error);
    }
    throw new Error('Unable to load admin live fleet monitoring');
  }

  const rows = (data ?? []) as AdminLiveFleetRpcRow[];
  return rows.map(mapRow);
}
