import { mockTablePage } from './fixtures/postgrest';
import { expect, test, type Page, type Route } from '@playwright/test';

const tenantId = '22222222-2222-2222-2222-222222222222';
const busId = '33333333-3333-3333-3333-333333333333';
const serviceId = '44444444-4444-4444-4444-444444444444';
const profile = {
  id: '11111111-1111-1111-1111-111111111111',
  tenant_id: tenantId,
  school_id: null,
  full_name: 'Bus Admin',
  email: 'bus-admin@example.test',
  role: 'tenant_admin',
  status: 'active',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

const bus = {
  id: busId,
  tenant_id: tenantId,
  school_id: null,
  school_name: null,
  bus_number: 'AF02',
  fleet_number: 'FLEET-102',
  license_plate: 'CPK1452',
  capacity: 50,
  status: 'active',
  created_at: '2026-07-20T00:00:00Z',
  updated_at: '2026-07-20T00:00:00Z',
};

async function mockBusWorkspace(
  page: Page,
  options: {
    includeExpired?: boolean;
    serviceEndDate?: string;
    fleetNumber?: string | null;
  } = {},
) {
  let routeEnded = false;
  let expiredRouteClosed = false;
  let expiredRouteRenewed = false;
  let renewedRouteEffectiveFrom = '2099-02-01';
  let renewedRouteEffectiveTo: string | null = null;
  let hasActiveQr = false;
  let routeEffectiveTo: string | null = options.serviceEndDate ?? null;
  let studentStatus: 'active' | 'inactive' | 'archived' = 'active';
  let studentEffectiveTo: string | null = null;
  let addedStudentStatus: 'active' | 'archived' | null = null;
  let expiredStudentStatus: 'active' | 'inactive' | 'archived' = 'active';
  let expiredStudentEffectiveTo = '2000-01-31';
  let plannedDriverId = 'driver-1';
  let plannedServiceId = serviceId;
  let plannedBusId = busId;
  let plannedBusNumber = bus.bus_number;
  let plannedDriverEffectiveFrom = '2026-01-01';
  let plannedDriverEffectiveTo: string | null = null;
  let plannedDriverReplaced = false;
  const routeAssignments = [
    {
      id: serviceId,
      tenant_id: tenantId,
      bus_id: busId,
      route_id: 'route-current',
      route_trip_pattern_id: 'pattern-current',
      trip_type: 'morning',
      effective_from: '2026-01-01',
      effective_to: null,
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      route_name: 'Downtown',
      route_code: 'DR02',
      route_status: 'active',
      trip_name: 'Outbound',
      direction: 'forward',
      has_active_trip: false,
    },
    {
      id: 'service-return',
      tenant_id: tenantId,
      bus_id: busId,
      route_id: 'route-current',
      route_trip_pattern_id: 'pattern-return',
      trip_type: 'evening',
      effective_from: '2026-01-01',
      effective_to: null,
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      route_name: 'Downtown',
      route_code: 'DR02',
      route_status: 'active',
      trip_name: 'Return',
      direction: 'reverse',
      has_active_trip: false,
    },
    {
      id: 'service-upcoming',
      tenant_id: tenantId,
      bus_id: busId,
      route_id: 'route-upcoming',
      route_trip_pattern_id: 'pattern-upcoming',
      trip_type: 'evening',
      effective_from: '2099-01-01',
      effective_to: null,
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      route_name: 'Future Route',
      route_code: 'FR01',
      route_status: 'active',
      trip_name: 'Return',
      direction: 'reverse',
      has_active_trip: false,
    },
    {
      id: 'service-history',
      tenant_id: tenantId,
      bus_id: busId,
      route_id: 'route-history',
      route_trip_pattern_id: 'pattern-history',
      trip_type: 'morning',
      effective_from: '2025-01-01',
      effective_to: '2025-06-01',
      status: 'inactive',
      created_at: '2025-01-01T00:00:00Z',
      updated_at: '2025-06-01T00:00:00Z',
      route_name: 'Old Route',
      route_code: 'OLD1',
      route_status: 'inactive',
      trip_name: 'Old Outbound',
      direction: 'forward',
      has_active_trip: false,
    },
    ...(options.includeExpired
      ? [
          {
            id: 'service-expired',
            tenant_id: tenantId,
            bus_id: busId,
            route_id: 'route-expired',
            route_trip_pattern_id: 'pattern-expired',
            trip_type: 'morning',
            effective_from: '2000-01-01',
            effective_to: '2000-01-31',
            status: 'active',
            created_at: '2000-01-01T00:00:00Z',
            updated_at: '2000-01-31T00:00:00Z',
            route_name: 'Expired Route',
            route_code: 'EXP1',
            route_status: 'active',
            trip_name: 'Expired Outbound',
            direction: 'forward' as const,
            has_active_trip: false,
          },
        ]
      : []),
  ];
  const drivers = [
    {
      id: 'driver-1',
      tenant_id: tenantId,
      profile_id: 'driver-profile-1',
      employee_number: null,
      phone: '4035550101',
      license_number: 'AB-1',
      license_issue_date: '2025-01-01',
      license_expiry_date: '2028-01-01',
      license_class: '2',
      address_line1: '1 Main St',
      address_line2: null,
      city: 'Calgary',
      province: 'AB',
      postal_code: 'T1T 1T1',
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
    {
      id: 'driver-2',
      tenant_id: tenantId,
      profile_id: 'driver-profile-2',
      employee_number: null,
      phone: '4035550102',
      license_number: 'AB-2',
      license_issue_date: '2025-01-01',
      license_expiry_date: '2028-01-01',
      license_class: '2',
      address_line1: '2 Main St',
      address_line2: null,
      city: 'Calgary',
      province: 'AB',
      postal_code: 'T1T 1T2',
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
  ];
  const driverProfiles = [
    {
      ...profile,
      id: 'driver-profile-1',
      full_name: 'Driver One',
      email: 'one@example.test',
      role: 'driver',
    },
    {
      ...profile,
      id: 'driver-profile-2',
      full_name: 'Driver Two',
      email: 'two@example.test',
      role: 'driver',
    },
  ];

  await page.addInitScript(
    ({ user }) => {
      const session = {
        access_token: [
          'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
          'eyJzdWIiOiIwMDAwMDAwMC0wMDAwLTAwMDAtMDAwMC0wMDAwMDAwMDAwMDAiLCJyb2xlIjoiYXV0aGVudGljYXRlZCIsImFhbCI6ImFhbDIiLCJhbXIiOlt7Im1ldGhvZCI6InRvdHAiLCJ0aW1lc3RhbXAiOjQxMDI0NDAwMDB9XSwiZXhwIjo0MTAyNDQ0ODAwfQ',
          'smoke-test-signature',
        ].join('.'),
        refresh_token: 'test',
        token_type: 'bearer',
        expires_in: 3600,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        user: {
          id: user.id,
          email: user.email,
          aud: 'authenticated',
          role: 'authenticated',
          app_metadata: { provider: 'email' },
          user_metadata: {},
          created_at: user.created_at,
        },
      };
      for (const key of [
        'supabase.auth.token',
        'sb-placeholder-auth-token',
        'sb-bppmqykkbhrmotcybxrh-auth-token',
        'sb-localhost-auth-token',
      ]) {
        window.localStorage.setItem(key, JSON.stringify(session));
      }
    },
    { user: profile },
  );

  await page.route('**/*', async (route: Route) => {
    const url = new URL(route.request().url());
    const mockJson = (data: unknown) => JSON.stringify(Array.isArray(data) ? mockTablePage(route.request(), data) : data);
    if (!url.hostname.endsWith('.supabase.co')) return route.fallback();
    const path = url.pathname;
    const method = route.request().method();
    if (path.endsWith('/get_bus_subscription_access')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson({ eligible: true, limit: 10, active: 1 }),
      });
    }
    if (path.startsWith('/auth/v1/')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson(
          path.endsWith('/user')
            ? { id: profile.id, email: profile.email, role: 'authenticated', aud: 'authenticated' }
            : {},
        ),
      });
    }
    if (path.includes('/rpc/get_admin_bus_workspace')) {
      const currentRoutes = routeAssignments.map((item) =>
        item.id === serviceId || item.id === 'service-return'
          ? {
              ...item,
              effective_to: routeEffectiveTo,
              status: routeEnded ? ('inactive' as const) : item.status,
            }
          : item.id === 'service-expired'
            ? { ...item, status: expiredRouteClosed ? ('inactive' as const) : item.status }
            : item,
      );
      if (expiredRouteRenewed) {
        const source = routeAssignments.find((item) => item.id === 'service-expired');
        if (source) {
          currentRoutes.push({
            ...source,
            id: 'service-renewed',
            effective_from: renewedRouteEffectiveFrom,
            effective_to: renewedRouteEffectiveTo,
            status: 'active',
            created_at: '2026-08-03T00:00:00Z',
            updated_at: '2026-08-03T00:00:00Z',
          });
        }
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson({
          bus: {
            ...bus,
            fleet_number: 'fleetNumber' in options ? options.fleetNumber : bus.fleet_number,
          },
          routeAssignments: currentRoutes,
          driverAssignments: [
            {
              id: plannedDriverReplaced ? 'assignment-2' : 'assignment-1',
              tenant_id: tenantId,
              driver_id: plannedDriverId,
              bus_id: busId,
              route_id: 'route-current',
              route_trip_pattern_id: 'pattern-current',
              bus_route_assignment_id: serviceId,
              trip_type: 'morning',
              status: routeEnded ? 'inactive' : 'active',
              effective_from: plannedDriverEffectiveFrom,
              effective_to: plannedDriverEffectiveTo,
              created_at: '2026-01-01T00:00:00Z',
              updated_at: '2026-01-01T00:00:00Z',
              driver_name: plannedDriverId === 'driver-2' ? 'Driver Two' : 'Driver One',
              driver_email:
                plannedDriverId === 'driver-2' ? 'two@example.test' : 'one@example.test',
              has_active_trip: false,
            },
            ...(plannedDriverReplaced
              ? [
                  {
                    id: 'assignment-1',
                    tenant_id: tenantId,
                    driver_id: 'driver-1',
                    bus_id: busId,
                    route_id: 'route-current',
                    route_trip_pattern_id: 'pattern-current',
                    bus_route_assignment_id: serviceId,
                    trip_type: 'morning',
                    status: 'inactive' as const,
                    effective_from: '2026-01-01',
                    effective_to: null,
                    created_at: '2026-01-01T00:00:00Z',
                    updated_at: '2026-08-30T00:00:00Z',
                    driver_name: 'Driver One',
                    driver_email: 'one@example.test',
                    has_active_trip: false,
                  },
                ]
              : []),
          ],
          studentAssignments: [
            {
              id: 'student-assignment-1',
              tenant_id: tenantId,
              student_id: 'student-1',
              bus_route_assignment_id: serviceId,
              route_trip_pattern_id: 'pattern-current',
              pickup_stop_id: 'stop-1',
              dropoff_stop_id: 'stop-2',
              effective_from: '2026-01-01',
              effective_to: studentEffectiveTo,
              status: routeEnded ? 'inactive' : studentStatus,
              created_at: '2026-01-01T00:00:00Z',
              updated_at: '2026-01-01T00:00:00Z',
              student_name: 'Avery Johnson',
              pickup_stop_name: 'First Stop',
              dropoff_stop_name: 'Last Stop',
            },
            {
              id: 'student-assignment-return',
              tenant_id: tenantId,
              student_id: 'student-1',
              bus_route_assignment_id: 'service-return',
              route_trip_pattern_id: 'pattern-return',
              pickup_stop_id: 'stop-2',
              dropoff_stop_id: 'stop-1',
              effective_from: '2026-01-01',
              effective_to: studentEffectiveTo,
              status: routeEnded ? 'inactive' : studentStatus,
              created_at: '2026-01-01T00:00:00Z',
              updated_at: '2026-01-01T00:00:00Z',
              student_name: 'Avery Johnson',
              pickup_stop_name: 'Last Stop',
              dropoff_stop_name: 'First Stop',
            },
            ...(addedStudentStatus === 'active'
              ? [
                  {
                    id: 'student-assignment-2',
                    tenant_id: tenantId,
                    student_id: 'student-2',
                    bus_route_assignment_id: serviceId,
                    route_trip_pattern_id: 'pattern-current',
                    pickup_stop_id: 'stop-1',
                    dropoff_stop_id: 'stop-2',
                    effective_from: '2026-08-03',
                    effective_to: null,
                    status: 'active' as const,
                    created_at: '2026-08-03T00:00:00Z',
                    updated_at: '2026-08-03T00:00:00Z',
                    student_name: 'Morgan Lee',
                    pickup_stop_name: 'First Stop',
                    dropoff_stop_name: 'Last Stop',
                  },
                  {
                    id: 'student-assignment-2-return',
                    tenant_id: tenantId,
                    student_id: 'student-2',
                    bus_route_assignment_id: 'service-return',
                    route_trip_pattern_id: 'pattern-return',
                    pickup_stop_id: 'stop-2',
                    dropoff_stop_id: 'stop-1',
                    effective_from: '2026-08-03',
                    effective_to: null,
                    status: 'active' as const,
                    created_at: '2026-08-03T00:00:00Z',
                    updated_at: '2026-08-03T00:00:00Z',
                    student_name: 'Morgan Lee',
                    pickup_stop_name: 'Last Stop',
                    dropoff_stop_name: 'First Stop',
                  },
                ]
              : []),
            ...(options.includeExpired
              ? [
                  {
                    id: 'student-assignment-expired',
                    tenant_id: tenantId,
                    student_id: 'student-expired',
                    bus_route_assignment_id: 'service-expired',
                    route_trip_pattern_id: 'pattern-expired',
                    pickup_stop_id: 'stop-1',
                    dropoff_stop_id: 'stop-2',
                    effective_from: '2000-01-01',
                    effective_to: expiredStudentEffectiveTo,
                    status: expiredStudentStatus,
                    created_at: '2000-01-01T00:00:00Z',
                    updated_at: '2000-01-31T00:00:00Z',
                    student_name: 'Expired Student',
                    pickup_stop_name: 'First Stop',
                    dropoff_stop_name: 'Last Stop',
                  },
                ]
              : []),
          ],
        }),
      });
    }
    if (path.includes('/rpc/admin_set_bus_route_service')) {
      const body = route.request().postDataJSON() as {
        p_route_id: string;
        p_effective_from: string;
        p_effective_to?: string | null;
        p_existing_assignment_ids?: string[];
      };
      if (
        body.p_route_id === 'route-expired' &&
        (body.p_existing_assignment_ids?.length ?? 0) === 0
      ) {
        expiredRouteClosed = true;
        expiredRouteRenewed = true;
        renewedRouteEffectiveFrom = body.p_effective_from;
        renewedRouteEffectiveTo = body.p_effective_to ?? null;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: mockJson([
            {
              ...routeAssignments.find((item) => item.id === 'service-expired'),
              id: 'service-renewed',
              effective_from: renewedRouteEffectiveFrom,
              effective_to: renewedRouteEffectiveTo,
              status: 'active',
            },
          ]),
        });
      }
      routeEffectiveTo = body.p_effective_to ?? null;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson(
          routeAssignments.slice(0, 2).map((assignment) => ({
            ...assignment,
            effective_from: body.p_effective_from,
            effective_to: routeEffectiveTo,
          })),
        ),
      });
    }
    if (path.includes('/rpc/get_admin_bus_services')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson([
          ...routeAssignments.slice(0, 3).map((assignment) => ({
            ...assignment,
            bus_number: bus.bus_number,
          })),
          {
            ...routeAssignments[0],
            id: 'service-alternate-bus',
            bus_id: 'bus-alternate',
            bus_number: 'AF03',
          },
        ]),
      });
    }
    if (path.includes('/rest/v1/driver_route_assignments') && method === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson([
          {
            id: plannedDriverReplaced ? 'assignment-2' : 'assignment-1',
            tenant_id: tenantId,
            driver_id: plannedDriverId,
            bus_id: plannedBusId,
            route_id: 'route-current',
            route_trip_pattern_id: 'pattern-current',
            bus_route_assignment_id: plannedServiceId,
            trip_type: 'morning',
            status: 'active',
            effective_from: plannedDriverEffectiveFrom,
            effective_to: plannedDriverEffectiveTo,
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-08-30T00:00:00Z',
            bus: { bus_number: plannedBusNumber, license_plate: 'CPK1452' },
            route: { route_name: 'Downtown', route_code: 'DR02' },
            trip_pattern: { display_name: 'Outbound', direction: 'forward' },
          },
          ...(plannedDriverReplaced
            ? [
                {
                  id: 'assignment-1',
                  tenant_id: tenantId,
                  driver_id: 'driver-1',
                  bus_id: busId,
                  route_id: 'route-current',
                  route_trip_pattern_id: 'pattern-current',
                  bus_route_assignment_id: serviceId,
                  trip_type: 'morning',
                  status: 'inactive',
                  effective_from: '2026-01-01',
                  effective_to: null,
                  created_at: '2026-01-01T00:00:00Z',
                  updated_at: '2026-08-30T00:00:00Z',
                  bus: { bus_number: bus.bus_number, license_plate: bus.license_plate },
                  route: { route_name: 'Downtown', route_code: 'DR02' },
                  trip_pattern: { display_name: 'Outbound', direction: 'forward' },
                },
              ]
            : []),
        ]),
      });
    }
    if (path.includes('/rpc/admin_set_driver_bus_assignment')) {
      const body = route.request().postDataJSON() as {
        p_driver_id: string;
        p_bus_route_assignment_id: string;
        p_effective_from: string;
        p_effective_to?: string | null;
        p_existing_assignment_id?: string | null;
      };
      plannedDriverId = body.p_driver_id;
      plannedServiceId = body.p_bus_route_assignment_id;
      plannedBusId = plannedServiceId === 'service-alternate-bus' ? 'bus-alternate' : busId;
      plannedBusNumber = plannedServiceId === 'service-alternate-bus' ? 'AF03' : bus.bus_number;
      plannedDriverEffectiveFrom = body.p_effective_from;
      plannedDriverEffectiveTo = body.p_effective_to ?? null;
      plannedDriverReplaced = !!body.p_existing_assignment_id;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson({ id: 'assignment-2', status: 'active' }),
      });
    }
    if (path.includes('/rpc/admin_end_bus_route_service')) {
      const body = route.request().postDataJSON() as {
        p_assignment_ids?: string[];
      };
      if (body.p_assignment_ids?.includes('service-expired')) {
        expiredRouteClosed = true;
        expiredStudentStatus = 'inactive';
      } else {
        routeEnded = true;
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }
    if (path.endsWith('/rpc/admin_set_student_bus_service_with_seat')) {
      const body = route.request().postDataJSON() as {
        p_student_id?: string;
        p_effective_to?: string | null;
      };
      if (body.p_student_id === 'student-2') {
        addedStudentStatus = 'active';
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: mockJson([
            { id: 'student-assignment-2', status: 'active' },
            { id: 'student-assignment-2-return', status: 'active' },
          ]),
        });
      }
      studentEffectiveTo = body.p_effective_to ?? null;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson([
          {
            id: 'student-assignment-1',
            effective_to: studentEffectiveTo,
            status: studentStatus,
          },
          {
            id: 'student-assignment-return',
            effective_to: studentEffectiveTo,
            status: studentStatus,
          },
        ]),
      });
    }
    if (path.includes('/rpc/admin_set_student_bus_service_status')) {
      const body = route.request().postDataJSON() as {
        p_assignment_ids?: string[];
        p_status?: 'active' | 'inactive' | 'archived';
      };
      const expired = body.p_assignment_ids?.includes('student-assignment-expired');
      const addedStudent = body.p_assignment_ids?.includes('student-assignment-2');
      if (addedStudent) {
        addedStudentStatus = body.p_status === 'archived' ? 'archived' : 'active';
      } else if (expired) {
        expiredStudentStatus = body.p_status ?? expiredStudentStatus;
      } else {
        studentStatus = body.p_status ?? studentStatus;
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson(
          (body.p_assignment_ids ?? []).map((id) => ({
            id,
            status: body.p_status,
          })),
        ),
      });
    }
    if (path.includes('/rpc/search_admin_students')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson([{ id: 'student-2', label: 'Morgan Lee', school_name: null }]),
      });
    }
    if (path.includes('/rpc/admin_update_bus_route_assignment')) {
      const body = route.request().postDataJSON() as { p_effective_to?: string | null };
      routeEffectiveTo = body.p_effective_to ?? null;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson({ ...routeAssignments[0], effective_to: routeEffectiveTo }),
      });
    }
    if (path.includes('/rpc/admin_renew_bus_route_assignment')) {
      const body = route.request().postDataJSON() as {
        p_effective_from: string;
        p_effective_to?: string | null;
      };
      expiredRouteClosed = true;
      expiredRouteRenewed = true;
      renewedRouteEffectiveFrom = body.p_effective_from;
      renewedRouteEffectiveTo = body.p_effective_to ?? null;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson({
          ...routeAssignments.find((item) => item.id === 'service-expired'),
          id: 'service-renewed',
          effective_from: renewedRouteEffectiveFrom,
          effective_to: renewedRouteEffectiveTo,
          status: 'active',
        }),
      });
    }
    if (path.includes('/rpc/get_admin_bus_qr_credential_status')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson([
          {
            bus_id: busId,
            has_active_credential: hasActiveQr,
            credential_status: hasActiveQr ? 'active' : null,
            credential_created_at: hasActiveQr ? '2026-08-01T12:00:00Z' : null,
          },
        ]),
      });
    }
    if (path.includes('/rpc/manage_bus_qr_credential')) {
      const body = route.request().postDataJSON() as { p_action?: string };
      hasActiveQr = body.p_action !== 'revoke';
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson([
          {
            bus_id: busId,
            credential_id: hasActiveQr ? 'credential-1' : null,
            status: hasActiveQr ? 'active' : 'revoked',
            raw_token: hasActiveQr ? `sbus_bus_v1_${'A'.repeat(43)}` : null,
            created_at: '2026-08-01T12:00:00Z',
          },
        ]),
      });
    }
    if (path.includes('/profiles')) {
      const single =
        (route.request().headers().accept ?? '').includes('object+json') ||
        url.searchParams.get('id')?.startsWith('eq.');
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson(single ? profile : [profile, ...driverProfiles]),
      });
    }
    if (path.includes('/rpc/admin_create_bus')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson(bus),
      });
    }
    if (path.includes('/rpc/admin_update_bus_with_fleet_number')) {
      const body = route.request().postDataJSON() as {
        p_fleet_number?: string;
      };
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson({ ...bus, fleet_number: body.p_fleet_number ?? bus.fleet_number }),
      });
    }
    if (path.includes('/rest/v1/bus_route_assignments') && method === 'PATCH') {
      const body = route.request().postDataJSON() as { effective_to?: string | null };
      routeEffectiveTo = body.effective_to ?? null;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson({ ...routeAssignments[0], ...body }),
      });
    }
    if (path.includes('/rest/v1/student_bus_assignments') && method === 'PATCH') {
      const body = route.request().postDataJSON() as {
        status?: 'active' | 'inactive' | 'archived';
        effective_to?: string | null;
      };
      const isExpiredAssignment = url.searchParams.get('id') === 'eq.student-assignment-expired';
      if (isExpiredAssignment) {
        expiredStudentStatus = body.status ?? expiredStudentStatus;
        if ('effective_to' in body) expiredStudentEffectiveTo = body.effective_to ?? '';
      } else {
        studentStatus = body.status ?? studentStatus;
        if ('effective_to' in body) studentEffectiveTo = body.effective_to ?? null;
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson({
          id: isExpiredAssignment ? 'student-assignment-expired' : 'student-assignment-1',
          ...body,
          status: isExpiredAssignment ? expiredStudentStatus : studentStatus,
          effective_to: isExpiredAssignment ? expiredStudentEffectiveTo : studentEffectiveTo,
        }),
      });
    }
    if (path.includes('/rest/v1/drivers')) {
      const single =
        (route.request().headers().accept ?? '').includes('object+json') ||
        url.searchParams.get('id')?.startsWith('eq.');
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson(single ? drivers[0] : drivers),
      });
    }
    if (path.includes('/rest/v1/routes')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson([
          {
            id: 'route-current',
            tenant_id: tenantId,
            school_id: null,
            route_name: 'Downtown',
            route_code: 'DR02',
            route_type: 'morning',
            route_kind: 'regular',
            map_color: '#2563EB',
            definition_status: 'ready',
            status: 'active',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          },
          ...(options.includeExpired
            ? [
                {
                  id: 'route-expired',
                  tenant_id: tenantId,
                  school_id: null,
                  route_name: 'Expired Route',
                  route_code: 'EXP1',
                  route_type: 'morning',
                  route_kind: 'regular',
                  map_color: '#2563EB',
                  definition_status: 'ready',
                  status: 'active',
                  created_at: '2000-01-01T00:00:00Z',
                  updated_at: '2000-01-01T00:00:00Z',
                },
              ]
            : []),
        ]),
      });
    }
    if (path.includes('/rest/v1/route_trip_patterns')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson([
          {
            id: 'pattern-current',
            tenant_id: tenantId,
            route_id: 'route-current',
            direction: 'forward',
            display_name: 'Outbound',
            status: 'active',
            schedule_review_required: false,
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          },
          {
            id: 'pattern-return',
            tenant_id: tenantId,
            route_id: 'route-current',
            direction: 'reverse',
            display_name: 'Return',
            status: 'active',
            schedule_review_required: false,
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          },
          ...(options.includeExpired
            ? [
                {
                  id: 'pattern-expired',
                  tenant_id: tenantId,
                  route_id: 'route-expired',
                  direction: 'forward',
                  display_name: 'Expired Outbound',
                  status: 'active',
                  schedule_review_required: false,
                  created_at: '2000-01-01T00:00:00Z',
                  updated_at: '2000-01-01T00:00:00Z',
                },
              ]
            : []),
        ]),
      });
    }
    if (path.includes('/rest/v1/route_stops')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mockJson([
          {
            id: 'stop-1',
            tenant_id: tenantId,
            route_id: 'route-current',
            stop_name: 'First Stop',
            stop_order: 1,
            status: 'active',
          },
          {
            id: 'stop-2',
            tenant_id: tenantId,
            route_id: 'route-current',
            stop_name: 'Last Stop',
            stop_order: 2,
            status: 'active',
          },
        ]),
      });
    }
    if (path.includes('/rest/v1/schools')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
}

test.describe('unified bus workspace', () => {
  test('keeps planned driver dates inside a finite bus service before submitting', async ({
    page,
  }) => {
    await mockBusWorkspace(page, { serviceEndDate: '2099-12-31' });
    let writes = 0;
    await page.route('**/rpc/admin_set_driver_bus_assignment', async (route) => {
      writes += 1;
      await route.fallback();
    });
    await page.goto(`/admin/buses/${busId}?tab=drivers`);
    await page
      .getByTestId(`driver-service-${serviceId}`)
      .getByRole('button', { name: 'Change planned driver' })
      .click();
    await expect(page.getByLabel('Effective to')).toHaveValue('2099-12-31');
    await page.getByLabel('Effective to').fill('2100-01-01');
    await page.getByRole('button', { name: 'Save planned assignment' }).click();
    await expect(
      page.getByText('Planned dates must stay within the selected bus service dates.'),
    ).toBeVisible();
    expect(writes).toBe(0);
    await page.getByLabel('Effective to').fill('2099-12-31');
    await page.getByRole('button', { name: 'Save planned assignment' }).click();
    await expect(page.getByText('Planned driver assignment updated.')).toBeVisible();
    expect(writes).toBe(1);
  });

  test('preserves the form and explains a missing backend helper without blaming the admin', async ({
    page,
  }) => {
    await mockBusWorkspace(page);
    await page.route('**/rpc/admin_set_driver_bus_assignment', (route) =>
      route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({
          code: '42883',
          message: 'function safebus_private.current_tenant_id() does not exist',
        }),
      }),
    );
    await page.goto(`/admin/buses/${busId}?tab=drivers`);
    await page
      .getByTestId(`driver-service-${serviceId}`)
      .getByRole('button', { name: 'Change planned driver' })
      .click();
    await page.getByLabel('Planned driver').selectOption('driver-2');
    await page.getByRole('button', { name: 'Save planned assignment' }).click();
    await expect(
      page.getByText('Planned assignments are temporarily unavailable. Please contact support.'),
    ).toBeVisible();
    await expect(page.getByLabel('Planned driver')).toHaveValue('driver-2');
    await expect(page.getByText('Planned driver assignment updated.')).toHaveCount(0);
  });

  test('creates bus details before unlocking assignment tabs', async ({ page }) => {
    await mockBusWorkspace(page);
    await page.goto('/admin/buses/new');

    await expect(page.getByRole('tab', { name: 'Routes' })).toBeDisabled();
    await expect(page.getByRole('tab', { name: 'Drivers' })).toBeDisabled();
    await expect(page.getByRole('tab', { name: 'Students' })).toBeDisabled();

    await page.getByLabel('Bus number').fill('AF02');
    await page.getByLabel('Fleet number (internal)').fill('FLEET-102');
    await page.getByLabel('License plate').fill('CPK1452');
    await page.getByLabel('Capacity').fill('50');
    const createRequest = page.waitForRequest((request) =>
      request.url().includes('/rpc/admin_create_bus'),
    );
    await page.getByRole('button', { name: 'Save bus' }).click();

    const request = await createRequest;
    expect(request.postDataJSON()).toMatchObject({
      p_bus_number: 'AF02',
      p_fleet_number: 'FLEET-102',
    });

    await expect(page).toHaveURL(new RegExp(`/admin/buses/${busId}\\?tab=routes`));
    await expect(page.getByRole('tab', { name: 'Routes' })).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Assign route', exact: true })).toBeVisible();
  });

  test('keeps a legacy bus operational and requires its fleet number on the next detail save', async ({
    page,
  }) => {
    await mockBusWorkspace(page, { fleetNumber: null });
    await page.goto(`/admin/buses/${busId}?tab=details`);

    await expect(
      page.getByText('Not assigned. Add a fleet number before saving these details.'),
    ).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Routes' })).toBeEnabled();
    await page.getByRole('button', { name: 'Save bus' }).click();
    await expect(
      page.getByText('Fleet number is required for transportation administration.'),
    ).toBeVisible();

    await page.getByLabel('Fleet number (internal)').fill('  Fleet   102  ');
    const updateRequest = page.waitForRequest((request) =>
      request.url().includes('/rpc/admin_update_bus_with_fleet_number'),
    );
    await page.getByRole('button', { name: 'Save bus' }).click();
    expect((await updateRequest).postDataJSON()).toMatchObject({
      p_bus_id: busId,
      p_fleet_number: 'Fleet 102',
    });
    await expect(page.getByText('Bus details updated.')).toBeVisible();
  });

  test('changes a planned driver, reloads history, and preserves the invite return path', async ({
    page,
  }) => {
    await mockBusWorkspace(page);
    await page.goto(`/admin/buses/${busId}?tab=drivers`);

    await expect(page.getByRole('heading', { name: 'Planned drivers' })).toBeVisible();
    const outbound = page.getByTestId(`driver-service-${serviceId}`);
    await expect(outbound).toContainText('Outbound');
    await expect(outbound).toContainText('Driver One');
    await outbound.getByRole('button', { name: 'Change planned driver' }).click();

    await page.getByLabel('Planned driver').selectOption('driver-2');
    await page.getByRole('button', { name: 'Save planned assignment' }).click();

    await expect(page.getByText('Planned driver assignment updated.')).toBeVisible();
    await expect(outbound).toContainText('Driver Two');
    await expect(outbound.getByRole('heading', { name: 'Planning history' })).toBeVisible();
    await expect(outbound).toContainText('Driver One');

    const returnService = page.getByTestId('driver-service-service-return');
    await returnService.getByRole('button', { name: 'Assign planned driver' }).click();
    await page.getByRole('button', { name: 'Invite driver' }).click();
    await expect(page).toHaveURL(/\/admin\/drivers\?invite=1&returnTo=/);
    expect(decodeURIComponent(new URL(page.url()).searchParams.get('returnTo') ?? '')).toContain(
      `/admin/buses/${busId}?tab=drivers&service=service-return`,
    );

    await page.goto(
      `/admin/buses/${busId}?tab=drivers&service=service-return&newDriverId=driver-2`,
    );
    await expect(page.getByLabel('Planned driver')).toHaveValue('driver-2');
  });

  test('edits a driver planned bus while retaining the route direction and reloads both records', async ({
    page,
  }) => {
    await mockBusWorkspace(page);
    await page.goto('/admin/drivers/driver-1');

    const plannedSection = page.getByTestId('driver-planned-assignments');
    await expect(plannedSection).toContainText('Bus AF02');
    await expect(plannedSection).toContainText('Outbound');
    const assignButton = plannedSection.getByRole('button', { name: 'Assign planned bus' });
    const revokeButton = page.getByTestId('admin-revoke-driver-tracking-devices');
    await expect(assignButton).toHaveCSS('white-space', 'nowrap');
    await expect(revokeButton).toHaveCSS('white-space', 'nowrap');
    expect(
      await assignButton.evaluate((element) => element.scrollWidth <= element.clientWidth),
    ).toBe(true);
    expect(
      await revokeButton.evaluate((element) => element.scrollWidth <= element.clientWidth),
    ).toBe(true);
    await plannedSection.getByRole('button', { name: 'Edit planned assignment' }).click();

    const serviceSelect = page.getByLabel('Planned bus service');
    await expect(serviceSelect.locator('option')).toHaveCount(3);
    await expect(serviceSelect.locator('option').filter({ hasText: 'Return' })).toHaveCount(0);
    await serviceSelect.selectOption('service-alternate-bus');
    await page.getByRole('button', { name: 'Save planned assignment' }).click();

    await expect(page.getByText('Planned bus assignment updated.')).toBeVisible();
    await expect(plannedSection).toContainText('Bus AF03');
    await expect(plannedSection.getByRole('heading', { name: 'Planning history' })).toBeVisible();
    await expect(plannedSection).toContainText('Bus AF02');
  });

  test('assigns, updates, and removes students through the bus roster', async ({ page }) => {
    // This scenario edits a current service and then assigns students to it.
    // Keep its 2026 service dates valid regardless of when CI runs.
    await page.clock.setFixedTime(new Date('2026-10-01T18:00:00Z'));
    await mockBusWorkspace(page);
    await page.goto(`/admin/buses/${busId}?tab=routes`);

    await expect(page.getByRole('heading', { name: 'Current' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Upcoming' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'History' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Assign route', exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Edit service' }).first().click();
    await expect(page.getByRole('heading', { name: 'Edit route service' })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Route', exact: true })).toBeDisabled();
    await page.getByLabel('Effective to').fill('2026-12-31');
    await page.getByRole('button', { name: 'Save route assignment' }).click();
    await expect(page.getByText('Route service updated.')).toBeVisible();

    await page.getByRole('tab', { name: 'Students' }).click();
    const studentRoster = page.getByRole('table', { name: 'Student roster for bus AF02' });
    await expect(studentRoster.getByRole('columnheader')).toHaveText([
      'Student',
      'Route service',
      'Seat',
      'Pickup',
      'Drop-off',
      'Service dates',
      'Status',
      'Actions',
    ]);
    const studentRow = page.getByTestId('student-assignment-student-assignment-1');
    await expect(studentRow).toContainText('Avery Johnson');
    await expect(studentRow).toContainText('Outbound: First Stop');
    await expect(studentRow).toContainText('Return: Last Stop');
    await expect(studentRow).toContainText('Outbound: Last Stop');
    await expect(studentRow).toContainText('Return: First Stop');

    await page.getByRole('button', { name: 'Assign student' }).click();
    await expect(page.getByRole('heading', { name: 'Assign student' })).toBeVisible();
    await page.getByLabel('Search students').fill('Morgan');
    await page.getByRole('button', { name: 'Morgan Lee', exact: true }).click();
    await page.getByLabel('Bus route').selectOption('route-current');
    const outboundStops = page.locator('fieldset').filter({ hasText: 'Outbound stops' });
    await outboundStops.getByLabel('Pickup stop').selectOption('stop-1');
    await outboundStops.getByLabel('Drop-off stop').selectOption('stop-2');
    await page.locator('form').getByRole('button', { name: 'Assign student' }).click();
    await expect(page.getByText('Student assigned to this bus.')).toBeVisible();
    await expect(page.getByTestId('student-assignment-student-assignment-2')).toContainText(
      'Morgan Lee',
    );

    await studentRow.getByRole('button', { name: 'Update assignment' }).click();
    await expect(page.getByRole('heading', { name: 'Update student assignment' })).toBeVisible();
    await page.getByLabel('Effective to').fill('2026-11-30');
    await page.locator('form').getByRole('button', { name: 'Update assignment' }).click();
    await expect(page.getByText('Student assignment updated.')).toBeVisible();

    await studentRow.getByRole('button', { name: 'Remove from bus' }).click();
    await expect(page.getByRole('dialog')).toContainText(
      'The student remains in the Students directory',
    );
    await page.getByRole('dialog').getByRole('button', { name: 'Remove from bus' }).click();
    await expect(page.getByText('Student removed from this bus.')).toBeVisible();
    await expect(page.getByText('Archived', { exact: true })).toHaveCount(0);
    await expect(page.getByTestId('student-assignment-student-assignment-1')).toHaveCount(0);

    await page.getByRole('tab', { name: 'Routes' }).click();
    await page.getByRole('button', { name: 'Deassign route' }).first().click();
    await page.getByRole('dialog').getByRole('button', { name: 'Deassign route' }).click();
    await expect(
      page.getByText('Route service deassigned. Linked active assignments were ended.'),
    ).toBeVisible();
  });

  test('generates a printable, revocable bus QR credential', async ({ page }) => {
    await mockBusWorkspace(page);
    await page.goto(`/admin/buses/${busId}`);
    await expect(page.getByTestId('admin-bus-qr-panel')).toContainText('No active QR');
    await page.getByRole('button', { name: 'Generate QR' }).click();
    const qrSheet = page.getByTestId('admin-bus-qr-result');
    await expect(qrSheet).toBeVisible();
    await expect(qrSheet).toHaveClass(/bus-qr-print-sheet/);
    await expect(page.getByAltText('Driver scan QR for Bus AF02')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Replace QR' })).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Revoke QR' })).toBeEnabled();

    await page.emulateMedia({ media: 'print' });
    await page.evaluate(() => document.body.classList.add('printing-bus-qr'));
    await expect(qrSheet).toHaveCSS('visibility', 'visible');
    await expect(page.locator('header').first()).toHaveCSS('visibility', 'hidden');
    await page.evaluate(() => document.body.classList.remove('printing-bus-qr'));
  });

  test('removes expired students and closes expired route history', async ({ page }) => {
    await mockBusWorkspace(page, { includeExpired: true });
    await page.goto(`/admin/buses/${busId}?tab=students`);

    const expiredStudent = page.getByTestId('student-assignment-student-assignment-expired');
    await expect(expiredStudent.getByText('Expired', { exact: true })).toBeVisible();
    await expect(expiredStudent.getByRole('button', { name: 'Update assignment' })).toHaveCount(0);
    await expiredStudent.getByRole('button', { name: 'Remove from bus' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove from bus' }).click();
    await expect(page.getByText('Student removed from this bus.')).toBeVisible();
    await expect(expiredStudent).toHaveCount(0);

    await page.getByRole('tab', { name: 'Routes' }).click();
    const upcomingRoute = page.getByTestId('route-assignment-service-upcoming');
    await expect(upcomingRoute.getByText('Scheduled', { exact: true })).toBeVisible();
    await expect(upcomingRoute.getByRole('button', { name: 'Make next run' })).toHaveCount(0);

    const expiredRoute = page.getByTestId('route-assignment-service-expired');
    await expect(expiredRoute.getByText('Expired', { exact: true })).toBeVisible();
    await expiredRoute.getByRole('button', { name: 'Close expired' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Close expired' }).click();
    await expect(
      page.getByText('Expired route assignment closed. Historical dates were preserved.'),
    ).toBeVisible();
    await expect(expiredRoute.getByText('Jan 31, 2000')).toBeVisible();
  });

  test('renews a historical route as a new assignment while preserving the source', async ({
    page,
  }) => {
    await mockBusWorkspace(page, { includeExpired: true });
    await page.goto(`/admin/buses/${busId}?tab=routes`);

    const expiredRoute = page.getByTestId('route-assignment-service-expired');
    await expiredRoute.getByRole('button', { name: 'Renew assignment' }).click();
    await expect(page.getByRole('heading', { name: 'Renew route assignment' })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Route', exact: true })).toBeDisabled();
    await expect(
      page.getByRole('combobox', { name: 'Service directions', exact: true }),
    ).toBeDisabled();
    await page.getByLabel('Effective from').fill('2099-02-01');
    await page.getByLabel('Effective to').fill('2099-12-31');
    await page.getByRole('button', { name: 'Renew route assignment' }).click();

    await expect(
      page.getByText('Route assignment renewed. The earlier assignment remains in history.'),
    ).toBeVisible();
    await expect(expiredRoute.getByText('Jan 31, 2000')).toBeVisible();
    const renewedRoute = page.getByTestId('route-assignment-service-renewed');
    await expect(renewedRoute.getByText('Scheduled', { exact: true })).toBeVisible();
    await expect(renewedRoute.getByText('Dec 31, 2099')).toBeVisible();
  });
});
