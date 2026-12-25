import { describe, it, expect } from 'vitest';
import {
  sanitizeOpsStatusRows,
  fetchSanitizedOpsStatus,
} from '../../functions/api/ops-status';

describe('ops-status Cloudflare Pages Function', () => {
  it('returns configured=false gracefully when Supabase env vars are missing', async () => {
    const res = await fetchSanitizedOpsStatus({});
    expect(res.configured).toBe(false);
    expect(res.sync.runners).toEqual([]);
    expect(res.crons).toEqual([]);
  });

  it('builds a valid PostgREST in.(...) query with literal commas', async () => {
    let capturedUrl = '';
    const mockFetch = (async (url: any) => {
      capturedUrl = String(url);
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    await fetchSanitizedOpsStatus(
      { SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'test-key' },
      mockFetch
    );

    expect(capturedUrl).toContain(
      'path=in.(settings%2Fsync_runners,settings%2Fsync_control,state%2Fmetadata,state%2Fcron_monitor_history,settings%2Fauto_vip_state,state%2Fdama_cases,state%2For_transfer_monitor)'
    );
    expect(capturedUrl).not.toContain('%2C');
  });

  it('sanitizes runners and cron history while stripping emails and hostnames', () => {
    const nowMs = Date.parse('2026-12-03T12:00:00.000Z');
    const payload = sanitizeOpsStatusRows(
      [
        {
          path: 'settings/sync_control',
          data: { paused: false, maxRunners: 3, updatedBy: 'mohanad.md07@gmail.com' },
        },
        {
          path: 'settings/sync_runners',
          data: {
            runners: {
              mac1: {
                platform: 'mac',
                hostname: 'Mohanads-MacBook-Pro.local',
                pid: 12345,
                onPremReachable: true,
                lastHeartbeatAt: '2026-12-03T11:59:10.000Z',
                lastSuccessAt: '2026-12-03T11:45:00.000Z',
              },
              win1: {
                platform: 'windows',
                hostname: 'HOSPITAL-PC-01',
                onPremReachable: false,
                lastHeartbeatAt: '2026-12-03T10:00:00.000Z',
              },
            },
          },
        },
        {
          path: 'state/metadata',
          data: { uploadedAt: '2026-12-03T11:55:00.000Z' },
          updated_at: '2026-12-03T11:55:00.000Z',
        },
        {
          path: 'state/cron_monitor_history',
          data: {
            lastAutoRunByJob: {
              whatsapp_morning: '2026-12-03',
            },
            runs: [
              {
                jobKey: 'manual_whatsapp',
                label: 'Manual: Full 11:50 PM Bundle',
                triggerSource: 'manual_ui',
                status: 'success',
                cairoTime: '2026-12-03 14:10:00',
                summary: 'Sent 7 images',
              },
              {
                jobKey: 'whatsapp_morning',
                status: 'success',
                cairoTime: '2026-12-03 09:00:02',
                summary: 'Sent 4 images by mohanad.md07@gmail.com',
              },
            ],
          },
        },
      ],
      nowMs
    );

    expect(payload.configured).toBe(true);
    expect(payload.sync.paused).toBe(false);
    expect(payload.sync.activeRunnersCount).toBe(1);
    expect(payload.sync.runners).toHaveLength(2);
    expect(payload.sync.runners[0]).toMatchObject({ platform: 'mac', label: 'Mac', online: true });
    expect(payload.sync.runners[1]).toMatchObject({ platform: 'windows', label: 'Windows', online: false });
    expect(JSON.stringify(payload)).not.toContain('Mohanads-MacBook-Pro');
    expect(JSON.stringify(payload)).not.toContain('mohanad.md07@gmail.com');

    const morning = payload.crons.find((c) => c.jobKey === 'whatsapp_morning');
    expect(morning?.status).toBe('success');
    expect(morning?.lastRunDate).toBe('2026-12-03');
    expect(morning?.lastCairoTime).toBe('2026-12-03 09:00:02');

    const night = payload.crons.find((c) => c.jobKey === 'whatsapp_night');
    expect(night?.status).toBe('success');
    expect(night?.lastCairoTime).toBe('2026-12-03 14:10:00 (Manual)');

    const manualRow = payload.crons.find((c) => c.jobKey === 'manual_whatsapp');
    expect(manualRow?.status).toBe('success');
    expect(manualRow?.lastCairoTime).toBe('2026-12-03 14:10:00');
  });

  it('sanitizes DAMA monitor count for today and zeroes stale dates without leaking patient PII', () => {
    const nowMs = Date.parse('2026-12-07T18:00:00.000Z'); // 20:00 Cairo on 2026-12-07
    const activePayload = sanitizeOpsStatusRows(
      [
        {
          path: 'state/dama_cases',
          data: {
            damaDate: '2026-12-07',
            paused: false,
            items: [
              { idMessage: 'M1', patientName: 'Secret Name', mrn: '278085', damaType: 'Financial' },
              { idMessage: 'M2', patientName: 'Other Name', mrn: '299111', damaType: 'Personal' },
            ],
            updatedAt: '2026-12-07T17:55:00.000Z',
          },
        },
      ],
      nowMs
    );

    expect(activePayload.damaMonitor).toMatchObject({
      detectedTodayCount: 2,
      paused: false,
      damaDate: '2026-12-07',
    });
    expect(JSON.stringify(activePayload)).not.toContain('Secret Name');
    expect(JSON.stringify(activePayload)).not.toContain('278085');

    // Past 23:59 Cairo (21:59 UTC) on 2026-12-07 -> should auto-zero stale 2026-12-07 items
    const afterPurgeMs = Date.parse('2026-12-07T21:59:30.000Z');
    const purgedPayload = sanitizeOpsStatusRows(
      [
        {
          path: 'state/dama_cases',
          data: {
            damaDate: '2026-12-07',
            paused: true,
            items: [{ idMessage: 'M1', patientName: 'Secret Name' }],
          },
        },
      ],
      afterPurgeMs
    );

    expect(purgedPayload.damaMonitor).toMatchObject({
      detectedTodayCount: 0,
      paused: true,
    });
  });

  it('keeps runners online across the 4-minute Bridge heartbeat cadence and marks >7-minute heartbeats offline', () => {
    const nowMs = Date.parse('2026-12-25T14:00:00.000Z');
    const payload = sanitizeOpsStatusRows(
      [
        {
          path: 'settings/sync_runners',
          data: {
            runners: {
              mac1: {
                platform: 'mac',
                onPremReachable: true,
                lastHeartbeatAt: '2026-12-25T13:55:30.000Z', // 4.5 minutes ago -> online
              },
              win1: {
                platform: 'windows',
                onPremReachable: true,
                lastHeartbeatAt: '2026-12-25T13:52:00.000Z', // 8 minutes ago -> offline
              },
            },
          },
        },
      ],
      nowMs
    );

    expect(payload.sync.activeRunnersCount).toBe(1);
    const mac = payload.sync.runners.find((r) => r.platform === 'mac');
    const win = payload.sync.runners.find((r) => r.platform === 'windows');
    expect(mac?.online).toBe(true);
    expect(win?.online).toBe(false);
  });
});
