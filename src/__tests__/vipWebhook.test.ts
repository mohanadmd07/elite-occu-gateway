import { describe, it, expect, vi } from 'vitest';
import {
  DEFAULT_VIP_GROUP_ID,
  DEFAULT_DAMA_GROUP_ID,
  DEFAULT_FORWARD_WEBHOOK_URL,
  handleVipWebhookPost,
  onRequestGet,
} from '../../functions/api/whatsapp/vip-webhook';

describe('WhatsApp VIP Group Webhook Gateway Proxy (with Fan-Out Splitter)', () => {
  const env = {
    PRIMARY_URL: 'https://elite-occu.vercel.app',
    MIRROR_URL: 'https://elite-occu-mirror.vercel.app',
    GREEN_API_VIP_GROUP_ID: DEFAULT_VIP_GROUP_ID,
  };

  it('forwards non-VIP messages ONLY to elite-doctor-checkin-rev without waking Hospital Occupancy Manager', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const req = new Request('https://elite-occu-gateway.pages.dev/api/whatsapp/vip-webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        typeWebhook: 'incomingMessageReceived',
        idMessage: 'OTHER-1',
        timestamp: 1764590400,
        senderData: { chatId: '120363000000000000@g.us' },
        messageData: { textMessageData: { textMessage: 'doctor check-in message' } },
      }),
    });

    const res = await handleVipWebhookPost(req, env, fetchMock as unknown as typeof fetch);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      ignored: true,
      reason: 'non_vip_group_or_event',
      forwardedToExisting: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(DEFAULT_FORWARD_WEBHOOK_URL);
  });

  it('fans out VIP group messages to BOTH Hospital Occupancy Manager Primary and elite-doctor-checkin-rev', async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true, addedCount: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const req = new Request('https://elite-occu-gateway.pages.dev/api/whatsapp/vip-webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-green-api-webhook-secret': 'sec-abc',
      },
      body: JSON.stringify({
        typeWebhook: 'incomingMessageReceived',
        idMessage: 'VIP-MSG-10',
        timestamp: 1764590400,
        senderData: { chatId: DEFAULT_VIP_GROUP_ID },
        messageData: { textMessageData: { textMessage: 'VIP Ahmed Ali' } },
      }),
    });

    const res = await handleVipWebhookPost(req, env, fetchMock as unknown as typeof fetch);

    expect(res.status).toBe(200);
    expect(res.headers.get('x-vip-served-by')).toBe('primary');
    expect(res.headers.get('x-vip-forwarded-existing')).toBe('true');
    expect(res.headers.get('x-vip-last-message-timestamp')).toBe('2025-12-01T12:00:00.000Z');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const urls = fetchMock.mock.calls.map((c) => c[0]);
    expect(urls).toContain(DEFAULT_FORWARD_WEBHOOK_URL);
    expect(urls).toContain('https://elite-occu.vercel.app/api/whatsapp/vip-group-webhook');
  });

  it('fails over to Mirror when Primary returns 503 while still forwarding to elite-doctor-checkin-rev', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url === DEFAULT_FORWARD_WEBHOOK_URL) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.includes('elite-occu-mirror.vercel.app')) {
        return new Response(JSON.stringify({ ok: true, addedCount: 1 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('Primary disabled', { status: 503 });
    });

    const req = new Request('https://elite-occu-gateway.pages.dev/api/whatsapp/vip-webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        typeWebhook: 'incomingMessageReceived',
        idMessage: 'VIP-MSG-11',
        timestamp: 1764590500,
        senderData: { chatId: DEFAULT_VIP_GROUP_ID },
        messageData: { textMessageData: { textMessage: 'VIP Sara Khaled' } },
      }),
    });

    const res = await handleVipWebhookPost(req, env, fetchMock as unknown as typeof fetch);

    expect(res.status).toBe(200);
    expect(res.headers.get('x-vip-served-by')).toBe('mirror');
    expect(res.headers.get('x-vip-forwarded-existing')).toBe('true');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('isolates failures: VIP processing still succeeds even if elite-doctor-checkin-rev throws', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url === DEFAULT_FORWARD_WEBHOOK_URL) {
        throw new Error('Existing app timeout');
      }
      return new Response(JSON.stringify({ ok: true, addedCount: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const req = new Request('https://elite-occu-gateway.pages.dev/api/whatsapp/vip-webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        typeWebhook: 'incomingMessageReceived',
        idMessage: 'VIP-MSG-12',
        timestamp: 1764590600,
        senderData: { chatId: DEFAULT_VIP_GROUP_ID },
        messageData: { textMessageData: { textMessage: 'VIP Ahmed' } },
      }),
    });

    const res = await handleVipWebhookPost(req, env, fetchMock as unknown as typeof fetch);

    expect(res.status).toBe(200);
    expect(res.headers.get('x-vip-served-by')).toBe('primary');
    expect(res.headers.get('x-vip-forwarded-existing')).toBe('false');
  });

  it('fans out DAMA group messages to BOTH Hospital Occupancy Manager Primary and elite-doctor-checkin-rev', async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true, channel: 'dama', addedCount: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const req = new Request('https://elite-occu-gateway.pages.dev/api/whatsapp/vip-webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        typeWebhook: 'incomingMessageReceived',
        idMessage: 'DAMA-MSG-1',
        timestamp: 1796665624,
        senderData: { chatId: DEFAULT_DAMA_GROUP_ID },
        messageData: {
          textMessageData: {
            textMessage: 'Type: Request\nCategory: Dama\nGroup: Dama Financial\nPatient Name: يحيى تامر محمد خليفه',
          },
        },
      }),
    });

    const res = await handleVipWebhookPost(req, env, fetchMock as unknown as typeof fetch);

    expect(res.status).toBe(200);
    expect(res.headers.get('x-vip-served-by')).toBe('primary');
    expect(res.headers.get('x-webhook-channel')).toBe('dama');
    expect(res.headers.get('x-vip-forwarded-existing')).toBe('true');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const urls = fetchMock.mock.calls.map((c) => c[0]);
    expect(urls).toContain(DEFAULT_FORWARD_WEBHOOK_URL);
    expect(urls).toContain('https://elite-occu.vercel.app/api/whatsapp/vip-group-webhook');
  });

  it('exposes vipGroupId, damaGroupId, forwardWebhookUrl, and lastMessageTimestamp on GET', async () => {
    const res = await onRequestGet({
      request: new Request('https://elite-occu-gateway.pages.dev/api/whatsapp/vip-webhook'),
      env,
      waitUntil: () => {},
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      service: 'whatsapp-vip-webhook-gateway',
      vipGroupId: DEFAULT_VIP_GROUP_ID,
      damaGroupId: DEFAULT_DAMA_GROUP_ID,
      forwardWebhookUrl: DEFAULT_FORWARD_WEBHOOK_URL,
    });
    expect('lastMessageTimestamp' in body).toBe(true);
    expect('lastMessageCairoTime' in body).toBe(true);
  });
});
