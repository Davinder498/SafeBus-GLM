-- Additive only. The installed snapshot and audience checks both compare the
-- prefixed opaque topic, not the bare digest indexed by live_tracking_trip_key.
-- Only active and paused trips participate; completed history is not indexed.
create index live_open_tracking_topic on public.driver_trips
  (('safebus:bus:'::text || safebus_private.live_trip_key(id)))
  where status in ('active', 'paused');
