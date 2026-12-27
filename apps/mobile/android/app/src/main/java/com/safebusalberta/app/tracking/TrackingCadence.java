package com.safebusalberta.app.tracking;

import com.safebusalberta.app.BuildConfig;

/** Active-trip GPS collection cadence shared by the service and local unit tests. */
public final class TrackingCadence {
    public static final long ACTIVE_TRIP_INTERVAL_MS = 5_000L;

    private TrackingCadence() {}

    public static long intervalMs() {
        return intervalMs(BuildConfig.GPS_ROUTE);
    }

    static long intervalMs(String route) {
        return "hosted-capacity".equals(route) ? 3_000L : ACTIVE_TRIP_INTERVAL_MS;
    }
}
