export interface OpsStatusEnv {
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  OPS_CACHE_TTL_SECONDS?: string;
}

interface PagesEventContext<E = unknown> {
  request: Request;
  env: E;
  waitUntil: (promise: Promise<unknown>) => void;
}

type PagesFunction<E = unknown> = (context: PagesEventContext<E>) => Response | Promise<Response>;

export interface SanitizedRunnerStatus {
  platform: 'mac' | 'windows' | 'android' | 'linux';
  label: string;
  online: boolean;
  onPremReachable: boolean;
  lastHeartbeatAt: string | null;
  lastSuccessAt: string | null;
}

export interface SanitizedCronStatus {
  jobKey: 'whatsapp_morning' | 'whatsapp_night' | 'opd_purge' | 'daily_reset' | 'manual_whatsapp';
  name: string;
  scheduleLabel: string;
  lastRunDate: string | null;
  lastCairoTime: string | null;
  status: 'success' | 'partial' | 'skipped' | 'error' | 'idle';
  summary: string;
}

export interface OpsStatusPayload {
  configured: boolean;
  checkedAt: string;
  fromCache: boolean;
  sync: {
    paused: boolean;
    activeRunnersCount: number;
    maxRunners: number;
    lastDatabaseUpdatedAt: string | null;
    runners: SanitizedRunnerStatus[];
  };
  crons: SanitizedCronStatus[];
  vipMonitor?: {
    lastMessageTimestamp: string | null;
    autoAddedTodayCount: number;
    dayKey: string | null;
  };
  damaMonitor?: {
    detectedTodayCount: number;
    paused: boolean;
    damaDate: string | null;
    updatedAt: string | null;
  };
  orToRoomMonitor?: {
    detectedTodayCount: number;
    activeOrSightingsCount: number;
    paused: boolean;
    lastTransferAt: string | null;
    lastTransferRoute: string | null;
    lastTransferRoomType: 'ICU' | 'Ordinary Room' | null;
    dayKey: string | null;
  };
}

const RUNNER_ONLINE_WINDOW_MS = 7 * 60 * 1000; // 7 minutes (keep-alive heartbeat runs every 4 min + jitter)
const OPS_PATHS = [
  'settings/sync_runners',
  'settings/sync_control',
  'state/metadata',
  'state/cron_monitor_history',
  'settings/auto_vip_state',
  'state/dama_cases',
  'state/or_transfer_monitor',
];

function getCairoActiveDamaDate(nowMs: number): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(nowMs));
    const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
    const y = Number(get('year'));
    const m = Number(get('month'));
    const d = Number(get('day'));
    const hh = Number(get('hour')) % 24;
    const mm = Number(get('minute'));
    const baseUtc = Date.UTC(y, m - 1, d);
    const targetUtc = hh === 23 && mm >= 59 ? baseUtc + 86_400_000 : baseUtc;
    return new Date(targetUtc).toISOString().slice(0, 10);
  } catch {
    return new Date(nowMs).toISOString().slice(0, 10);
  }
}

function isRunnerOnline(lastHeartbeatAt?: string | null, nowMs: number = Date.now()): boolean {
  if (!lastHeartbeatAt) return false;
  const ts = Date.parse(lastHeartbeatAt);
  if (!Number.isFinite(ts)) return false;
  return nowMs - ts <= RUNNER_ONLINE_WINDOW_MS;
}

function normalizePlatformLabel(platform: string): {
  platform: SanitizedRunnerStatus['platform'];
  label: string;
} {
  const p = String(platform || '').toLowerCase();
  if (p === 'mac' || p === 'darwin') return { platform: 'mac', label: 'Mac' };
  if (p === 'windows' || p === 'win32') return { platform: 'windows', label: 'Windows' };
  if (p === 'android') return { platform: 'android', label: 'Android' };
  return { platform: 'linux', label: 'Linux / Android' };
}

export function sanitizeOpsStatusRows(
  rows: Array<{ path: string; data: any; updated_at?: string | null }>,
  nowMs: number = Date.now()
): OpsStatusPayload {
  const byPath = new Map<string, { data: any; updated_at?: string | null }>();
  for (const r of rows || []) {
    if (r && typeof r.path === 'string') {
      byPath.set(r.path, { data: r.data, updated_at: r.updated_at });
    }
  }

  const controlNode = byPath.get('settings/sync_control')?.data || {};
  const runnersNode = byPath.get('settings/sync_runners')?.data || {};
  const metaNode = byPath.get('state/metadata');
  const cronNode = byPath.get('state/cron_monitor_history')?.data || {};

  const paused = Boolean(controlNode?.paused || controlNode?.desiredState === 'paused');
  const maxRunners = Number(controlNode?.maxRunners) > 0 ? Number(controlNode.maxRunners) : 3;

  const rawRunnersMap = runnersNode?.runners && typeof runnersNode.runners === 'object'
    ? Object.values(runnersNode.runners)
    : Array.isArray(runnersNode?.runners)
      ? runnersNode.runners
      : [];

  const seenPlatforms = new Map<string, SanitizedRunnerStatus>();
  for (const raw of rawRunnersMap as any[]) {
    if (!raw || typeof raw !== 'object') continue;
    const norm = normalizePlatformLabel(raw.platform || raw.osLabel || '');
    const online = isRunnerOnline(raw.lastHeartbeatAt, nowMs);
    const candidate: SanitizedRunnerStatus = {
      platform: norm.platform,
      label: norm.label,
      online,
      onPremReachable: Boolean(raw.onPremReachable),
      lastHeartbeatAt: typeof raw.lastHeartbeatAt === 'string' ? raw.lastHeartbeatAt : null,
      lastSuccessAt: typeof raw.lastSuccessAt === 'string' ? raw.lastSuccessAt : null,
    };
    const existing = seenPlatforms.get(norm.platform);
    if (!existing || (candidate.online && !existing.online)) {
      seenPlatforms.set(norm.platform, candidate);
    }
  }

  const runners = Array.from(seenPlatforms.values()).sort((a, b) => {
    const order: Record<string, number> = { mac: 1, windows: 2, android: 3, linux: 4 };
    return (order[a.platform] || 9) - (order[b.platform] || 9);
  });

  const activeRunnersCount = runners.filter((r) => r.online).length;
  const lastDatabaseUpdatedAt =
    (typeof metaNode?.updated_at === 'string' && metaNode.updated_at) ||
    (typeof metaNode?.data?.uploadedAt === 'string' && metaNode.data.uploadedAt) ||
    null;

  const runs: any[] = Array.isArray(cronNode?.runs) ? cronNode.runs : [];
  const lastAutoMap: Record<string, string> =
    cronNode?.lastAutoRunByJob && typeof cronNode.lastAutoRunByJob === 'object'
      ? cronNode.lastAutoRunByJob
      : {};

  const cronDefs: Array<{
    jobKey: SanitizedCronStatus['jobKey'];
    name: string;
    scheduleLabel: string;
    matchRun: (r: any) => boolean;
  }> = [
    {
      jobKey: 'whatsapp_morning',
      name: 'Morning WhatsApp',
      scheduleLabel: '09:00 AM',
      matchRun: (r) =>
        r?.jobKey === 'whatsapp_morning' ||
        (r?.jobKey === 'manual_whatsapp' && String(r?.label || '').includes('9:00 AM')),
    },
    {
      jobKey: 'whatsapp_night',
      name: 'Night WhatsApp',
      scheduleLabel: '11:50 PM',
      matchRun: (r) =>
        r?.jobKey === 'whatsapp_night' ||
        (r?.jobKey === 'manual_whatsapp' && String(r?.label || '').includes('11:50 PM')),
    },
    {
      jobKey: 'opd_purge',
      name: 'OPD Purge',
      scheduleLabel: '09:59 PM',
      matchRun: (r) => r?.jobKey === 'opd_purge',
    },
    {
      jobKey: 'daily_reset',
      name: 'Daily Reset',
      scheduleLabel: '11:55 PM',
      matchRun: (r) => r?.jobKey === 'daily_reset',
    },
  ];

  const crons: SanitizedCronStatus[] = cronDefs.map((def) => {
    const latestRun = runs.find((r) => r && def.matchRun(r));
    const statusRaw = String(latestRun?.status || '');
    const status: SanitizedCronStatus['status'] =
      statusRaw === 'success' || statusRaw === 'partial' || statusRaw === 'skipped' || statusRaw === 'error'
        ? statusRaw
        : 'idle';

    // Strip any email-like substrings or raw error traces from public summary
    const safeSummary = latestRun?.summary
      ? String(latestRun.summary).replace(/\S+@\S+\.\S+/g, '').slice(0, 90).trim()
      : 'No runs recorded yet';

    const isManualMatch = latestRun?.triggerSource === 'manual_ui';
    const cairoTimeStr = typeof latestRun?.cairoTime === 'string'
      ? (isManualMatch ? `${latestRun.cairoTime} (Manual)` : latestRun.cairoTime)
      : null;

    return {
      jobKey: def.jobKey,
      name: def.name,
      scheduleLabel: def.scheduleLabel,
      lastRunDate: lastAutoMap[def.jobKey] || null,
      lastCairoTime: cairoTimeStr,
      status,
      summary: safeSummary,
    };
  });

  // Also show the latest custom manual WhatsApp trigger if one exists
  const latestManualRun = runs.find((r) => r && r.jobKey === 'manual_whatsapp');
  if (latestManualRun) {
    const statusRaw = String(latestManualRun.status || '');
    const status: SanitizedCronStatus['status'] =
      statusRaw === 'success' || statusRaw === 'partial' || statusRaw === 'skipped' || statusRaw === 'error'
        ? statusRaw
        : 'idle';
    crons.push({
      jobKey: 'manual_whatsapp',
      name: 'Last Manual Send',
      scheduleLabel: 'On demand',
      lastRunDate: null,
      lastCairoTime: typeof latestManualRun.cairoTime === 'string' ? latestManualRun.cairoTime : null,
      status,
      summary: latestManualRun.summary
        ? String(latestManualRun.summary).replace(/\S+@\S+\.\S+/g, '').slice(0, 90).trim()
        : '',
    });
  }

  const vipNode = byPath.get('settings/auto_vip_state')?.data || null;
  const vipMonitor = {
    lastMessageTimestamp:
      typeof vipNode?.lastMessageTimestamp === 'string' ? vipNode.lastMessageTimestamp : null,
    autoAddedTodayCount: Array.isArray(vipNode?.autoAddedToday) ? vipNode.autoAddedToday.length : 0,
    dayKey: typeof vipNode?.dayKey === 'string' ? vipNode.dayKey : null,
  };

  const damaRow = byPath.get('state/dama_cases');
  const damaNode = damaRow?.data || null;
  const activeCairoDate = getCairoActiveDamaDate(nowMs);
  const storedDamaDate = typeof damaNode?.damaDate === 'string' ? damaNode.damaDate.trim() : null;
  const isDamaDateCurrent = Boolean(storedDamaDate && storedDamaDate >= activeCairoDate);
  const damaMonitor = {
    detectedTodayCount:
      isDamaDateCurrent && Array.isArray(damaNode?.items) ? damaNode.items.length : 0,
    paused: Boolean(damaNode?.paused),
    damaDate: storedDamaDate,
    updatedAt:
      (typeof damaNode?.updatedAt === 'string' && damaNode.updatedAt) ||
      (typeof damaRow?.updated_at === 'string' && damaRow.updated_at) ||
      null,
  };

  const orRow = byPath.get('state/or_transfer_monitor');
  const orNode = orRow?.data || null;
  const orDayKey = typeof orNode?.dayKey === 'string' ? orNode.dayKey.trim() : null;
  const isOrDayCurrent = !orDayKey || orDayKey >= activeCairoDate;
  const orTransfersList = isOrDayCurrent && Array.isArray(orNode?.orToRoomTransfers) ? orNode.orToRoomTransfers : [];
  const latestOrItem = orTransfersList[0] || null;
  const orSightingsObj =
    orNode?.orRecentSightings && typeof orNode.orRecentSightings === 'object' ? orNode.orRecentSightings : {};
  const orToRoomMonitor = {
    detectedTodayCount: orTransfersList.length,
    activeOrSightingsCount: Object.keys(orSightingsObj).length,
    paused: Boolean(orNode?.orTransferAutomationPaused),
    lastTransferAt:
      (typeof orNode?.lastTransferAt === 'string' && orNode.lastTransferAt) ||
      (typeof latestOrItem?.transferTime === 'string' && latestOrItem.transferTime) ||
      null,
    lastTransferRoute:
      (typeof orNode?.lastTransferRoute === 'string' && orNode.lastTransferRoute) ||
      (latestOrItem?.toRoom ? `${latestOrItem.fromRoom || 'OR'} → ${latestOrItem.toRoom}` : null),
    lastTransferRoomType:
      orNode?.lastTransferRoomType === 'ICU' || orNode?.lastTransferRoomType === 'Ordinary Room'
        ? orNode.lastTransferRoomType
        : latestOrItem?.roomType === 'ICU' || latestOrItem?.roomType === 'Ordinary Room'
          ? latestOrItem.roomType
          : null,
    dayKey: orDayKey,
  };

  return {
    configured: true,
    checkedAt: new Date(nowMs).toISOString(),
    fromCache: false,
    sync: {
      paused,
      activeRunnersCount,
      maxRunners,
      lastDatabaseUpdatedAt,
      runners,
    },
    crons,
    vipMonitor,
    damaMonitor,
    orToRoomMonitor,
  };
}

export async function fetchSanitizedOpsStatus(
  env: OpsStatusEnv,
  fetchImpl: typeof fetch = fetch
): Promise<OpsStatusPayload> {
  const supabaseUrl = String(env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const serviceKey = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

  if (!supabaseUrl || !serviceKey) {
    return {
      configured: false,
      checkedAt: new Date().toISOString(),
      fromCache: false,
      sync: {
        paused: false,
        activeRunnersCount: 0,
        maxRunners: 3,
        lastDatabaseUpdatedAt: null,
        runners: [],
      },
      crons: [],
    };
  }

  // PostgREST requires literal commas between in.(...) values (never encode ',' as %2C)
  const inFilter = OPS_PATHS.map((p) => encodeURIComponent(p)).join(',');
  const url = `${supabaseUrl}/rest/v1/rtdb_nodes?path=in.(${inFilter})&select=path,data,updated_at`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      throw new Error(`Supabase REST HTTP ${res.status}`);
    }
    const rows = (await res.json()) as Array<{ path: string; data: any; updated_at?: string | null }>;
    return sanitizeOpsStatusRows(rows);
  } finally {
    clearTimeout(timer);
  }
}

export const onRequestGet: PagesFunction<OpsStatusEnv> = async (context) => {
  const reqUrl = new URL(context.request.url);
  const bypassCache = reqUrl.searchParams.get('fresh') === '1';
  const cacheTtl = Math.max(15, Number(context.env.OPS_CACHE_TTL_SECONDS || 120) || 120);

  const cache = typeof caches !== 'undefined' ? (caches as any).default : null;
  const cacheKey = new Request(`${reqUrl.origin}/api/ops-status`, { method: 'GET' });

  if (!bypassCache && cache) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const body = (await cached.json()) as OpsStatusPayload;
        return new Response(JSON.stringify({ ...body, fromCache: true }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=30, s-maxage=60',
          },
        });
      }
    } catch {
      // Ignore cache miss/errors
    }
  }

  try {
    const payload = await fetchSanitizedOpsStatus(context.env);
    const json = JSON.stringify(payload);
    const response = new Response(json, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=30, s-maxage=${cacheTtl}`,
      },
    });

    if (cache && payload.configured) {
      context.waitUntil(cache.put(cacheKey, response.clone()));
    }
    return response;
  } catch {
    return new Response(
      JSON.stringify({
        configured: true,
        checkedAt: new Date().toISOString(),
        fromCache: false,
        error: 'Status temporarily unavailable',
        sync: {
          paused: false,
          activeRunnersCount: 0,
          maxRunners: 3,
          lastDatabaseUpdatedAt: null,
          runners: [],
        },
        crons: [],
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      }
    );
  }
};
