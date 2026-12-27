package com.safebusalberta.app.tracking;

/** Active-trip GPS collection cadence shared by the service and local unit tests. */
public final class TrackingCadence {
    public static final long ACTIVE_TRIP_INTERVAL_MS = 3_000L;
    // Android requests a three-second interval. Permit modest provider jitter
    // without accepting an unbounded burst of rapid callbacks.
    private static final long MIN_SAMPLE_INTERVAL_NANOS = 2_750_000_000L;

    private TrackingCadence() {}

    public static long intervalMs() {
        return ACTIVE_TRIP_INTERVAL_MS;
    }

    /** Reject duplicate or older samples, not callbacks that arrive slightly early. */
    static boolean isUsableSample(long elapsedRealtimeNanos, long previousElapsedRealtimeNanos,
                                  long recordedAt, long now, boolean hasAccuracy, float accuracy) {
        return elapsedRealtimeNanos > previousElapsedRealtimeNanos
            && (previousElapsedRealtimeNanos == 0
                || elapsedRealtimeNanos - previousElapsedRealtimeNanos >= MIN_SAMPLE_INTERVAL_NANOS)
            && hasAccuracy && Float.isFinite(accuracy) && accuracy >= 0 && accuracy <= 250f
            && recordedAt >= now - 120_000L && recordedAt <= now + 120_000L;
    }
}
