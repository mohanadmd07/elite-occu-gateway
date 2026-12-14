import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OR_TRANSFER_MONITOR_PATH,
  resetIsolateCacheForTests,
  runOrTransferCheck,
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
) {
  const state = {
    occ: initialOcc,
    prevOcc: initialPrevOcc,
    occUpdatedAt,
    monitor: initialMonitor ? { ...initialMonitor } : null as Record<string, any> | null,
    wroteMetadata: false,
    greenApiMessages: [] as Array<{ chatId: string; message: string }>,
    fetchCalls: [] as string[],
  };

  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    state.fetchCalls.push(`${init?.method || 'GET'} ${url}`);

    if (url.includes('api.green-api.com')) {
      const body = JSON.parse(String(init?.body || '{}'));
      state.greenApiMessages.push(body);
      return new Response(JSON.stringify({ idMessage: 'msg-1' }), { status: 200 });
    }

    if (url.includes('path=eq.state/occupancy&select=updated_at')) {
      return new Response(JSON.stringify([{ updated_at: state.occUpdatedAt }]), { status: 200 });
    }

    if (url.includes(`path=in.(state/occupancy,${OR_TRANSFER_MONITOR_PATH})`)) {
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

    if ((init?.method || 'GET') === 'POST' && url.endsWith('/rest/v1/rtdb_nodes')) {
      const body = JSON.parse(String(init?.body || '{}'));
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

  it('short-circuits with 1 lightweight updated_at read when occupancy has not changed', async () => {
    const { state, fetchFn } = createFakeBackend(
      [{ 'Unnamed: 1': '305', 'Unnamed: 2': '1001', 'Unnamed: 3': 'Ahmed Ali' }],
      { orWorkerLastOccUpdatedAt: '2026-12-13T10:00:00Z' },
      '2026-12-13T10:00:00Z',
    );

    const res1 = await runOrTransferCheck(BASE_ENV, { fetchFn, nowMs: 1_765_670_000_000 });
    expect(res1.skipped).toBe(true);
    expect(res1.reason).toBe('unchanged_in_metadata');

    const callsBefore = state.fetchCalls.length;
    const res2 = await runOrTransferCheck(BASE_ENV, { fetchFn, nowMs: 1_765_670_180_000 });
    expect(res2.skipped).toBe(true);
    expect(res2.reason).toBe('unchanged_in_isolate');
    expect(state.fetchCalls.length - callsBefore).toBe(1);
    expect(state.wroteMetadata).toBe(false);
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
    expect(state.greenApiMessages).toHaveLength(0);
    expect(state.monitor?.orToRoomTransfers[0]?.status).toBe('paused');
  });
});
