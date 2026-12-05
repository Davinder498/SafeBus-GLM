import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import {
  guardianBusServiceLine,
  guardianVisibilityRow,
  installGuardianVisibilityMock,
} from '../smoke/fixtures/guardian-bus-visibility';
import { installLocalOnlyBoundary } from '../smoke/fixtures/local-only';
import { installMapProviderAvailable } from '../smoke/fixtures/map-provider';

const sharedTopic = 'realtime:safebus:bus:' + 'a'.repeat(64);
const guardianTopic = 'realtime:safebus:guardian:11111111-1111-1111-1111-111111111111';

/** Owned synthetic Phoenix endpoint: no connection is forwarded to Supabase. */
async function installTrackingSocket(page: Page) {
  const joined = new Map<WebSocketRoute, Map<string, string | null>>();
  let joins = 0;
  await page.routeWebSocket('wss://placeholder.supabase.co/realtime/v1/websocket*', (socket) => {
    const topics = new Map<string, string | null>();
    joined.set(socket, topics);
    socket.onClose(() => joined.delete(socket));
    socket.onMessage((raw) => {
      const message: unknown = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
      if (!Array.isArray(message) || message.length !== 5)
        throw new Error('Unexpected synthetic realtime frame');
      const [joinRef, ref, topic, event] = message;
      if (event === 'phx_join') {
        if (topic === guardianTopic) joins++;
        topics.set(String(topic), typeof joinRef === 'string' ? joinRef : null);
        socket.send(
          JSON.stringify([
            joinRef,
            ref,
            topic,
            'phx_reply',
            { status: 'ok', response: { postgres_changes: [] } },
          ]),
        );
      } else if (event === 'phx_leave') {
        topics.delete(String(topic));
        socket.send(
          JSON.stringify([joinRef, ref, topic, 'phx_reply', { status: 'ok', response: {} }]),
        );
      } else if (event === 'heartbeat') {
        socket.send(
          JSON.stringify([null, ref, topic, 'phx_reply', { status: 'ok', response: {} }]),
        );
      }
    });
  });
  return {
    joins: () => joins,
    active: (target = guardianTopic) =>
      [...joined.values()].filter((topics) => topics.has(target)).length,
    emit(reason = 'location', target = guardianTopic) {
      for (const [socket, topics] of joined) {
        if (topics.has(target))
          socket.send(
            JSON.stringify([
              topics.get(target),
              null,
              target,
              'broadcast',
              // Coordinates in an event are deliberately irrelevant: the RPC is authoritative.
              {
                type: 'broadcast',
                event: 'tracking_changed',
                payload: { reason, latitude: 0, longitude: 0 },
              },
            ]),
          );
      }
    },
  };
}

async function openMap(page: Page, shared = false) {
  await installLocalOnlyBoundary(page);
  // Keep the synthetic bus between the stop icons so the popup is pointer-accessible.
  const fixture = await installGuardianVisibilityMock(page, {
    rows: [guardianVisibilityRow({ latitude: 51.05 })],
    serviceLines: [
      guardianBusServiceLine(
        shared ? { trackingTopic: sharedTopic.slice('realtime:'.length) } : {},
      ),
    ],
  });
  await installMapProviderAvailable(page);
  const socket = await installTrackingSocket(page);
  await page.clock.install();
  await page.goto('/guardian/live-map?bus=42');
  await expect(page.getByTestId('guardian-live-bus-map-marker')).toHaveCount(1);
  // Development StrictMode remounts once; there must still be only one live owner.
  await expect.poll(socket.active).toBe(1);
  await page.clock.runFor(1_200);
  await expect(page.getByTestId('guardian-live-map-refresh-button')).toBeEnabled();
  return { fixture, socket };
}

test('shared GPS refreshes locations every three seconds while bounding stop-detail reads', async ({
  page,
}) => {
  const { fixture, socket } = await openMap(page, true);
  const marker = page.getByTestId('guardian-live-bus-map-marker');
  const pickup = page.getByTestId('guardian-live-map-pickup-stop-marker');
  const visibilityBefore = fixture.getCallCount();
  const linesBefore = fixture.getServiceLineCallCount();
  const joinsBefore = socket.joins();
  const markerOffset = async () => {
    const [busPosition, pickupPosition] = await Promise.all([
      marker.boundingBox(),
      pickup.boundingBox(),
    ]);
    if (!busPosition || !pickupPosition) return Number.NEGATIVE_INFINITY;
    return pickupPosition.y - busPosition.y;
  };
  let previousOffset = await markerOffset();
  expect(Number.isFinite(previousOffset)).toBe(true);
  for (let step = 1; step <= 5; step++) {
    await page.clock.runFor(2_850);
    const recordedAt = new Date(Date.now() + step * 3_000).toISOString();
    fixture.setRows([
      guardianVisibilityRow({
        latitude: 51.05 + step * 0.0004,
        location_recorded_at: recordedAt,
      }),
    ]);
    socket.emit('location', sharedTopic);
    await expect
      .poll(async () => {
        await page.clock.runFor(50);
        return fixture.getCallCount();
      })
      .toBe(visibilityBefore + step);
    expect(fixture.getServiceLineCallCount() - linesBefore).toBeLessThanOrEqual(1);
    await expect(marker).toHaveCount(1);
    // Measure against a fixed stop so a camera move cannot pass as bus movement.
    await expect.poll(markerOffset).toBeGreaterThan(previousOffset);
    previousOffset = await markerOffset();
    await page.getByRole('button', { name: 'Bus 42', exact: true }).click();
    const displayedTime = await page.evaluate((iso) => new Date(iso).toLocaleString(), recordedAt);
    await expect(page.locator('.leaflet-popup-content')).toContainText(`Updated ${displayedTime}`);
    await page.locator('.leaflet-popup-close-button').click();
  }
  await expect.poll(() => fixture.getServiceLineCallCount()).toBe(linesBefore + 1);
  expect(socket.joins()).toBe(joinsBefore);
  expect(socket.active()).toBe(1);
  await page.clock.runFor(14_000);
  expect(fixture.getCallCount()).toBe(visibilityBefore + 5);
  await page.clock.runFor(1_200);
  await expect.poll(() => fixture.getCallCount()).toBe(visibilityBefore + 6);
});

test('the open map catches up after reconnect without a new GPS hint or a page reload', async ({
  page,
}) => {
  const { fixture, socket } = await openMap(page, true);
  const marker = page.getByTestId('guardian-live-bus-map-marker');
  await expect.poll(() => socket.active(sharedTopic)).toBe(1);

  await page.context().setOffline(true);
  await expect.poll(socket.active).toBe(0);
  await expect.poll(() => socket.active(sharedTopic)).toBe(0);
  await expect(marker).toHaveCount(0);
  const callsWhileOffline = fixture.getCallCount();

  const latest = new Date(Date.now() + 9_000).toISOString();
  fixture.setRows([guardianVisibilityRow({ latitude: 51.052, location_recorded_at: latest })]);
  await page.clock.runFor(9_000);
  expect(fixture.getCallCount()).toBe(callsWhileOffline);

  await page.context().setOffline(false);
  await page.clock.runFor(3_100);
  await expect.poll(() => socket.active(sharedTopic)).toBe(1);
  await expect(marker).toBeVisible();
  await page.getByRole('button', { name: 'Bus 42', exact: true }).click();
  const displayedTime = await page.evaluate((iso) => new Date(iso).toLocaleString(), latest);
  await expect(page.locator('.leaflet-popup-content')).toContainText(`Updated ${displayedTime}`);
});

test('a live permission recheck clears the map when the authoritative RPC denies access', async ({
  page,
}) => {
  const { fixture, socket } = await openMap(page);
  const calls = fixture.getCallCount();
  fixture.setFail(true);
  socket.emit('authorization');
  await page.clock.runFor(300);
  await expect.poll(() => fixture.getCallCount()).toBe(calls + 1);
  await expect(page.getByTestId('guardian-live-map-error')).toBeVisible();
  await expect(page.getByTestId('guardian-live-bus-map-marker')).toHaveCount(0);
  fixture.setFail(false);
  fixture.setRows([]);
  socket.emit('authorization');
  await page.clock.runFor(300);
  await expect(page.getByTestId('guardian-live-map-empty')).toBeVisible();
  expect(socket.active()).toBe(1);
});

test('a trip-end signal promptly removes the live bus position', async ({ page }) => {
  const { fixture, socket } = await openMap(page);
  fixture.setRows([
    guardianVisibilityRow({
      has_active_trip: false,
      location_state: 'inactive',
      latitude: null,
      longitude: null,
    }),
  ]);
  fixture.setServiceLines([
    guardianBusServiceLine({
      tripStatus: 'inactive',
      locationState: 'inactive',
      latitude: null,
      longitude: null,
    }),
  ]);
  socket.emit('trip');
  await page.clock.runFor(300);
  await expect(page.getByTestId('guardian-live-bus-map-marker')).toHaveCount(0);
  await expect(
    page.getByText('No current bus location to show right now.', { exact: true }),
  ).toBeVisible();
});

test('control hints and manual refresh promptly recheck stop details within the position throttle window', async ({
  page,
}) => {
  const { fixture, socket } = await openMap(page);
  const before = fixture.getServiceLineCallCount();
  socket.emit('authorization');
  await page.clock.runFor(300);
  await expect.poll(() => fixture.getServiceLineCallCount()).toBe(before + 1);
  await page.getByTestId('guardian-live-map-refresh-button').click();
  await expect.poll(() => fixture.getServiceLineCallCount()).toBe(before + 2);
});

test('hidden map releases its subscription and rechecks current assignments on return', async ({
  page,
}) => {
  const { fixture, socket } = await openMap(page);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(socket.active).toBe(0);
  const before = fixture.getCallCount();
  await page.clock.runFor(60_000);
  expect(fixture.getCallCount()).toBe(before);
  fixture.setRows([]);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(socket.active).toBe(1);
  await expect(page.getByTestId('guardian-live-map-empty')).toBeVisible();
  await expect(page.getByTestId('guardian-live-bus-map-marker')).toHaveCount(0);
});

test('shared bus channel owns GPS refresh while personal control hints remain authoritative', async ({
  page,
}) => {
  const { fixture, socket } = await openMap(page, true);
  await expect.poll(() => socket.active(sharedTopic)).toBe(1);
  await page.clock.runFor(1_200);
  const before = fixture.getCallCount();
  socket.emit('location');
  await page.clock.runFor(300);
  expect(fixture.getCallCount()).toBe(before);
  socket.emit('location', sharedTopic);
  await page.clock.runFor(3_100);
  await expect.poll(() => fixture.getCallCount()).toBe(before + 1);
  fixture.setFail(true);
  fixture.setServiceLines([]);
  socket.emit('authorization');
  await page.clock.runFor(300);
  await expect(page.getByTestId('guardian-live-map-error')).toBeVisible();
  await expect(page.getByTestId('guardian-live-bus-map-marker')).toHaveCount(0);
  await expect.poll(() => socket.active(sharedTopic)).toBe(0);
  expect(socket.active()).toBe(1);
});

test('missing shared subscription uses periodic verification and never personal GPS hints', async ({
  page,
}) => {
  const { fixture, socket } = await openMap(page);
  const before = fixture.getCallCount();
  for (let i = 0; i < 4; i++) {
    socket.emit('location');
    await page.clock.runFor(3_000);
  }
  expect(fixture.getCallCount()).toBe(before);
  await page.clock.runFor(3_200);
  await expect.poll(() => fixture.getCallCount()).toBe(before + 1);
});
