export interface Env {
  PRIMARY_URL?: string;
  MIRROR_URL?: string;
  GREEN_API_VIP_GROUP_ID?: string;
  GREEN_API_DAMA_SOURCE_GROUP_ID?: string;
  FORWARD_WEBHOOK_URL?: string;
}

interface PagesEventContext<E = unknown> {
  request: Request;
  env: E;
  waitUntil: (promise: Promise<unknown>) => void;
}

type PagesFunction<E = unknown> = (
  context: PagesEventContext<E>
) => Response | Promise<Response>;

const DEFAULT_PRIMARY_URL = 'https://elite-occu.vercel.app';
const DEFAULT_MIRROR_URL = 'https://elite-occu-mirror.vercel.app';
export const DEFAULT_VIP_GROUP_ID = '120363024373522952@g.us';
export const DEFAULT_DAMA_GROUP_ID = '120363274775960804@g.us';
export const DEFAULT_FORWARD_WEBHOOK_URL =
  'https://elite-doctor-checkin-rev.vercel.app/api/whatsapp/webhook';

interface VipGatewayState {
  vipGroupId: string;
  lastMessageTimestamp: string | null;
  lastMessageCairoTime: string | null;
  lastMessageId: string | null;
  servedBy: 'primary' | 'mirror' | null;
  updatedAt: string;
}

function normalizeBaseUrl(raw: string | undefined, fallback: string): string {
  const cleaned = (raw || '').trim().replace(/\/+$/, '');
  return cleaned || fallback;
}

function formatCairoTimestamp(isoStr: string): string {
  try {
    const d = new Date(isoStr);
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
    return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')} (Africa/Cairo)`;
  } catch {
    return isoStr;
  }
}

function extractMessageTimestampIso(payload: any): string {
  const ts = payload?.timestamp;
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
    const ms = ts > 1e12 ? ts : ts * 1000;
    return new Date(ms).toISOString();
  }
  return new Date().toISOString();
}

const STATE_CACHE_KEY_URL = 'https://elite-occu-gateway.internal/vip-webhook-last-state';

async function readCachedState(): Promise<VipGatewayState | null> {
  const cache =
    typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : null;
  if (!cache) return null;
  try {
    const hit = await cache.match(new Request(STATE_CACHE_KEY_URL));
    if (!hit) return null;
    return (await hit.json()) as VipGatewayState;
  } catch {
    return null;
  }
}

async function writeCachedState(state: VipGatewayState): Promise<void> {
  const cache =
    typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : null;
  if (!cache) return;
  try {
    await cache.put(
      new Request(STATE_CACHE_KEY_URL),
      new Response(JSON.stringify(state), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=604800',
        },
      })
    );
  } catch {
    // Non-fatal edge cache write failure
  }
}

function resolveForwardWebhookUrl(env: Env): string {
  if (env && typeof env.FORWARD_WEBHOOK_URL === 'string') {
    const cleaned = env.FORWARD_WEBHOOK_URL.trim();
    if (cleaned.toLowerCase() === 'none' || cleaned.toLowerCase() === 'off') return '';
    return cleaned;
  }
  return DEFAULT_FORWARD_WEBHOOK_URL;
}

const DEFAULT_HOSPITAL_WEBHOOK_TIMEOUT_MS = 8_000;
const DEFAULT_FANOUT_TIMEOUT_MS = 5_000;

function shouldFailoverStatus(status: number): boolean {
  return status >= 500 || status === 429;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    return await fetchImpl(url, {
      ...init,
      ...(controller ? { signal: controller.signal } : {}),
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function forwardToExistingWebhook(
  forwardUrl: string,
  rawBody: string,
  request: Request,
  fetchImpl: typeof fetch
): Promise<{ ok: boolean; status: number; bodyText: string; contentType: string }> {
  const headers: Record<string, string> = {
    'Content-Type': request.headers.get('content-type') || 'application/json',
    'x-vip-gateway-fanout': '1',
  };
  const authHeader = request.headers.get('authorization');
  if (authHeader) headers['authorization'] = authHeader;

  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      forwardUrl,
      {
        method: 'POST',
        headers,
        body: rawBody,
      },
      DEFAULT_FANOUT_TIMEOUT_MS
    );
    const bodyText = await res.text().catch(() => '');
    return {
      ok: res.ok,
      status: res.status,
      bodyText,
      contentType: res.headers.get('Content-Type') || 'application/json',
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[VIP Gateway] Fan-out forward to ${forwardUrl} failed: ${msg}`);
    return {
      ok: false,
      status: 502,
      bodyText: JSON.stringify({ ok: false, error: msg }),
      contentType: 'application/json',
    };
  }
}

export async function handleVipWebhookPost(
  request: Request,
  env: Env,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (p: Promise<unknown>) => void
): Promise<Response> {
  const vipGroupId = (env?.GREEN_API_VIP_GROUP_ID || DEFAULT_VIP_GROUP_ID).trim();
  const damaGroupId = (env?.GREEN_API_DAMA_SOURCE_GROUP_ID || DEFAULT_DAMA_GROUP_ID).trim();
  const forwardWebhookUrl = resolveForwardWebhookUrl(env);
  const rawBody = await request.text();

  // Always fan-out a copy of EVERY incoming Green API webhook to the existing app (e.g. elite-doctor-checkin-rev)
  const existingAppPromise = forwardWebhookUrl
    ? forwardToExistingWebhook(forwardWebhookUrl, rawBody, request, fetchImpl)
    : Promise.resolve(null);

  let parsed: any = null;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    const existingRes = await existingAppPromise;
    return new Response(
      existingRes?.bodyText || JSON.stringify({ ok: false, ignored: true, reason: 'invalid_json' }),
      {
        status: existingRes ? existingRes.status : 200,
        headers: {
          'Content-Type': existingRes?.contentType || 'application/json',
          'x-vip-forwarded-existing': forwardWebhookUrl ? String(Boolean(existingRes?.ok)) : 'disabled',
        },
      }
    );
  }

  const chatId = String(parsed?.senderData?.chatId || parsed?.chatId || '').trim();
  const typeWebhook = String(parsed?.typeWebhook || '').trim();
  const isVipGroup = Boolean(vipGroupId) && chatId === vipGroupId;
  const isDamaGroup = Boolean(damaGroupId) && chatId === damaGroupId;

  // Pre-filter: ignore every chat/group except the configured VIP or DAMA group (never wake Hospital Occupancy Manager)
  if (
    (!isVipGroup && !isDamaGroup) ||
    (typeWebhook && typeWebhook !== 'incomingMessageReceived' && typeWebhook !== 'outgoingMessageReceived')
  ) {
    const existingRes = await existingAppPromise;
    return new Response(
      JSON.stringify({
        ok: true,
        ignored: true,
        reason: 'non_vip_group_or_event',
        forwardedToExisting: forwardWebhookUrl ? Boolean(existingRes?.ok) : false,
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'x-vip-forwarded-existing': forwardWebhookUrl ? String(Boolean(existingRes?.ok)) : 'disabled',
        },
      }
    );
  }

  const messageTimestampIso = extractMessageTimestampIso(parsed);
  const messageId = parsed?.idMessage ? String(parsed.idMessage) : null;

  const primaryUrl = normalizeBaseUrl(env?.PRIMARY_URL, DEFAULT_PRIMARY_URL);
  const mirrorUrl = normalizeBaseUrl(env?.MIRROR_URL, DEFAULT_MIRROR_URL);

  const forwardHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-vip-gateway-proxy': '1',
    'x-vip-message-timestamp': messageTimestampIso,
  };
  const authHeader = request.headers.get('authorization');
  if (authHeader) forwardHeaders['authorization'] = authHeader;
  const secretHeader = request.headers.get('x-green-api-webhook-secret');
  if (secretHeader) forwardHeaders['x-green-api-webhook-secret'] = secretHeader;

  const persistState = (servedBy: 'primary' | 'mirror') => {
    if (!isVipGroup) return Promise.resolve();
    const state: VipGatewayState = {
      vipGroupId,
      lastMessageTimestamp: messageTimestampIso,
      lastMessageCairoTime: formatCairoTimestamp(messageTimestampIso),
      lastMessageId: messageId,
      servedBy,
      updatedAt: new Date().toISOString(),
    };
    const p = writeCachedState(state);
    if (waitUntil) waitUntil(p);
    return p;
  };

  const forwardToHospital = async (): Promise<{
    ok: boolean;
    status: number;
    bodyText: string;
    contentType: string;
    servedBy: 'primary' | 'mirror' | 'none';
  }> => {
    // 1. Forward to Primary first
    try {
      const primaryRes = await fetchWithTimeout(
        fetchImpl,
        `${primaryUrl}/api/whatsapp/vip-group-webhook`,
        {
          method: 'POST',
          headers: forwardHeaders,
          body: rawBody,
        },
        DEFAULT_HOSPITAL_WEBHOOK_TIMEOUT_MS
      );
      if (primaryRes.ok) {
        await persistState('primary');
        return {
          ok: true,
          status: primaryRes.status,
          bodyText: await primaryRes.text(),
          contentType: primaryRes.headers.get('Content-Type') || 'application/json',
          servedBy: 'primary',
        };
      }
      if (!shouldFailoverStatus(primaryRes.status)) {
        return {
          ok: false,
          status: primaryRes.status,
          bodyText: await primaryRes.text(),
          contentType: primaryRes.headers.get('Content-Type') || 'application/json',
          servedBy: 'primary',
        };
      }
      console.warn(`[VIP Gateway] Primary returned HTTP ${primaryRes.status}, failing over to mirror...`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[VIP Gateway] Primary unreachable (${msg}), failing over to mirror...`);
    }

    // 2. Fail over to Mirror
    try {
      const mirrorRes = await fetchWithTimeout(
        fetchImpl,
        `${mirrorUrl}/api/whatsapp/vip-group-webhook`,
        {
          method: 'POST',
          headers: forwardHeaders,
          body: rawBody,
        },
        DEFAULT_HOSPITAL_WEBHOOK_TIMEOUT_MS
      );
      if (mirrorRes.ok) {
        await persistState('mirror');
      }
      return {
        ok: mirrorRes.ok,
        status: mirrorRes.status,
        bodyText: await mirrorRes.text(),
        contentType: mirrorRes.headers.get('Content-Type') || 'application/json',
        servedBy: 'mirror',
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[VIP Gateway] Both primary and mirror failed: ${msg}`);
      return {
        ok: false,
        status: 502,
        bodyText: JSON.stringify({ ok: false, error: 'Both primary and mirror nodes are unreachable.' }),
        contentType: 'application/json',
        servedBy: 'none',
      };
    }
  };

  // Run Hospital VIP detection and existing app webhook in parallel — independent failure isolation.
  // Never mask a failed VIP/DAMA hospital delivery as HTTP 200 so Green API retries instead of silently dropping it.
  const [hospitalRes, existingRes] = await Promise.all([forwardToHospital(), existingAppPromise]);

  return new Response(hospitalRes.bodyText, {
    status: hospitalRes.status,
    headers: {
      'Content-Type': hospitalRes.contentType,
      'x-vip-served-by': hospitalRes.servedBy,
      'x-webhook-channel': isDamaGroup ? 'dama' : 'vip',
      'x-vip-last-message-timestamp': messageTimestampIso,
      'x-vip-forwarded-existing': forwardWebhookUrl ? String(Boolean(existingRes?.ok)) : 'disabled',
    },
  });
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
  return handleVipWebhookPost(context.request, context.env, fetch, context.waitUntil);
};

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const vipGroupId = (context.env?.GREEN_API_VIP_GROUP_ID || DEFAULT_VIP_GROUP_ID).trim();
  const damaGroupId = (context.env?.GREEN_API_DAMA_SOURCE_GROUP_ID || DEFAULT_DAMA_GROUP_ID).trim();
  const forwardWebhookUrl = resolveForwardWebhookUrl(context.env || {});
  const cached = await readCachedState();

  let lastMessageTimestamp = cached?.lastMessageTimestamp ?? null;
  let lastMessageId = cached?.lastMessageId ?? null;
  let servedBy = cached?.servedBy ?? null;

  // If edge cache on this Cloudflare PoP is empty, read authoritative state from Primary -> Mirror
  if (!lastMessageTimestamp) {
    const primaryUrl = normalizeBaseUrl(context.env?.PRIMARY_URL, DEFAULT_PRIMARY_URL);
    const mirrorUrl = normalizeBaseUrl(context.env?.MIRROR_URL, DEFAULT_MIRROR_URL);
    for (const [label, base] of [
      ['primary', primaryUrl],
      ['mirror', mirrorUrl],
    ] as const) {
      try {
        const res = await fetch(`${base}/api/vip-cases/auto-added`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
        });
        if (res.ok) {
          const data = (await res.json()) as {
            lastMessageTimestamp?: string | null;
            lastMessageId?: string | null;
          };
          if (data?.lastMessageTimestamp) {
            lastMessageTimestamp = data.lastMessageTimestamp;
            lastMessageId = data.lastMessageId ?? null;
            servedBy = label;
          }
          break;
        }
      } catch {
        // Try next node
      }
    }
  }

  return new Response(
    JSON.stringify({
      ok: true,
      service: 'whatsapp-vip-webhook-gateway',
      vipGroupId,
      damaGroupId,
      forwardWebhookUrl: forwardWebhookUrl || null,
      lastMessageTimestamp,
      lastMessageCairoTime: lastMessageTimestamp ? formatCairoTimestamp(lastMessageTimestamp) : null,
      lastMessageId,
      servedBy,
    }),
    {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      },
    }
  );
};
