import { describe, it, expect, vi } from 'vitest';
import {
  DEFAULT_VIP_GROUP_ID,
  handleVipWebhookPost,
  onRequestGet,
} from '../../functions/api/whatsapp/vip-webhook';

describe('WhatsApp VIP Group Webhook Gateway Proxy', () => {
  const env = {
    PRIMARY_URL: 'https://elite-occu.vercel.app',
    MIRROR_URL: 'https://elite-occu-mirror.vercel.app',
    GREEN_API_VIP_GROUP_ID: DEFAULT_VIP_GROUP_ID,
  };

  it('drops non-VIP group messages in <1ms without calling Primary or Mirror', async () => {
    const fetchMock = vi.fn();

    const req = new Request('https://elite-occu-gateway.pages.dev/api/whatsapp/vip-webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        typeWebhook: 'incomingMessageReceived',
        idMessage: 'OTHER-1',
        timestamp: 1764590400,
        senderData: { chatId: '120363000000000000@g.us' },
        messageData: { textMessageData: { textMessage: 'hello from another group' } },
      }),
    });

    const res = await handleVipWebhookPost(req, env, fetchMock as unknown as typeof fetch);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ ok: true, ignored: true, reason: 'non_vip_group_or_event' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards VIP group messages to Primary with x-vip-message-timestamp header', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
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
    expect(res.headers.get('x-vip-last-message-timestamp')).toBe('2025-12-01T12:00:00.000Z');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://elite-occu.vercel.app/api/whatsapp/vip-group-webhook',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'x-vip-gateway-proxy': '1',
          'x-vip-message-timestamp': '2025-12-01T12:00:00.000Z',
          'x-green-api-webhook-secret': 'sec-abc',
        }),
      })
    );
  });

  it('fails over to Mirror when Primary returns 503', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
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
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe('https://elite-occu.vercel.app/api/whatsapp/vip-group-webhook');
    expect(fetchMock.mock.calls[1][0]).toBe('https://elite-occu-mirror.vercel.app/api/whatsapp/vip-group-webhook');
  });

  it('exposes vipGroupId and lastMessageTimestamp on GET', async () => {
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
    });
    expect('lastMessageTimestamp' in body).toBe(true);
    expect('lastMessageCairoTime' in body).toBe(true);
  });
});
