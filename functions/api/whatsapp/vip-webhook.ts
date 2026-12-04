export interface Env {
  PRIMARY_URL?: string;
  MIRROR_URL?: string;
  GREEN_API_VIP_GROUP_ID?: string;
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

export async function handleVipWebhookPost(
  request: Request,
  env: Env,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (p: Promise<unknown>) => void
): Promise<Response> {
  const vipGroupId = (env?.GREEN_API_VIP_GROUP_ID || DEFAULT_VIP_GROUP_ID).trim();
  const rawBody = await request.text();

  let parsed: any = null;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return new Response(JSON.stringify({ ok: false, ignored: true, reason: 'invalid_json' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const chatId = String(parsed?.senderData?.chatId || '').trim();
  const typeWebhook = String(parsed?.typeWebhook || '').trim();

  // Pre-filter in <1ms: ignore every chat/group except the configured VIP group
  if (
    chatId !== vipGroupId ||
    (typeWebhook && typeWebhook !== 'incomingMessageReceived' && typeWebhook !== 'outgoingMessageReceived')
  ) {
    return new Response(
      JSON.stringify({ ok: true, ignored: true, reason: 'non_vip_group_or_event' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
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

  // 1. Forward to Primary first
  try {
    const primaryRes = await fetchImpl(`${primaryUrl}/api/whatsapp/vip-group-webhook`, {
      method: 'POST',
      headers: forwardHeaders,
      body: rawBody,
    });
    if (primaryRes.ok) {
      await persistState('primary');
      return new Response(await primaryRes.text(), {
        status: primaryRes.status,
        headers: {
          'Content-Type': primaryRes.headers.get('Content-Type') || 'application/json',
          'x-vip-served-by': 'primary',
          'x-vip-last-message-timestamp': messageTimestampIso,
        },
      });
    }
    console.warn(`[VIP Gateway] Primary returned HTTP ${primaryRes.status}, failing over to mirror...`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[VIP Gateway] Primary unreachable (${msg}), failing over to mirror...`);
  }

  // 2. Fail over to Mirror
  try {
    const mirrorRes = await fetchImpl(`${mirrorUrl}/api/whatsapp/vip-group-webhook`, {
      method: 'POST',
      headers: forwardHeaders,
      body: rawBody,
    });
    if (mirrorRes.ok) {
      await persistState('mirror');
    }
    return new Response(await mirrorRes.text(), {
      status: mirrorRes.status,
      headers: {
        'Content-Type': mirrorRes.headers.get('Content-Type') || 'application/json',
        'x-vip-served-by': 'mirror',
        'x-vip-last-message-timestamp': messageTimestampIso,
      },
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[VIP Gateway] Both primary and mirror failed: ${msg}`);
    return new Response(
      JSON.stringify({ ok: false, error: 'Both primary and mirror nodes are unreachable.' }),
      { status: 502, headers: { 'Content-Type': 'application/json' } }
    );
  }
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
  return handleVipWebhookPost(context.request, context.env, fetch, context.waitUntil);
};

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const vipGroupId = (context.env?.GREEN_API_VIP_GROUP_ID || DEFAULT_VIP_GROUP_ID).trim();
  const cached = await readCachedState();
  return new Response(
    JSON.stringify({
      ok: true,
      service: 'whatsapp-vip-webhook-gateway',
      vipGroupId,
      lastMessageTimestamp: cached?.lastMessageTimestamp ?? null,
      lastMessageCairoTime: cached?.lastMessageCairoTime ?? null,
      lastMessageId: cached?.lastMessageId ?? null,
      servedBy: cached?.servedBy ?? null,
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
