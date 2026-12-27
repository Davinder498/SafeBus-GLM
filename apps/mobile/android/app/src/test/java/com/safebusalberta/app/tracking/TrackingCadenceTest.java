package com.safebusalberta.app.tracking;

import static org.junit.Assert.assertEquals;

import com.safebusalberta.app.BuildConfig;
import org.junit.Test;

public class TrackingCadenceTest {
    @Test
    public void activeTripUsesBuildCadence() {
        long expected = "hosted-capacity".equals(BuildConfig.GPS_ROUTE) ? 3_000L : 5_000L;
        assertEquals(expected, TrackingCadence.intervalMs());
        assertEquals(5_000L, TrackingCadence.ACTIVE_TRIP_INTERVAL_MS);
    }

    @Test
    public void onlyHostedCapacityUsesThreeSecondCadence() {
        assertEquals(3_000L, TrackingCadence.intervalMs("hosted-capacity"));
        assertEquals(5_000L, TrackingCadence.intervalMs("rpc"));
        assertEquals(5_000L, TrackingCadence.intervalMs("recovery-batch"));
        assertEquals(5_000L, TrackingCadence.intervalMs("bussafe-batch"));
    }
}
