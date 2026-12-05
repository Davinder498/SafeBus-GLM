// Dated CAD cost model for the tracking refactor. All unit prices are from the
// provider pages linked in docs/operations/tracking-capacity-refactor-2026-11-30.md
// and are converted at the Bank of Canada 2026-11-27 noon rate.
const FX = 1.4247;
const USD = (value) => value * FX;
const cad = (value) => Math.round(value);

const scenarios = [
  { buses: 500, peakViewers: 25000, baselineViewers: 5000 },
  { buses: 5000, peakViewers: 250000, baselineViewers: 50000 },
  { buses: 10000, peakViewers: 500000, baselineViewers: 100000 },
];

// One update every five seconds while a guardian has the live map open.
const updatesPerViewerHour = 720;
const bytesPerDelivery = 500; // ~350 B JSON + TLS/TCP/HTTP overhead
const peakHoursPerDay = 2;
const baselineHoursPerDay = 6;
const daysPerMonth = 30;

const plans = {
  supabasePro: 25,
  supabaseSmall: 15,
  supabaseMedium: 60,
  supabaseLarge: 110,
  supabaseMauIncluded: 100000,
  supabaseMauOverage: 0.00325,
  supabaseEgressIncludedGb: 250,
  supabaseEgressPerGb: 0.09,
  supabaseDiskIncludedGb: 8,
  supabaseDiskPerGb: 0.125,
  flyPerformance2x: 66,
  flyEgressPerGb: 0.02,
  flyMpgStarter: 72,
  flyMpgStoragePerGb: 0.28,
  betterStackNano: 30,
  sesPerThousand: 0.1,
  mapSessionMb: 1.5,
  cdnPerGb: 0.02,
  mapCompute: 50,
  managedOpsCad: 500,
  selfHostedOpsCad: 5000,
};

function egressGb(viewers, hours) {
  return (viewers * updatesPerViewerHour * hours * daysPerMonth * bytesPerDelivery) / 1e9;
}

function model({ buses, peakViewers, baselineViewers }) {
  const peakGb = egressGb(peakViewers, peakHoursPerDay);
  const baselineGb = egressGb(baselineViewers, baselineHoursPerDay);
  const totalGb = peakGb + baselineGb;
  const mau = peakViewers + Math.ceil(peakViewers * 0.02);
  const mauOverage = Math.max(0, mau - plans.supabaseMauIncluded);
  const compute =
    buses >= 10000
      ? plans.supabaseLarge
      : buses >= 5000
        ? plans.supabaseMedium
        : plans.supabaseSmall;
  const fanoutMachines = buses >= 5000 ? 4 : 2;
  const mapSessions = peakViewers * daysPerMonth;
  const mapStorageGb = (mapSessions * plans.mapSessionMb) / 1000;
  const rows = {
    'Supabase Pro subscription': plans.supabasePro,
    'Supabase compute add-on': compute,
    'Identity MAU overage': mauOverage * plans.supabaseMauOverage,
    'Fan-out machines (Fly performance-2x, HA)':
      fanoutMachines * plans.flyPerformance2x,
    'Fan-out egress (Fly, 500 B/delivery)': Math.max(
      0,
      totalGb - plans.supabaseEgressIncludedGb,
    ) * plans.flyEgressPerGb,
    'Database disk above 8 GB': 12 * plans.supabaseDiskPerGb,
    'Logging (Better Stack Nano, 40 GB)': plans.betterStackNano,
    'Email (SES, 100k/month)': 100 * plans.sesPerThousand,
    'Push (FCM/APNs)': 0,
    'Map tiles (self-hosted CDN + compute)':
      mapStorageGb * plans.cdnPerGb + plans.mapCompute,
    'Managed operations (0.05 FTE)': plans.managedOpsCad / FX,
  };
  const usd = Object.values(rows).reduce((sum, value) => sum + value, 0);
  return {
    buses,
    peakViewers,
    baselineViewers,
    mau,
    peakEgressTb: Number((peakGb / 1000).toFixed(2)),
    baselineEgressTb: Number((baselineGb / 1000).toFixed(2)),
    totalEgressTb: Number((totalGb / 1000).toFixed(2)),
    mapSessionsMillions: Number((mapSessions / 1e6).toFixed(1)),
    usd: cad(usd),
    cad: cad(USD(usd)),
    rows: Object.fromEntries(
      Object.entries(rows).map(([key, value]) => [key, cad(USD(value))]),
    ),
  };
}

const results = scenarios.map(model);
console.log(
  JSON.stringify(
    {
      dated: '2026-11-30',
      fxUsdCad: FX,
      fxSource: 'Bank of Canada FXUSDCAD, 2026-11-27',
      assumptions: {
        updatesPerViewerHour,
        bytesPerDelivery,
        peakHoursPerDay,
        baselineHoursPerDay,
        daysPerMonth,
        mapSessionMb: plans.mapSessionMb,
        note:
          'Baseline is 20% of the peak concurrent audience for six hours; peak is the full audience for two hours. Identity MAU is the peak audience plus 2% staff. Map sessions are one per guardian per day and use a self-hosted CDN budget, not a metered MapTiler/Mapbox plan.',
      },
      results,
      excluded: [
        'Supabase PITR add-on (quoted separately)',
        'One-time migration rehearsal and rollback effort',
        'Licensed map provider metered at $2.50/1k sessions (would add about CAD 53,000/month at 10,000 buses)',
        'Paid load-generation capacity',
      ],
    },
    null,
    2,
  ),
);
