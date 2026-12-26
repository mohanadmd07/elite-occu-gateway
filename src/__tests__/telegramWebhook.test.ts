import { describe, it, expect, vi } from 'vitest';
import { proxyTelegramWebhook, onRequestGet } from '../../functions/api/telegram/webhook';

describe('Telegram Webhook Gateway Proxy', () => {
  const env = {
    PRIMARY_URL: 'https://elite-occu.vercel.app',
    MIRROR_URL: 'https://elite-occu-mirror.vercel.app',
  };

  it('forwards POST update to primary first and does NOT call mirror when primary succeeds', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const req = new Request('https://elite-occu-gateway.pages.dev/api/telegram/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-telegram-bot-api-secret-token': 'secret-123',
      },
      body: JSON.stringify({ update_id: 1, message: { text: 'Refined' } }),
    });

    const res = await proxyTelegramWebhook(req, env, fetchMock as unknown as typeof fetch);

    expect(res.status).toBe(200);
    expect(res.headers.get('x-telegram-served-by')).toBe('primary');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://elite-occu.vercel.app/api/telegram/webhook',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'x-telegram-bot-api-secret-token': 'secret-123',
          'x-telegram-gateway-proxy': '1',
        }),
      })
    );
  });

  it('fails over to mirror when primary returns 503', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('elite-occu-mirror.vercel.app')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('Quota exceeded', { status: 503 });
    });

    const req = new Request('https://elite-occu-gateway.pages.dev/api/telegram/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ update_id: 2, message: { text: 'Duty' } }),
    });

    const res = await proxyTelegramWebhook(req, env, fetchMock as unknown as typeof fetch);

    expect(res.status).toBe(200);
    expect(res.headers.get('x-telegram-served-by')).toBe('mirror');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe('https://elite-occu.vercel.app/api/telegram/webhook');
    expect(fetchMock.mock.calls[1][0]).toBe('https://elite-occu-mirror.vercel.app/api/telegram/webhook');
  });

  it('fails over to mirror when primary throws a network error', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('elite-occu-mirror.vercel.app')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      throw new Error('ECONNREFUSED');
    });

    const req = new Request('https://elite-occu-gateway.pages.dev/api/telegram/webhook', {
      method: 'POST',
      body: JSON.stringify({ update_id: 3, message: { text: 'whatsapp' } }),
    });

    const res = await proxyTelegramWebhook(req, env, fetchMock as unknown as typeof fetch);

    expect(res.status).toBe(200);
    expect(res.headers.get('x-telegram-served-by')).toBe('mirror');
  });

  it('does NOT fail over to mirror when primary times out (prevents duplicate Telegram replies)', async () => {
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });

    const req = new Request('https://elite-occu-gateway.pages.dev/api/telegram/webhook', {
      method: 'POST',
      body: JSON.stringify({ update_id: 4, callback_query: { id: 'cq1', data: 'cc:summary' } }),
    });

    const res = await proxyTelegramWebhook(
      req,
      { ...env, WEBHOOK_TIMEOUT_MS: '20' },
      fetchMock as unknown as typeof fetch
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('x-telegram-served-by')).toBe('primary-timeout-deferred');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = await res.json();
    expect(body).toEqual({ ok: true, deferred: true, reason: 'primary_timeout_no_failover' });
  });

  it('returns status JSON on GET', async () => {
    const res = await onRequestGet({
      request: new Request('https://elite-occu-gateway.pages.dev/api/telegram/webhook'),
      env,
      waitUntil: () => {},
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      ok: true,
      service: 'telegram-webhook-gateway',
      primary: 'https://elite-occu.vercel.app',
      mirror: 'https://elite-occu-mirror.vercel.app',
    });
  });
});
