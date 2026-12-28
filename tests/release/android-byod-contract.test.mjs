import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

async function source(path) {
  return readFile(new URL(`../../${path}`, import.meta.url), 'utf8');
}

test('Android build cache hashes the shared student scanner and mobile sources', () => {
  const plan = JSON.parse(
    execFileSync(
      process.execPath,
      [
        fileURLToPath(new URL('../../node_modules/turbo/bin/turbo', import.meta.url)),
        'run',
        'build',
        '--filter=@safebus/mobile',
        '--dry=json',
      ],
      {
        cwd: fileURLToPath(new URL('../../', import.meta.url)),
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
      },
    ),
  );
  const mobile = plan.tasks.find((task) => task.taskId === '@safebus/mobile#build');
  assert.ok(mobile, 'mobile build is planned');
  const inputs = Object.keys(mobile.inputs).map((path) => path.replaceAll('\\', '/'));
  assert.ok(
    inputs.includes('../web/src/components/driver/StudentQrScanner.tsx'),
    'shared scanner is hashed',
  );
  assert.ok(inputs.includes('../web/src/index.css'), 'shared styles are hashed');
  assert.ok(inputs.includes('src/main.tsx'), 'default mobile inputs remain hashed');
  assert.ok(
    mobile.resolvedTaskDefinition.outputs.includes('dist/**'),
    'mobile output caching is retained',
  );
});

test('Android uses the reviewed personal-device registration contract', async () => {
  const [migration, bridge, types] = await Promise.all([
    source('supabase/migrations/0090_phase7_byod_android_tracking.sql'),
    source('apps/mobile/src/native/driverTracking.ts'),
    source('packages/types/src/database.generated.ts'),
  ]);

  assert.match(migration, /ownership in \('company_owned', 'personal'\)/);
  assert.match(migration, /p_notice_version is distinct from 'driver-location-byod-v1'/);
  assert.match(migration, /ownership = 'personal'/);
  assert.match(
    migration,
    /revoke execute on function public\.register_android_tracking_device[\s\S]+from authenticated/,
  );
  assert.match(
    migration,
    /alter function public\.register_android_tracking_device[\s\S]+set schema safebus_private/,
  );
  assert.match(bridge, /rpc\('register_android_byod_tracking_device'/);
  assert.doesNotMatch(bridge, /p_ownership:\s*'company_owned'/);
  assert.match(types, /register_android_byod_tracking_device/);
  assert.match(migration, /create or replace function public\.revoke_driver_tracking_devices/);
  assert.match(migration, /perform public\.enforce_mfa_if_required\(\)/);
  assert.match(migration, /driver\.tracking_devices_revoked/);
});

test('background location disclosure precedes native permission preparation', async () => {
  const [scanner, disclosure, plugin] = await Promise.all([
    source('apps/web/src/components/driver/BusQrStartScanner.tsx'),
    source('apps/web/src/lib/driverLocationDisclosure.ts'),
    source(
      'apps/mobile/android/app/src/main/java/com/safebusalberta/app/tracking/DriverTrackingPlugin.java',
    ),
  ]);

  assert.match(disclosure, /collects precise location data/i);
  assert.match(disclosure, /app is closed or not in use/i);
  assert.ok(
    scanner.indexOf("setState('location-disclosure')") < scanner.indexOf('native.prepare()'),
  );
  assert.match(scanner, /Continue and allow location/);
  assert.match(plugin, /"always"\.equals\(permissionState\(\)\)/);
  assert.match(plugin, /NOTIFICATION_PERMISSION_REQUIRED/);
});

test('active Android trips use a three-second cadence while the server fallback stays compatible', async () => {
  const [cadence, service, migration, webFallback] = await Promise.all([
    source(
      'apps/mobile/android/app/src/main/java/com/safebusalberta/app/tracking/TrackingCadence.java',
    ),
    source(
      'apps/mobile/android/app/src/main/java/com/safebusalberta/app/tracking/DriverTrackingService.java',
    ),
    source('supabase/migrations/0113_fixed_three_second_driver_location_cadence.sql'),
    source('apps/web/src/hooks/useDriverLocationSharing.ts'),
  ]);

  assert.match(cadence, /ACTIVE_TRIP_INTERVAL_MS\s*=\s*3_000L/);
  assert.match(service, /requestLocationUpdates\(provider, LOCATION_PING_INTERVAL_MS, 0f, this\)/);
  assert.doesNotMatch(service, /response\.optLong\("nextPingInMs"/);
  assert.match(migration, /'nextPingInMs', 3000/);
  assert.match(migration, /v_next_ms := 3000/);
  assert.match(webFallback, /MIN_UPDATE_INTERVAL_MS\s*=\s*3_000/);
});

test('one Android binary remains role-scoped for guardians and drivers', async () => {
  const [routes, sdk, manifest, gradle, workflow] = await Promise.all([
    source('apps/mobile/src/routes/router.tsx'),
    source('apps/mobile/android/variables.gradle'),
    source('apps/mobile/android/app/src/main/AndroidManifest.xml'),
    source('apps/mobile/android/app/build.gradle'),
    source('.github/workflows/release-android.yml'),
  ]);

  assert.match(routes, /allowedRoles=\{\['driver'\]\}/);
  assert.match(routes, /allowedRoles=\{\['guardian'\]\}/);
  assert.match(sdk, /targetSdkVersion = 36/);
  assert.match(manifest, /android:foregroundServiceType="location"/);
  assert.doesNotMatch(manifest, /FOREGROUND_SERVICE_DATA_SYNC|location\|dataSync/);
  assert.match(manifest, /android:allowBackup="false"/);
  assert.match(manifest, /android:dataExtractionRules="@xml\/data_extraction_rules"/);
  assert.match(gradle, /SAFEBUS_ANDROID_VERSION_CODE/);
  assert.match(workflow, /version_code:[\s\S]*required: true/);
  assert.match(workflow, /version_name:[\s\S]*required: true/);
  assert.match(workflow, /SAFEBUS_ANDROID_VERSION_CODE: \$\{\{ inputs\.version_code \}\}/);
  assert.match(workflow, /SAFEBUS_ANDROID_VERSION_NAME: \$\{\{ inputs\.version_name \}\}/);
  assert.match(workflow, /SAFEBUS_REQUIRE_RELEASE_SIGNING: true/);
  assert.match(workflow, /bundleRelease/);
  assert.match(workflow, /jarsigner -verify -verbose -certs/);
  assert.match(workflow, /grep -q "jar verified\."/);
  assert.match(workflow, /grep -qi "jar is unsigned"/);
  assert.doesNotMatch(workflow, /SAFEBUS_ANDROID_KEYSTORE_BASE64:\s*[^$\n]/);
});

test('tenant administrators have an audited lost-phone revocation path', async () => {
  const [service, page, migration] = await Promise.all([
    source('apps/web/src/services/adminPeopleService.ts'),
    source('apps/web/src/pages/AdminDriverDetailPage.tsx'),
    source('supabase/migrations/0090_phase7_byod_android_tracking.sql'),
  ]);

  assert.match(service, /rpc\('revoke_driver_tracking_devices'/);
  assert.match(page, /Revoke phone tracking/);
  assert.match(page, /does not\s+inspect or erase any\s+personal content/);
  assert.match(migration, /current_user_role\(\) <> 'tenant_admin'/);
  assert.match(migration, /revoke_all_user_sessions\(p_profile_id\)/);
  assert.match(migration, /driver\.tracking_devices_revoked/);
});
