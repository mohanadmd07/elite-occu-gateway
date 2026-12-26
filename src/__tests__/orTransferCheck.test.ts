import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OR_TRANSFER_MONITOR_PATH,
  ROLLING_DEDUP_TTL_MS,
  pruneOrSightings,
  resetIsolateCacheForTests,
  runOrTransferCheck,
  signOrTransferPayload,
  type OrTransferCheckEnv,
} from '../../functions/api/whatsapp/or-transfer-check';

const BASE_ENV: OrTransferCheckEnv = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret',
  GREEN_API_INSTANCE_ID: '7103000001',
  GREEN_API_TOKEN: 'green-token',
  GREEN_API_GROUP_IDS: '111@g.us',
  OR_TRANSFER_WHATSAPP_ENABLED: '1',
  OR_TRANSFER_WHATSAPP_DRY_RUN: '0',
};

function createFakeBackend(
  initialOcc: any[],
  initialMonitor: Record<string, any> | null,
  occUpdatedAt: string,
  initialPrevOcc: any[] = [],
  options?: {
    primaryStatus?: number;
    mirrorStatus?: number;
  },
) {
  const state = {
    occ: initialOcc,
    prevOcc: initialPrevOcc,
    occUpdatedAt,
    monitor: initialMonitor ? { ...initialMonitor } : null as Record<string, any> | null,
    locks: new Map<string, { data: any; updated_at: string }>(),
    wroteMetadata: false,
    greenApiMessages: [] as Array<{ chatId: string; message: string }>,
    vercelRequests: [] as Array<{ url: string; headers: Record<string, string>; body: any }>,
    fetchCalls: [] as string[],
    postPreferHeaders: [] as string[],
  };

  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    state.fetchCalls.push(`${init?.method || 'GET'} ${url}`);

    if (url.includes('/api/whatsapp/or-transfer-events')) {
      const isPrimary = !url.includes('mirror');
      const status = isPrimary ? (options?.primaryStatus ?? 503) : (options?.mirrorStatus ?? 503);
      const rawBody = String(init?.body || '{}');
      const parsedBody = JSON.parse(rawBody);
      const headersObj: Record<string, string> = {};
      if (init?.headers && typeof init.headers === 'object') {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headersObj[k.toLowerCase()] = String(v);
        }
      }
      state.vercelRequests.push({ url, headers: headersObj, body: parsedBody });
      if (status >= 200 && status < 300) {
        const transfers = Array.isArray(parsedBody.transfers) ? parsedBody.transfers : [];
        const existingLogs = Array.isArray(state.monitor?.orToRoomTransfers) ? [...state.monitor!.orToRoomTransfers] : [];
        for (const t of transfers) {
          existingLogs.unshift({
            id: `or-tr-vercel-${t.mrn || t.name}`,
            ...t,
            transferTime: '2026-12-14 14:27',
            source: parsedBody.source || 'cloudflare',
            status: 'sent',
          });
        }
        state.monitor = {
          ...(state.monitor || {}),
          orToRoomTransfers: existingLogs,
          lastTransferAt: '2026-12-14T12:27:09Z',
          lastTransferRoute: transfers[0] ? `${transfers[0].fromRoom || 'OR'} → ${transfers[0].toRoom}` : null,
          lastTransferRoomType: transfers[0]?.roomType || null,
        };
        return new Response(
          JSON.stringify({
            success: true,
            sentTransfers: transfers.length,
            suppressedTransfers: 0,
          }),
          { status },
        );
      }
      return new Response(JSON.stringify({ success: false, error: 'Unavailable' }), { status });
    }

    if (url.includes('api.green-api.com')) {
      const body = JSON.parse(String(init?.body || '{}'));
      state.greenApiMessages.push(body);
      return new Response(JSON.stringify({ idMessage: 'msg-1' }), { status: 200 });
    }

    if (url.includes(`path=in.(state/occupancy,${OR_TRANSFER_MONITOR_PATH})&select=path,updated_at,cursor:data->>orWorkerLastOccUpdatedAt`)) {
      const rows: any[] = [
        {
          path: 'state/occupancy',
          updated_at: state.occUpdatedAt,
          cursor: null,
        },
      ];
      if (state.monitor) {
        rows.push({
          path: OR_TRANSFER_MONITOR_PATH,
          updated_at: state.occUpdatedAt,
          cursor: typeof state.monitor.orWorkerLastOccUpdatedAt === 'string' ? state.monitor.orWorkerLastOccUpdatedAt : null,
        });
      }
      return new Response(JSON.stringify(rows), { status: 200 });
    }

    if (url.includes(`path=in.(state/occupancy,${OR_TRANSFER_MONITOR_PATH})&select=path,data,updated_at`)) {
      const rows: any[] = [
        {
          path: 'state/occupancy',
          data: { current: state.occ, previous: state.prevOcc },
          updated_at: state.occUpdatedAt,
        },
      ];
      if (state.monitor) {
        rows.push({
          path: OR_TRANSFER_MONITOR_PATH,
          data: state.monitor,
          updated_at: state.occUpdatedAt,
        });
      }
      return new Response(JSON.stringify(rows), { status: 200 });
    }

    if (url.includes(`path=eq.${OR_TRANSFER_MONITOR_PATH}&select=data`)) {
      return new Response(
        JSON.stringify(state.monitor ? [{ data: state.monitor }] : []),
        { status: 200 },
      );
    }

    if (url.includes('path=eq.state/metadata&select=data')) {
      return new Response(JSON.stringify([]), { status: 200 });
    }

    if ((init?.method || 'GET') === 'GET' && url.includes('path=eq.locks%2F')) {
      const m = url.match(/path=eq\.([^&]+)/);
      const lockPath = m ? decodeURIComponent(m[1]) : '';
      const entry = state.locks.get(lockPath);
      return new Response(JSON.stringify(entry ? [entry] : []), { status: 200 });
    }

    if ((init?.method || 'GET') === 'DELETE' && url.includes('path=eq.locks%2F')) {
      const m = url.match(/path=eq\.([^&]+)/);
      const lockPath = m ? decodeURIComponent(m[1]) : '';
      state.locks.delete(lockPath);
      return new Response('', { status: 204 });
    }

    if ((init?.method || 'GET') === 'POST' && url.endsWith('/rest/v1/rtdb_nodes')) {
      const preferHdr =
        init?.headers && typeof init.headers === 'object'
          ? String((init.headers as Record<string, string>)['Prefer'] || (init.headers as Record<string, string>)['prefer'] || '')
          : '';
      state.postPreferHeaders.push(preferHdr);
      const body = JSON.parse(String(init?.body || '{}'));
      if (typeof body.path === 'string' && body.path.startsWith('locks/')) {
        if (!preferHdr.includes('merge-duplicates') && state.locks.has(body.path)) {
          return new Response(JSON.stringify({ code: '23505', message: 'duplicate key' }), { status: 409 });
        }
        state.locks.set(body.path, { data: body.data, updated_at: body.updated_at });
        return new Response('', { status: 201 });
      }
      if (body.path === 'state/metadata') {
        state.wroteMetadata = true;
      }
      if (body.path === OR_TRANSFER_MONITOR_PATH && body.data) {
        state.monitor = { ...body.data };
      }
      return new Response(JSON.stringify([{ updated_at: body.updated_at }]), { status: 201 });
    }

    return new Response('Not found', { status: 404 });
  });

  return { state, fetchFn: fetchFn as unknown as typeof fetch };
}

describe('elite-occu-gateway /api/whatsapp/or-transfer-check', () => {
  beforeEach(() => {
    resetIsolateCacheForTests();
  });

  it('short-circuits with 1 lightweight cursor read (0 state/occupancy data downloads) even on a cold isolate when unchanged', async () => {
    const { state, fetchFn } = createFakeBackend(
      [{ 'Unnamed: 1': '305', 'Unnamed: 2': '1001', 'Unnamed: 3': 'Ahmed Ali' }],
      { orWorkerLastOccUpdatedAt: '2026-12-13T10:00:00Z' },
      '2026-12-13T10:00:00Z',
    );

    // Cold isolate tick: must NOT fetch state/occupancy.data!
    const res1 = await runOrTransferCheck(BASE_ENV, { fetchFn, nowMs: 1_765_670_000_000 });
    expect(res1.skipped).toBe(true);
    expect(res1.reason).toBe('unchanged_in_metadata');
    expect(state.fetchCalls.length).toBe(1);
    expect(state.fetchCalls.some((c) => c.includes('select=path,data,updated_at'))).toBe(false);

    // Warm isolate tick: still 1 lightweight read and unchanged_in_isolate
    const callsBefore = state.fetchCalls.length;
    const res2 = await runOrTransferCheck(BASE_ENV, { fetchFn, nowMs: 1_765_670_180_000 });
    expect(res2.skipped).toBe(true);
    expect(res2.reason).toBe('unchanged_in_isolate');
    expect(state.fetchCalls.length - callsBefore).toBe(1);
    expect(state.wroteMetadata).toBe(false);

    // When occupancy updated_at advances, it MUST proceed to Step 2 and update cursor with return=minimal
    state.occUpdatedAt = '2026-12-13T10:30:00Z';
    const res3 = await runOrTransferCheck(BASE_ENV, { fetchFn, nowMs: 1_765_671_800_000 });
    expect(res3.skipped).toBe(false);
    expect(state.fetchCalls.some((c) => c.includes('select=path,data,updated_at'))).toBe(true);
    expect(state.postPreferHeaders.length).toBeGreaterThan(0);
    expect(state.postPreferHeaders.every((h) => h.includes('return=minimal'))).toBe(true);
  });

  it('detects previous (OR -7, OR8, Operating Room 2) -> current (SICU 1, 305, Day Case 1) in a single tick and never touches state/metadata', async () => {
    const t0 = 1_765_670_000_000;
    const { state, fetchFn } = createFakeBackend(
      [
        { 'Unnamed: 1': 'SICU Room 1', 'Unnamed: 2': '1001', 'Unnamed: 3': 'Ahmed Ali', 'Unnamed: 22': 'Khaled' },
        { 'Unnamed: 1': '305', 'Unnamed: 2': '1002', 'Unnamed: 3': 'Mona Hassan' },
        { 'Unnamed: 1': 'Day Case 1', 'Unnamed: 2': '1003', 'Unnamed: 3': 'Sami Youssef' },
      ],
      {},
      '2026-12-13T10:03:00Z',
      [
        { 'Unnamed: 1': 'OR -7', 'Unnamed: 2': '1001', 'Unnamed: 3': 'Ahmed Ali', 'Unnamed: 22': 'Khaled' },
        { 'Unnamed: 1': 'OR8', 'Unnamed: 2': '1002', 'Unnamed: 3': 'Mona Hassan' },
        { 'Unnamed: 1': 'Operating Room 2', 'Unnamed: 2': '1003', 'Unnamed: 3': 'Sami Youssef' },
      ],
    );

    const res = await runOrTransferCheck(BASE_ENV, { fetchFn, nowMs: t0 });
    expect(res.sentTransfers).toBe(3);
    expect(state.wroteMetadata).toBe(false);
    expect(state.greenApiMessages).toHaveLength(3);
    expect(state.greenApiMessages[0].message).toContain('OR -7');
    expect(state.greenApiMessages[0].message).toContain('SICU ROOM 1 (ICU 🚨)');
    expect(state.monitor?.lastTransferRoute).toBe('OPERATING ROOM 2 → DAY CASE 1');
    expect(state.monitor?.orToRoomTransfers).toHaveLength(3);
  });

  it('suppresses duplicates already claimed via dual-key dedup (MRN or Name)', async () => {
    const t0 = 1_765_670_000_000;
    const { state, fetchFn } = createFakeBackend(
      [{ 'Unnamed: 1': 'ICU 4', 'Unnamed: 2': '', 'Unnamed: 3': 'Ahmed Ali' }],
      {
        orRecentSightings: {
          'name:ahmed ali': { name: 'Ahmed Ali', mrn: '', orRoom: 'OR-1', seenAt: t0 - 60_000 },
        },
        orTransferNotifiedAt: {
          'mrn:1001->room:icu 4': t0 - 30_000,
          'name:ahmed ali->room:icu 4': t0 - 30_000,
        },
      },
      '2026-12-13T10:05:00Z',
    );

    const res = await runOrTransferCheck(BASE_ENV, { fetchFn, nowMs: t0 });
    expect(res.sentTransfers).toBe(0);
    expect(state.greenApiMessages).toHaveLength(0);
  });

  it('respects UI pause toggle (orTransferAutomationPaused) without sending WhatsApp messages', async () => {
    const t0 = 1_765_670_000_000;
    const { state, fetchFn } = createFakeBackend(
      [{ 'Unnamed: 1': '305', 'Unnamed: 2': '2002', 'Unnamed: 3': 'Mona Ali' }],
      {
        orTransferAutomationPaused: true,
        orRecentSightings: {
          'mrn:2002': { name: 'Mona Ali', mrn: '2002', orRoom: 'OR-2', seenAt: t0 - 60_000 },
        },
      },
      '2026-12-13T10:10:00Z',
    );

    const res = await runOrTransferCheck(BASE_ENV, { fetchFn, nowMs: t0 });
    expect(res.sentTransfers).toBe(0);
    expect(res.suppressedTransfers).toBe(1);
    expect(res.dispatchPath).toBe('paused');
    expect(state.greenApiMessages).toHaveLength(0);
    expect(state.vercelRequests).toHaveLength(0);
    expect(state.monitor?.orToRoomTransfers[0]?.status).toBe('paused');
  });

  it('forwards detected transfers via HMAC-signed POST to Primary Vercel and preserves Vercel-persisted logs', async () => {
    const t0 = 1_765_670_000_000;
    const { state, fetchFn } = createFakeBackend(
      [{ 'Unnamed: 1': '313', 'Unnamed: 2': '279049', 'Unnamed: 3': 'Ibrahim Gamil' }],
      {
        orRecentSightings: {
          'mrn:279049': { name: 'Ibrahim Gamil', mrn: '279049', orRoom: 'OR - 2', seenAt: t0 - 60_000 },
        },
      },
      '2026-12-14T12:21:07Z',
      [],
      { primaryStatus: 200 },
    );

    const envWithoutGreenApi: OrTransferCheckEnv = {
      SUPABASE_URL: BASE_ENV.SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY: BASE_ENV.SUPABASE_SERVICE_ROLE_KEY,
    };

    const res = await runOrTransferCheck(envWithoutGreenApi, { fetchFn, nowMs: t0 });
    expect(res.skipped).toBe(false);
    expect(res.dispatchPath).toBe('vercel_primary');
    expect(res.sentTransfers).toBe(1);
    expect(res.failedTransfers).toBe(0);
    expect(state.greenApiMessages).toHaveLength(0);
    expect(state.vercelRequests).toHaveLength(1);
    expect(state.vercelRequests[0].body.source).toBe('cloudflare');

    const rawBody = JSON.stringify(state.vercelRequests[0].body);
    const tsSec = Number(state.vercelRequests[0].headers['x-vip-alert-timestamp']);
    const expectedSig = await signOrTransferPayload(rawBody, tsSec, BASE_ENV.SUPABASE_SERVICE_ROLE_KEY!);
    expect(state.vercelRequests[0].headers['x-vip-alert-signature']).toBe(expectedSig);

    // Crucial: Gateway's cursor update must NOT clobber Vercel's newly persisted orToRoomTransfers
    expect(state.monitor?.orToRoomTransfers).toHaveLength(1);
    expect(state.monitor?.orToRoomTransfers[0]?.toRoom).toBe('313');
    expect(state.monitor?.orWorkerLastOccUpdatedAt).toBe('2026-12-14T12:21:07Z');
  });

  it('fails over from Primary Vercel to Mirror Vercel when Primary returns 503', async () => {
    const t0 = 1_765_670_000_000;
    const { state, fetchFn } = createFakeBackend(
      [{ 'Unnamed: 1': 'ICU 2', 'Unnamed: 2': '3001', 'Unnamed: 3': 'Nadia Hassan' }],
      {
        orRecentSightings: {
          'mrn:3001': { name: 'Nadia Hassan', mrn: '3001', orRoom: 'OR - 1', seenAt: t0 - 60_000 },
        },
      },
      '2026-12-14T12:25:00Z',
      [],
      { primaryStatus: 503, mirrorStatus: 200 },
    );

    const res = await runOrTransferCheck(
      { SUPABASE_URL: BASE_ENV.SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: BASE_ENV.SUPABASE_SERVICE_ROLE_KEY },
      { fetchFn, nowMs: t0 },
    );
    expect(res.dispatchPath).toBe('vercel_mirror');
    expect(res.sentTransfers).toBe(1);
    expect(state.vercelRequests).toHaveLength(2);
    expect(state.vercelRequests[0].url).toContain('elite-occu.vercel.app');
    expect(state.vercelRequests[1].url).toContain('elite-occu-mirror.vercel.app');
  });

  it('does NOT advance orWorkerLastOccUpdatedAt when both Vercel nodes fail and Green API is unconfigured', async () => {
    const t0 = 1_765_670_000_000;
    const { state, fetchFn } = createFakeBackend(
      [{ 'Unnamed: 1': '420', 'Unnamed: 2': '4001', 'Unnamed: 3': 'Yousria Khalil' }],
      {
        orWorkerLastOccUpdatedAt: '2026-12-14T11:50:40Z',
        orRecentSightings: {
          'mrn:4001': { name: 'Yousria Khalil', mrn: '4001', orRoom: 'OR - 3', seenAt: t0 - 60_000 },
        },
      },
      '2026-12-14T12:21:07Z',
      [],
      { primaryStatus: 503, mirrorStatus: 503 },
    );

    const res = await runOrTransferCheck(
      { SUPABASE_URL: BASE_ENV.SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: BASE_ENV.SUPABASE_SERVICE_ROLE_KEY },
      { fetchFn, nowMs: t0 },
    );
    expect(res.sentTransfers).toBe(0);
    expect(res.failedTransfers).toBe(1);
    expect(res.lastError).toContain('green_api_not_configured_on_gateway');
    // Cursor and sighting must remain preserved for automatic retry on next 3-min cron tick
    expect(state.monitor?.orWorkerLastOccUpdatedAt).toBe('2026-12-14T11:50:40Z');
    expect(state.monitor?.orRecentSightings?.['mrn:4001']).toBeDefined();
  });

  it('uses a 6-hour OR cooldown, preserves sighting metadata, suppresses brief same-room bounce-backs, and respects atomic lock conflicts', async () => {
    expect(ROLLING_DEDUP_TTL_MS).toBe(6 * 60 * 60 * 1000);
    const t0 = 1_766_656_800_000;

    // 1. pruneOrSightings preserves bounce-back metadata
    const pruned = pruneOrSightings(
      {
        'mrn:275802': {
          name: 'سوزان شكري صالح محمد',
          mrn: '275802',
          orRoom: 'OR - 5',
          seenAt: t0 - 120_000,
          firstSeenAt: t0 - 180_000,
          confirmCount: 2,
          fromInpatientRoom: 'BED 310',
          missingPolls: 1,
          simultaneousInpatient: true,
        },
      },
      t0,
    );
    expect(pruned['mrn:275802']).toMatchObject({
      firstSeenAt: t0 - 180_000,
      confirmCount: 2,
      fromInpatientRoom: 'BED 310',
      missingPolls: 1,
      simultaneousInpatient: true,
    });

    // 2. Brief (<10 min, 1-poll) simultaneous Room+OR pre-assignment flicker -> suppressed!
    const { state: bounceState, fetchFn: bounceFetch } = createFakeBackend(
      [{ 'Unnamed: 1': 'Bed 310', 'Unnamed: 2': '275802', 'Unnamed: 3': 'سوزان شكري صالح محمد' }],
      {
        orRecentSightings: {
          'mrn:275802': {
            name: 'سوزان شكري صالح محمد',
            mrn: '275802',
            orRoom: 'OR - 5',
            seenAt: t0 - 180_000,
            firstSeenAt: t0 - 180_000,
            confirmCount: 1,
            fromInpatientRoom: 'BED 310',
            simultaneousInpatient: true,
          },
        },
      },
      '2026-12-25T09:11:00Z',
    );
    const bounceRes = await runOrTransferCheck(BASE_ENV, { fetchFn: bounceFetch, nowMs: t0 });
    expect(bounceRes.sentTransfers).toBe(0);
    expect(bounceState.greenApiMessages).toHaveLength(0);

    // 3. Atomic lock conflict (409) prevents duplicate send on direct Green API fallback
    resetIsolateCacheForTests();
    const { state: lockState, fetchFn: lockFetch } = createFakeBackend(
      [{ 'Unnamed: 1': 'ICU 4', 'Unnamed: 2': '9001', 'Unnamed: 3': 'Test Patient' }],
      {
        orRecentSightings: {
          'mrn:9001': { name: 'Test Patient', mrn: '9001', orRoom: 'OR - 1', seenAt: t0 - 900_000 },
        },
      },
      '2026-12-25T10:00:00Z',
    );
    lockState.locks.set('locks/or_transfer/mrn:9001->room:icu 4', {
      data: { claimedAt: t0 - 5000, expiresAt: t0 + ROLLING_DEDUP_TTL_MS },
      updated_at: new Date(t0 - 5000).toISOString(),
    });
    const lockRes = await runOrTransferCheck(BASE_ENV, { fetchFn: lockFetch, nowMs: t0 });
    expect(lockRes.sentTransfers).toBe(0);
    expect(lockState.greenApiMessages).toHaveLength(0);
  });

  it('normalizes ICU Bed 5 and ICU 5 identically without colliding distinct beds and expires burst keys after 10m', async () => {
    const { normalizeRoomForKey, buildOrTransferDedupKeys, pruneRollingDedupMap, ROLLING_DEDUP_TTL_MS } = await import(
      '../../functions/api/whatsapp/or-transfer-check'
    );

    expect(normalizeRoomForKey('ICU Bed 5')).toBe('icu 5');
    expect(normalizeRoomForKey('ICU 5')).toBe('icu 5');
    expect(normalizeRoomForKey('ICU - 05')).toBe('icu 5');
    expect(normalizeRoomForKey('ICU 5')).not.toBe(normalizeRoomForKey('ICU 6'));
    expect(normalizeRoomForKey('ICU Bed 5')).not.toBe(normalizeRoomForKey('SICU Bed 5'));
    expect(normalizeRoomForKey('Room 301 A')).not.toBe(normalizeRoomForKey('Room 301 B'));

    const k1 = buildOrTransferDedupKeys({ mrn: '276481', name: 'عمر احمد موسي قاسم', toRoom: 'ICU 5', direction: 'or_to_room' });
    const k2 = buildOrTransferDedupKeys({ mrn: '276481', name: 'عمر احمد موسي قاسم', toRoom: 'ICU Bed 5', direction: 'or_to_room' });
    expect(k1).toEqual(k2);

    const t0 = Date.UTC(2026, 11, 26, 16, 38, 0);
    const map: Record<string, number> = Object.fromEntries(k1.map((k) => [k, t0]));
    const after11m = pruneRollingDedupMap(map, t0 + 11 * 60 * 1000, ROLLING_DEDUP_TTL_MS);
    expect(Object.keys(after11m).some((k) => k.startsWith('burst:'))).toBe(false);
    expect(Object.keys(after11m)).toContain('mrn:276481->room:icu 5');
  });
});
