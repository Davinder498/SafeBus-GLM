package com.safebusalberta.app.tracking;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class TrackingCadenceTest {
    @Test
    public void activeTripUsesFiveSecondCadence() {
        assertEquals(5_000L, TrackingCadence.intervalMs());
        assertEquals(5_000L, TrackingCadence.ACTIVE_TRIP_INTERVAL_MS);
    }
}
