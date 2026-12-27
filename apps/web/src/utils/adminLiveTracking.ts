import type { AdminTrackingFix } from '@/lib/trackingFanout';
import type { AdminLiveTrip, LocationFreshness } from '@/types/adminLiveMonitoring';
import type { AdminTripDetail, AdminTripOperation } from '@/types/adminTripDetail';

function validNewFix(current: string | null, fix: AdminTrackingFix): boolean {
  const previous = current ? Date.parse(current) : NaN;
  const recorded = fix.recordedAt ? Date.parse(fix.recordedAt) : NaN;
  if (fix.locationState !== 'fresh')
    return !Number.isFinite(previous) || !Number.isFinite(recorded) || recorded >= previous;
  return (
    Number.isFinite(recorded) &&
    (!Number.isFinite(previous) || recorded >= previous) &&
    typeof fix.latitude === 'number' &&
    Number.isFinite(fix.latitude) &&
    Math.abs(fix.latitude) <= 90 &&
    typeof fix.longitude === 'number' &&
    Number.isFinite(fix.longitude) &&
    Math.abs(fix.longitude) <= 180
  );
}

function status(fix: AdminTrackingFix): LocationFreshness {
  if (fix.tripStatus === 'inactive') return 'missing';
  if (fix.locationState === 'fresh') {
    const recorded = fix.recordedAt ? Date.parse(fix.recordedAt) : NaN;
    if (!Number.isFinite(recorded) || recorded - Date.now() > 30_000) return 'invalid';
    if (Date.now() - recorded > 120_000) return 'stale';
  }
  return fix.locationState === 'fresh'
    ? 'live'
    : fix.locationState === 'stale'
      ? 'stale'
      : fix.locationState === 'invalid'
        ? 'invalid'
        : 'missing';
}

export function applyFleetFix(trip: AdminLiveTrip, fix: AdminTrackingFix): AdminLiveTrip {
  if (!trip.tripId || trip.tripId !== fix.tripId || !validNewFix(trip.latestLocationAt, fix))
    return trip;
  // Equal timestamps with different coordinates are conflicting, never regress.
  if (
    fix.locationState === 'fresh' &&
    trip.latestLocationAt === fix.recordedAt &&
    trip.latestLatitude !== null &&
    trip.latestLongitude !== null &&
    (trip.latestLatitude !== fix.latitude || trip.latestLongitude !== fix.longitude)
  )
    return trip;
  const locationStatus = status(fix);
  return {
    ...trip,
    latestLatitude: locationStatus === 'live' ? fix.latitude : null,
    latestLongitude: locationStatus === 'live' ? fix.longitude : null,
    latestLocationAt: fix.recordedAt ?? trip.latestLocationAt,
    speedMps: locationStatus === 'live' ? fix.speedMps : null,
    locationStatus,
    issueLabel:
      locationStatus === 'live'
        ? trip.issueLabel === 'Needs attention'
          ? trip.issueLabel
          : fix.speedMps === null
            ? 'Speed unavailable'
            : 'OK'
        : locationStatus === 'stale'
          ? 'Stale GPS'
          : locationStatus === 'missing'
            ? 'Missing GPS'
            : 'Needs attention',
    ...(locationStatus !== 'live' ? { etaLabel: null, etaStatus: null, nextStopName: null } : {}),
  };
}

export function applyDetailFix(detail: AdminTripDetail, fix: AdminTrackingFix): AdminTripDetail {
  if (
    detail.trip.id !== fix.tripId ||
    !['active', 'paused'].includes(detail.trip.status) ||
    !validNewFix(detail.location?.recordedAt ?? null, fix)
  )
    return detail;
  if (
    fix.locationState === 'fresh' &&
    detail.location?.recordedAt === fix.recordedAt &&
    (detail.location.latitude !== fix.latitude || detail.location.longitude !== fix.longitude)
  )
    return detail;
  const locationStatus = status(fix);
  return {
    ...detail,
    location:
      locationStatus === 'live' && fix.latitude !== null && fix.longitude !== null && fix.recordedAt
        ? {
            latitude: fix.latitude,
            longitude: fix.longitude,
            recordedAt: fix.recordedAt,
            speedMps: fix.speedMps,
            accuracyM: fix.accuracyM,
            state: 'live',
          }
        : null,
  };
}

export function applyTripOperationFix(
  trip: AdminTripOperation,
  fix: AdminTrackingFix,
): AdminTripOperation {
  if (
    trip.id !== fix.tripId ||
    !['active', 'paused'].includes(trip.status) ||
    !validNewFix(trip.latestLocationAt, fix)
  )
    return trip;
  const locationStatus = status(fix);
  return {
    ...trip,
    locationStatus,
    latestLocationAt: fix.recordedAt ?? trip.latestLocationAt,
    ...(locationStatus !== 'live' ? { etaLabel: null, nextStopName: null } : {}),
  };
}
