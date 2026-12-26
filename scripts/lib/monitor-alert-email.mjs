const RECIPIENT = 'info@safebus.kids';
const WINDOW_MS = 6 * 60 * 60 * 1_000;
const DETAILS = {
  database_quota_70: {
    subject: 'SafeBus alert: database reached 70% of Pro disk budget',
    text: 'The database alone reached 5.6 GB of the included 8 GB Pro disk budget. Check total disk usage, WAL and scheduler history in Supabase. Actual disk usage can be higher.',
  },
  database_quota_85: {
    subject: 'SafeBus alert: database reached 85% of Pro disk budget',
    text: 'The database alone reached 6.8 GB of the included 8 GB Pro disk budget. Check total disk usage, WAL and cleanup progress now. Do not truncate records or change billing. Follow the reviewed storage recovery procedure.',
  },
  database_restricted: {
    subject: 'SafeBus alert: Supabase service restricted',
    text: 'The provider returned HTTP 402. Check organization usage and the dashboard restriction notice. This does not identify which quota was exceeded.',
  },
  database_quota_unavailable: {
    subject: 'SafeBus alert: database allocation check unavailable',
    text: 'No verified database allocation signal was available. Check the protected quota probe, service configuration and Supabase health.',
  },
  app_database: {
    subject: 'SafeBus alert: production database check failed',
    text: 'The read-only aggregate production database probe did not return a verified response. This is an operations signal, not proof that every user is offline. Review Supabase project health and the application-monitor runbook.',
  },
  app_gps_freshness: {
    subject: 'SafeBus alert: active-trip GPS signal needs attention',
    text: 'An eligible active trip may lack a recent recorded position, or the privacy-safe freshness probe was unverifiable. Trips recently started, paused, completed or cancelled are not counted as stale. Confirm current conditions using authorized district operations.',
  },
  app_email_backlog: {
    subject: 'SafeBus alert: notification email queue needs attention',
    text: 'The aggregate email delivery backlog is old or could not be checked. Inspect the scheduled dispatcher and the authorized delivery-health controls. Do not infer individual delivery outcomes from this alert.',
  },
  app_push_backlog: {
    subject: 'SafeBus alert: notification push queue needs attention',
    text: 'The aggregate push delivery backlog is old or could not be checked. Inspect the push worker and provider health using authorized operations tools.',
  },
  app_delivery_failures: {
    subject: 'SafeBus alert: recent notification delivery failures',
    text: 'The aggregate count of recent failed email/push deliveries exceeded the preliminary monitoring threshold, or delivery health could not be verified. Review notification incidents without reproducing recipient or student data.',
  },
  app_map_tiles: {
    subject: 'SafeBus alert: Geoapify map tile probe failed',
    text: 'The fixed read-only Geoapify basemap tile probe failed or could not be verified. Public map configuration alone does not establish map tile availability. Confirm provider restrictions and retain list/status fallback.',
  },
  // These templates are intentionally inert until reviewed Geoapify
  // project-wide statistics are available to a trusted operator.
  geoapify_quota_70: {
    subject: 'SafeBus alert: Geoapify project quota reached 70%',
    text: 'Verified Geoapify project-wide credit usage reached at least 70% of the current daily credit allowance. Review the Geoapify project Statistics and plan, all keys sharing the project quota, expected pilot demand and provider terms. This notice is not proof of an outage.',
  },
  geoapify_quota_90: {
    subject: 'SafeBus alert: Geoapify project quota reached 90%',
    text: 'Verified Geoapify project-wide credit usage reached at least 90% of the current daily credit allowance. Investigate project-level credit usage, competing keys, current plan and SafeBus map degradation. Do not rotate keys, buy a plan or route traffic to an unapproved provider without review.',
  },
  retention_backlog: {
    subject: 'SafeBus alert: retention disposal backlog needs attention',
    text: 'The approved retention worker completed its bounded deletion attempt but the final batch reached its per-class limit. More eligible records may remain. Inspect retention_lifecycle_completed counts, saturated state, privacy holds, backlog age and subsequent runs. Do not bypass preservation, enable additional deletions or increase limits without a reviewed change.',
  },
  retention_lifecycle: {
    subject: 'SafeBus alert: records retention needs attention',
    text: 'The scoped operational-record retention worker failed. Review the retention-lifecycle-scheduled function logs and the protected database release. Preserve existing legal holds. This alert does not mean customer records were deleted. Retention logs: https://app.netlify.com/projects/bussafe/functions/retention-lifecycle-scheduled',
  },
  public_health: {
    subject: 'SafeBus alert: public health needs attention',
    text: 'A SafeBus public health observation failed. Review the landing page, security headers, login shell and map configuration checks. This observation alone does not establish the cause or extent of an outage.',
  },
  monitor_heartbeat: {
    subject: 'SafeBus alert: monitoring completion could not be recorded',
    text: 'The production monitor could not save its completion signal. Inspect production-health-scheduled logs and Netlify Blobs. The independent monitoring-status check may report unavailable until a fresh successful observation is recorded.',
  },
};

// Fixed recipient and templates only. No student data, response bodies or secrets.
// Resend retains idempotency keys for 24h. A stable payload/key per six-hour UTC
// window and check suppresses duplicate mail across retries and cold starts.
export async function sendMonitorAlerts({
  checks,
  env = process.env,
  now = Date.now(),
  fetchImpl = fetch,
} = {}) {
  if (!Array.isArray(checks) || !Number.isFinite(now) || now < 0)
    throw new Error('MONITOR_ALERT_INVALID_INPUT');
  const failed = [
    ...new Set(checks.filter((check) => check?.result === 'fail').map((check) => check.check)),
  ];
  if (failed.some((check) => !Object.hasOwn(DETAILS, check)))
    throw new Error('MONITOR_ALERT_INVALID_INPUT');
  if (!failed.length) return { result: 'not_needed' };
  const apiKey = env.SAFEBUS_EMAIL_PROVIDER_API_KEY;
  const from = env.SAFEBUS_EMAIL_FROM;
  if (
    typeof apiKey !== 'string' ||
    !apiKey.trim() ||
    /[\r\n]/.test(apiKey) ||
    typeof from !== 'string' ||
    !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(from)
  )
    throw new Error('MONITOR_ALERT_CONFIGURATION_MISSING');
  const bucket = Math.floor(now / WINDOW_MS);
  const windowStart = new Date(bucket * WINDOW_MS).toISOString();
  const outcomes = await Promise.allSettled(
    failed.map(async (check) => {
      const { subject, text } = DETAILS[check];
      try {
        const response = await fetchImpl('https://api.resend.com/emails', {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(5_000),
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
            'Idempotency-Key': `safebus-monitor-v2/${check}/${bucket}`,
          },
          body: JSON.stringify({
            from: `SafeBus operations <${from}>`,
            to: [RECIPIENT],
            subject,
            text: `${text}\n\nObservation window starts: ${windowStart}\nMonitor logs: https://app.netlify.com/projects/bussafe/functions/production-health-scheduled\nManual diagnostics: https://github.com/Davinder498/SafeBus-GLM/actions/workflows/production-health.yml\n\nRepeated failures of this check share one email per six-hour UTC window. Check the current logs before taking action. No automatic recovery email is sent.`,
          }),
        });
        if (!response.ok) throw new Error('provider_error');
        const data = await response.json();
        if (typeof data?.id !== 'string' || !data.id.trim()) throw new Error('provider_error');
      } catch {
        throw new Error('MONITOR_ALERT_DELIVERY_FAILED');
      }
    }),
  );
  if (outcomes.some((outcome) => outcome.status === 'rejected'))
    throw new Error('MONITOR_ALERT_DELIVERY_FAILED');
  // Accepted by provider, not proof of delivery to the recipient's inbox.
  return { result: 'accepted', checks: failed };
}
