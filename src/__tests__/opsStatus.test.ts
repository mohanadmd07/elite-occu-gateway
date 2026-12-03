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
  });
});
