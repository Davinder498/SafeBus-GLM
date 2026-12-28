package com.safebusalberta.app.tracking;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class TrackingCadenceTest {
    @Test
    public void everyRouteUsesTheSameThreeSecondCadence() {
        assertEquals(3_000L, TrackingCadence.intervalMs());
        assertEquals(3_000L, TrackingCadence.ACTIVE_TRIP_INTERVAL_MS);
    }

    @Test
    public void nearCadenceSamplesAreAcceptedButDuplicateAndOlderSamplesAreNot() {
        long previous = 10_000_000_000L;
        long now = 1_000_000L;
        assertTrue(TrackingCadence.isUsableSample(previous + 2_999_000_000L, previous,
            now, now, true, 10f));
        assertTrue(TrackingCadence.isUsableSample(previous + 3_001_000_000L, previous,
            now, now, true, 10f));
        assertTrue(TrackingCadence.isUsableSample(previous + 2_750_000_000L, previous,
            now, now, true, 10f));
        assertFalse(TrackingCadence.isUsableSample(previous + 2_749_000_000L, previous,
            now, now, true, 10f));
        assertFalse(TrackingCadence.isUsableSample(previous + 1_000_000L, previous,
            now, now, true, 10f));
        assertFalse(TrackingCadence.isUsableSample(previous, previous, now, now, true, 10f));
        assertFalse(TrackingCadence.isUsableSample(previous - 1, previous, now, now, true, 10f));
        assertFalse(TrackingCadence.isUsableSample(0, 0, now, now, true, 10f));
    }

    @Test
    public void invalidOrStaleSamplesDoNotAdvanceCapture() {
        long now = 1_000_000L;
        long sample = 3_000_000_001L;
        assertFalse(TrackingCadence.isUsableSample(sample, 1, now, now, false, 10f));
        assertFalse(TrackingCadence.isUsableSample(sample, 1, now, now, true, Float.NaN));
        assertFalse(TrackingCadence.isUsableSample(sample, 1, now, now, true, -1f));
        assertFalse(TrackingCadence.isUsableSample(sample, 1, now, now, true, 251f));
        assertFalse(TrackingCadence.isUsableSample(sample, 1, now - 120_001L, now, true, 10f));
        assertFalse(TrackingCadence.isUsableSample(sample, 1, now + 120_001L, now, true, 10f));
        assertTrue(TrackingCadence.isUsableSample(sample, 1, now - 120_000L, now, true, 250f));
    }
}
