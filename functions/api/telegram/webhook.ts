export interface Env {
  PRIMARY_URL?: string;
  MIRROR_URL?: string;
  WEBHOOK_TIMEOUT_MS?: string;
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
const DEFAULT_WEBHOOK_TIMEOUT_MS = 25_000;

function normalizeBaseUrl(raw: string | undefined, fallback: string): string {
  const cleaned = (raw || '').trim().replace(/\/+$/, '');
  return cleaned || fallback;
}

function shouldFailoverStatus(status: number): boolean {
  return status >= 500 || status === 429;
}

async function forwardToNode(
  baseUrl: string,
  rawBody: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<Response> {
  const targetUrl = `${baseUrl}/api/telegram/webhook`;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    return await fetchImpl(targetUrl, {
      method: 'POST',
      headers,
      body: rawBody,
      ...(controller ? { signal: controller.signal } : {}),
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function proxyTelegramWebhook(
  request: Request,
  env: Env,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const primaryUrl = normalizeBaseUrl(env?.PRIMARY_URL, DEFAULT_PRIMARY_URL);
  const mirrorUrl = normalizeBaseUrl(env?.MIRROR_URL, DEFAULT_MIRROR_URL);
  const parsedTimeout = Number(env?.WEBHOOK_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : DEFAULT_WEBHOOK_TIMEOUT_MS;

  const rawBody = await request.text();
  const forwardHeaders: Record<string, string> = {
    'Content-Type': request.headers.get('Content-Type') || 'application/json',
    'x-telegram-gateway-proxy': '1',
  };

  const secretHeader = request.headers.get('x-telegram-bot-api-secret-token');
  if (secretHeader) {
    forwardHeaders['x-telegram-bot-api-secret-token'] = secretHeader;
  }

  // 1. Try Primary first
  try {
    const primaryRes = await forwardToNode(primaryUrl, rawBody, forwardHeaders, fetchImpl, timeoutMs);
    if (primaryRes.ok || !shouldFailoverStatus(primaryRes.status)) {
      return new Response(await primaryRes.text(), {
        status: primaryRes.status,
        headers: {
          'Content-Type': primaryRes.headers.get('Content-Type') || 'application/json',
          'x-telegram-served-by': 'primary',
        },
      });
    }
    console.warn(
      `[Telegram Gateway] Primary returned HTTP ${primaryRes.status}, failing over to mirror...`
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[Telegram Gateway] Primary unreachable (${msg}), failing over to mirror...`);
  }

  // 2. Fail over to Mirror
  try {
    const mirrorRes = await forwardToNode(mirrorUrl, rawBody, forwardHeaders, fetchImpl, timeoutMs);
    return new Response(await mirrorRes.text(), {
      status: mirrorRes.status,
      headers: {
        'Content-Type': mirrorRes.headers.get('Content-Type') || 'application/json',
        'x-telegram-served-by': 'mirror',
      },
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[Telegram Gateway] Both primary and mirror failed: ${msg}`);
    return new Response(
      JSON.stringify({ ok: false, error: 'Both primary and mirror nodes are unreachable.' }),
      { status: 502, headers: { 'Content-Type': 'application/json' } }
    );
  }
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
  return proxyTelegramWebhook(context.request, context.env);
};

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const primary = normalizeBaseUrl(context.env?.PRIMARY_URL, DEFAULT_PRIMARY_URL);
  const mirror = normalizeBaseUrl(context.env?.MIRROR_URL, DEFAULT_MIRROR_URL);
  return new Response(
    JSON.stringify({
      ok: true,
      service: 'telegram-webhook-gateway',
      primary,
      mirror,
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
