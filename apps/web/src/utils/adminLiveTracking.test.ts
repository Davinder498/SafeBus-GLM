import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminTrackingFix } from '@/lib/trackingFanout';
import type { AdminLiveTrip } from '@/types/adminLiveMonitoring';
import type { AdminTripDetail, AdminTripOperation } from '@/types/adminTripDetail';
import { applyDetailFix, applyFleetFix, applyTripOperationFix } from './adminLiveTracking';

const before = '2026-12-27T10:00:00.000Z';
const after = '2026-12-27T10:00:03.000Z';
const fix: AdminTrackingFix = {
  tripId: 'trip-a',
  version: 2,
  tripStatus: 'active',
  locationState: 'fresh',
  recordedAt: after,
  latitude: 51.01,
  longitude: -114.01,
  speedMps: 4,
  accuracyM: 3,
};
const fleet: AdminLiveTrip = {
  tripId: 'trip-a',
  busLabel: '12',
  routeName: 'Route A',
  driverName: 'Driver',
  tripType: 'Morning',
  status: 'active',
  startedAt: before,
  latestLatitude: 51,
  latestLongitude: -114,
  latestLocationAt: before,
  speedMps: 3,
  locationStatus: 'live',
  issueLabel: 'OK',
  nextStopName: 'School',
  etaStatus: 'available',
  etaLabel: '5 min',
  etaUpdatedAt: before,
};

describe('scoped admin tracking updates', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(after));
  });
  afterEach(() => vi.useRealTimers());
  it('updates only the exact authorized fleet row and preserves the ETA timestamp', () => {
    const next = applyFleetFix(fleet, fix);
    expect(next.latestLatitude).toBe(51.01);
    expect(next.latestLocationAt).toBe(after);
    expect(next.etaUpdatedAt).toBe(before);
    expect(applyFleetFix({ ...fleet, tripId: 'trip-b' }, fix).latestLatitude).toBe(51);
    expect(applyFleetFix({ ...fleet, tripId: null }, fix).latestLatitude).toBe(51);
  });

  it('does not replace a newer fix or accept equal-time conflicting coordinates', () => {
    const newer = applyFleetFix(fleet, fix);
    expect(applyFleetFix(newer, { ...fix, recordedAt: before })).toBe(newer);
    expect(applyFleetFix(newer, { ...fix, latitude: 52 })).toBe(newer);
  });

  it('does not treat old or future positions as live', () => {
    const old = applyFleetFix(fleet, { ...fix, recordedAt: '2026-12-27T09:55:00.000Z' });
    // An older response cannot replace the latest already-displayed position.
    expect(old).toBe(fleet);
    const future = applyFleetFix(fleet, { ...fix, recordedAt: '2026-12-27T10:02:00.000Z' });
    expect(future.locationStatus).toBe('invalid');
    expect(future.latestLatitude).toBeNull();
    const stale = applyFleetFix(
      { ...fleet, latestLocationAt: null },
      { ...fix, recordedAt: '2026-12-27T09:55:00.000Z' },
    );
    expect(stale.locationStatus).toBe('stale');
    expect(stale.latestLatitude).toBeNull();
  });

  it('clears coordinates and location-dependent ETA when a trip goes inactive', () => {
    const next = applyFleetFix(fleet, {
      ...fix,
      tripStatus: 'inactive',
      locationState: 'inactive',
    });
    expect(next.latestLatitude).toBeNull();
    expect(next.latestLongitude).toBeNull();
    expect(next.locationStatus).toBe('missing');
    expect(next.etaLabel).toBeNull();
  });

  it('patches details and visible operations only for the same active trip', () => {
    const detail = {
      trip: { id: 'trip-a', status: 'active' },
      location: {
        latitude: 51,
        longitude: -114,
        recordedAt: before,
        speedMps: 3,
        accuracyM: 3,
        state: 'live',
      },
    } as AdminTripDetail;
    expect(applyDetailFix(detail, fix).location?.latitude).toBe(51.01);
    expect(applyDetailFix(detail, { ...fix, tripId: 'trip-b' })).toBe(detail);
    const ended = { ...detail, trip: { ...detail.trip, status: 'completed' as const } };
    expect(applyDetailFix(ended, fix)).toBe(ended);
    const operation = {
      id: 'trip-a',
      status: 'active',
      locationStatus: 'live',
      latestLocationAt: before,
    } as AdminTripOperation;
    expect(applyTripOperationFix(operation, fix).latestLocationAt).toBe(after);
    expect(
      applyTripOperationFix(operation, { ...fix, locationState: 'stale' }).locationStatus,
    ).toBe('stale');
  });
});
