import { useBusDetailsStream } from '@/hooks/useGuardianLiveBusLocations';
import { TRACKING_FANOUT_ENABLED } from '@/lib/trackingFanout';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVerifiedGuardianData } from '@/hooks/useVerifiedGuardianData';
import { ArrowLeft, BusFront, MapPin, Navigation, Users } from 'lucide-react';
import { Link, useParams } from 'react-router';
import { DashboardLayout, guardianNavGroups } from '@/components/layout/DashboardLayout';
import { Card } from '@/components/ui/Card';
import { DataState } from '@/components/ui/DataState';
import { PageHeader } from '@/components/ui/PageHeader';
import { StatusPill } from '@/components/ui/StatusPill';
import { GuardianIconTile } from '@/components/ui/GuardianIconTile';
import { guardianServicePosition, guardianServiceStops } from '@/utils/guardianServiceLine';
import {
  fetchGuardianBusServiceLines,
  fetchGuardianBusVisibility,
} from '@/services/guardianLiveBusLocationService';
import type {
  GuardianBusServiceLine,
  GuardianBusServiceStop,
  GuardianBusVisibility,
} from '@/types/guardianLiveBusLocation';
import {
  groupGuardianBuses,
  guardianBusStatus,
  type GuardianBusGroup,
} from '@/utils/guardianBusGroups';

function formatGrade(grade: string): string {
  return /^grade\s/i.test(grade) ? grade : `Grade ${grade}`;
}

function studentStatus(student: GuardianBusVisibility): string {
  if (student.studentTripStatus === 'picked_up') return 'On board';
  if (student.studentTripStatus === 'dropped_off') return 'Drop-off complete';
  if (student.studentTripStatus === 'not_picked_up') return 'Waiting for pickup';
  return 'Service not started';
}

function serviceLineStatus(line: GuardianBusServiceLine): {
  label: string;
  tone: 'success' | 'warning' | 'neutral';
} | null {
  if (line.tripStatus === 'paused') {
    return { label: 'Paused', tone: 'warning' };
  }
  if (line.tripStatus === 'inactive') {
    return null;
  }
  if (line.locationState === 'fresh') {
    return { label: 'Live', tone: 'success' };
  }
  if (line.locationState === 'stale') {
    return { label: 'Delayed', tone: 'warning' };
  }
  if (line.locationState === 'invalid') {
    return { label: 'Location unavailable', tone: 'warning' };
  }
  if (line.tripStatus === 'active') {
    return { label: 'Locating', tone: 'neutral' };
  }
  return null;
}

export function GuardianBusDetailPage() {
  const { busNumber: encodedBusNumber } = useParams();
  const busNumber = encodedBusNumber ? decodeURIComponent(encodedBusNumber) : '';
  const fetchDetails = useCallback(
    async (signal: AbortSignal) => {
      const [visibility, serviceLines] = await Promise.all([
        fetchGuardianBusVisibility(signal),
        fetchGuardianBusServiceLines(busNumber, signal).catch(() => null),
      ]);
      const group = groupGuardianBuses(visibility).find(
        (candidate) =>
          candidate.busNumber?.trim().toLocaleLowerCase() === busNumber.trim().toLocaleLowerCase(),
      );
      return { group, serviceLines, visibility };
    },
    [busNumber],
  );
  const [deliveryReady, setDeliveryReady] = useState(false);
  const { state: verified } = useVerifiedGuardianData(
    fetchDetails,
    busNumber,
    {
      liveMinIntervalMs: 15_000,
      streaming: (data) =>
        deliveryReady &&
        Boolean(data.serviceLines?.length) &&
        data.serviceLines!.every((line) => Boolean(line.trackingTopic)),
      throttleLocationOnly: true,
    },
    (data) =>
      (data.serviceLines ?? []).flatMap((line) => (line.trackingTopic ? [line.trackingTopic] : [])),
  );
  const live = useBusDetailsStream(
    verified.kind === 'ready' ? verified.data.serviceLines : null,
    verified.kind === 'ready' ? verified.data.visibility : [],
  );
  useLayoutEffect(() => setDeliveryReady(live.streaming), [live.streaming]);
  const verifiedGroup = verified.kind === 'ready' && verified.data.group;
  const currentGroup =
    verifiedGroup && TRACKING_FANOUT_ENABLED
      ? groupGuardianBuses(live.locations).find(
          (item) => item.busNumber === verifiedGroup.busNumber,
        )
      : verifiedGroup;
  const state =
    verified.kind === 'ready'
      ? currentGroup
        ? {
            kind: 'ready' as const,
            group: currentGroup,
            serviceLines: live.lines,
          }
        : { kind: 'not-found' as const }
      : verified;

  return (
    <DashboardLayout
      title="Parent Dashboard"
      portal="parent"
      navItems={[]}
      navGroups={guardianNavGroups}
    >
      <div className="mx-auto max-w-3xl space-y-5" data-ui="guardian-bus-detail-page">
        <Link
          data-native-duplicate-back
          to="/guardian/routes"
          className="inline-flex min-h-12 items-center gap-2 rounded-xl px-2 text-sm font-bold text-navy-700 hover:bg-navy-50"
        >
          <ArrowLeft className="h-5 w-5" aria-hidden /> Back to my buses
        </Link>

        <PageHeader
          eyebrow="Bus details"
          title={busNumber ? `Bus ${busNumber}` : 'Bus details'}
          description="Verified service information for the bus assigned to your linked students."
        />

        {state.kind === 'loading' && (
          <DataState
            title="Loading bus details"
            message="Checking the latest verified bus status."
          />
        )}
        {state.kind === 'error' && (
          <DataState
            title="We could not load this bus."
            message="Please return to My Buses and try again."
          />
        )}
        {state.kind === 'not-found' && (
          <DataState
            title="This bus is not available."
            message="Its assignment may have changed."
          />
        )}

        {state.kind === 'ready' && (
          <BusDetails group={state.group} serviceLines={state.serviceLines} />
        )}
      </div>
    </DashboardLayout>
  );
}

function BusDetails({
  group,
  serviceLines,
}: {
  group: GuardianBusGroup;
  serviceLines: GuardianBusServiceLine[] | null;
}) {
  const busStatus = guardianBusStatus(group);
  const liveMapPath = group.busNumber
    ? `/guardian/live-map?bus=${encodeURIComponent(group.busNumber)}`
    : '/guardian/live-map';

  return (
    <>
      <Card
        className="overflow-hidden rounded-2xl border-[var(--color-border)] shadow-sm"
        data-ui="guardian-bus-detail-hero"
      >
        <div className="p-5 text-[var(--color-text)] sm:p-6" data-ui="guardian-bus-detail-summary">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3" data-ui="bus-detail-repeat-heading">
              <GuardianIconTile size="lg">
                <BusFront className="h-7 w-7" aria-hidden />
              </GuardianIconTile>
              <div>
                <p className="text-xs font-bold uppercase tracking-[0.16em] text-navy-700">
                  Assigned bus
                </p>
                <h2 className="mt-1 break-words text-4xl font-extrabold tracking-tight">
                  Bus {group.busNumber}
                </h2>
              </div>
            </div>
            <StatusPill tone={busStatus.tone} dot pulse={busStatus.pulse}>
              {busStatus.label}
            </StatusPill>
          </div>
          <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-subtle)] p-4">
              <p className="text-xs font-semibold text-navy-700">License plate</p>
              <p className="mt-1 font-bold">{group.licensePlate ?? 'Not available'}</p>
            </div>
            <div
              className="rounded-2xl border border-navy-900/10 bg-navy-900/5 p-3"
              data-ui="bus-detail-student-count"
            >
              <p className="text-xs font-semibold text-navy-700">Students</p>
              <p className="mt-1 font-bold">{group.students.length}</p>
            </div>
          </div>
        </div>
      </Card>

      {serviceLines === null && (
        <DataState
          title="Route line is not available"
          message="Route stops are temporarily unavailable."
          icon={<Navigation className="h-6 w-6" aria-hidden />}
        />
      )}

      {serviceLines?.length === 0 && (
        <DataState
          title="No current service line"
          message="The assigned route may be changing. Check again when the next school run begins."
          icon={<Navigation className="h-6 w-6" aria-hidden />}
        />
      )}

      {serviceLines?.map((line) => (
        <ServiceLineCard key={`${line.routeName}:${line.tripName}:${line.direction}`} line={line} />
      ))}

      <Card className="p-5">
        <div className="flex items-center gap-3">
          <GuardianIconTile size="sm">
            <Users className="h-5 w-5" aria-hidden />
          </GuardianIconTile>
          <h2 className="text-lg font-bold text-navy-900">Assigned students</h2>
        </div>
        <ul className="mt-4 divide-y divide-gray-200">
          {group.students.map((student) => (
            <li
              key={student.studentId}
              className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
            >
              <div>
                <p className="font-bold text-navy-900">{student.studentName}</p>
                {student.studentGrade && (
                  <p className="text-sm text-gray-500">{formatGrade(student.studentGrade)}</p>
                )}
              </div>
              <span className="text-right text-sm font-semibold text-gray-600">
                {studentStatus(student)}
              </span>
            </li>
          ))}
        </ul>
      </Card>

      <Link
        to={liveMapPath}
        className="sb-primary-action inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl px-5 py-3 text-base font-bold shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-focus)] focus-visible:ring-offset-2"
      >
        <MapPin className="h-5 w-5" aria-hidden /> View live map
      </Link>
    </>
  );
}

function formatPlannedTime(time: string | null): string | null {
  if (!time) return null;
  const [hoursText, minutesText] = time.split(':');
  const hours = Number(hoursText);
  const minutes = Number(minutesText);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return time;
  const date = new Date(2000, 0, 1, hours, minutes);
  return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

export function interpolateServiceLinePosition(
  stopAnchors: number[],
  progressPosition: number,
): { start: number; end: number; bus: number } | null {
  if (stopAnchors.length === 0 || !Number.isFinite(progressPosition)) return null;
  const boundedPosition = Math.min(stopAnchors.length - 1, Math.max(0, progressPosition));
  const lowerIndex = Math.floor(boundedPosition);
  const upperIndex = Math.ceil(boundedPosition);
  const segmentProgress = boundedPosition - lowerIndex;
  const lower = stopAnchors[lowerIndex] ?? stopAnchors[0];
  const upper = stopAnchors[upperIndex] ?? lower;
  return {
    start: stopAnchors[0],
    end: stopAnchors.at(-1) ?? stopAnchors[0],
    bus: lower + (upper - lower) * segmentProgress,
  };
}

function ServiceLineCard({ line }: { line: GuardianBusServiceLine }) {
  const status = serviceLineStatus(line);
  const progress = line.progressPercent;
  const routePosition =
    line.progressPosition ??
    (progress !== null && line.stops.length > 1
      ? (progress / 100) * (line.stops.length - 1)
      : null);
  const stops = useMemo(() => guardianServiceStops(line.stops), [line.stops]);
  const progressPosition = guardianServicePosition(stops, routePosition);
  const hasLivePosition =
    line.tripStatus === 'active' && line.locationState === 'fresh' && progressPosition !== null;
  const serviceLineRef = useRef<HTMLDivElement>(null);
  const [lineLayout, setLineLayout] = useState<{
    start: number;
    end: number;
    bus: number;
  } | null>(null);

  useLayoutEffect(() => {
    const container = serviceLineRef.current;
    if (!container) {
      setLineLayout(null);
      return;
    }

    const measure = () => {
      const anchors = Array.from(
        container.querySelectorAll<HTMLElement>('[data-service-stop-anchor]'),
      );
      if (anchors.length === 0) {
        setLineLayout(null);
        return;
      }
      const containerRect = container.getBoundingClientRect();
      const positions = anchors.map((anchor) => {
        const rect = anchor.getBoundingClientRect();
        return rect.top - containerRect.top + rect.height / 2;
      });
      const nextLayout = interpolateServiceLinePosition(positions, progressPosition ?? 0);
      if (!nextLayout) {
        setLineLayout(null);
        return;
      }
      setLineLayout((current) =>
        current &&
        Math.abs(current.start - nextLayout.start) < 0.25 &&
        Math.abs(current.end - nextLayout.end) < 0.25 &&
        Math.abs(current.bus - nextLayout.bus) < 0.25
          ? current
          : nextLayout,
      );
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [progressPosition, stops]);
  const nextStop = stops.find(({ stop, routeIndex }) =>
    routePosition !== null
      ? routeIndex > routePosition
      : stop.serviceState === 'next' || stop.serviceState === 'upcoming',
  )?.stop;
  const announcement =
    hasLivePosition && nextStop
      ? `Next on your service line: ${nextStop.name}.${
          nextStop.etaStatus === 'unavailable' ? '' : ` ${nextStop.etaLabel}.`
        }`
      : '';

  return (
    <Card
      className="rounded-2xl border-[var(--color-border)] p-5 shadow-sm sm:p-6"
      data-ui="guardian-service-line-card"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-bold uppercase tracking-[0.16em] text-navy-700">
            Service line
          </p>
          <h2 className="mt-1 text-xl font-bold text-navy-900">{line.routeName}</h2>
          <p className="mt-1 text-sm text-gray-600">
            {line.tripName} ·{' '}
            {line.direction === 'reverse' ? 'Return direction' : 'Outbound direction'}
          </p>
        </div>
        {status && (
          <StatusPill tone={status.tone} dot pulse={status.label === 'Live'}>
            {status.label}
          </StatusPill>
        )}
      </div>

      {stops.length > 0 ? (
        <div
          className="mt-6"
          data-ui="guardian-service-line"
          aria-label={`${line.routeName} stops for your students`}
          ref={serviceLineRef}
        >
          <span
            className="guardian-service-line__track"
            style={
              lineLayout
                ? {
                    top: `${lineLayout.start}px`,
                    height: `${lineLayout.end - lineLayout.start}px`,
                    bottom: 'auto',
                  }
                : undefined
            }
            aria-hidden
          />
          {hasLivePosition && lineLayout && (
            <span
              className="guardian-service-line__travelled"
              style={{
                top: `${lineLayout.start}px`,
                height: `${Math.max(0, lineLayout.bus - lineLayout.start)}px`,
              }}
              aria-hidden
            />
          )}
          {hasLivePosition && lineLayout && (
            <span
              className="guardian-service-line__bus"
              style={{ top: `${lineLayout.bus}px` }}
              aria-hidden
              data-testid="guardian-service-line-bus"
            />
          )}

          {stops.map(({ stop }, index) => (
            <ServiceStopPoint
              key={`${stop.order}:${stop.name}`}
              stop={stop}
              index={index}
              total={stops.length}
            />
          ))}
        </div>
      ) : (
        <div
          className="mt-5 rounded-2xl p-4 text-sm text-gray-600"
          data-ui="guardian-service-line-note"
        >
          Scheduled stops are not available for this service yet.
        </div>
      )}

      {hasLivePosition && line.progressSource === 'stop_sequence' && (
        <p className="mt-3 text-xs text-gray-500">Estimated position</p>
      )}

      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </p>
    </Card>
  );
}

function ServiceStopPoint({
  stop,
  index,
  total,
}: {
  stop: GuardianBusServiceStop;
  index: number;
  total: number;
}) {
  const isStart = index === 0;
  const isEnd = index === total - 1;
  const plannedTime = formatPlannedTime(stop.plannedArrivalTime);
  const positionLabel = [
    isStart ? 'Start' : null,
    stop.pickupStudentNames.length > 0 ? 'Pick up' : null,
    stop.dropoffStudentNames.length > 0 ? 'Drop off' : null,
    isEnd && stop.dropoffStudentNames.length === 0 && !isStart ? 'End' : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div
      className="guardian-service-line__point"
      data-terminal={isStart || isEnd || undefined}
      data-state={stop.serviceState}
    >
      <span data-service-stop-anchor aria-hidden />
      <div className="guardian-service-line__details flex min-w-0 items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[0.6875rem] font-bold uppercase tracking-[0.14em] text-gray-500">
            {positionLabel}
          </p>
          <p className="mt-0.5 font-bold text-navy-900">{stop.name}</p>
          {stop.pickupStudentNames.length > 0 && (
            <p className="mt-1 text-sm text-navy-700">
              Pick up: {stop.pickupStudentNames.join(', ')}
            </p>
          )}
          {stop.dropoffStudentNames.length > 0 && (
            <p className="mt-1 text-sm text-navy-700">
              Drop off: {stop.dropoffStudentNames.join(', ')}
            </p>
          )}
          <p className="mt-1 text-xs text-gray-500">Planned {plannedTime ?? 'time unavailable'}</p>
        </div>
        {stop.etaStatus !== 'unavailable' && (
          <div className="shrink-0 text-right">
            <p className="guardian-service-line__eta text-base font-extrabold text-[var(--color-text)]">
              {stop.etaLabel}
            </p>
            {stop.etaMinMinutes !== null && stop.etaMaxMinutes !== null && (
              <p className="mt-0.5 text-xs font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">
                Live ETA
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
