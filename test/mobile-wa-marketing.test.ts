import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, buildServices } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { createPool } from '../src/db/pool.js';
import { hashPassword } from '../src/lib/password.js';
import type { SendResult, WhatsAppProvider } from '../src/whatsapp/provider.js';
import { resetAndSeed } from './helpers.js';

const enabled = !!process.env.TEST_DB_NAME;
const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0]);
const fakeImage = (head: Buffer, size: number) => Buffer.concat([head, randomBytes(Math.max(0, size - head.length))]);

/** Encodes fields + an optional `media` file into a multipart/form-data body, same shape wa_campaign_send expects. */
function multipart(fields: Record<string, string>, file?: { name: string; type: string; data: Buffer }) {
  const boundary = `----t${randomBytes(8).toString('hex')}`;
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  if (file) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="media"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`), file.data, Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

describe.skipIf(!enabled)('wa_marketing_rule_* / wa_rate_list_send / wa_inbox_templates / wa_campaign_* mobile API (real MariaDB schema)', () => {
  const env = loadEnv({
    NODE_ENV: 'test',
    DB_HOST: process.env.TEST_DB_HOST ?? '127.0.0.1', DB_PORT: process.env.TEST_DB_PORT ?? '3306',
    DB_NAME: process.env.TEST_DB_NAME || 'unused', DB_USER: process.env.TEST_DB_USER || 'unused', DB_PASS: process.env.TEST_DB_PASS ?? '',
    APP_SECRET_KEY: 'k',
  } as NodeJS.ProcessEnv);
  const { db, close } = createPool(env);
  const sent: { kind: string; args: unknown[] }[] = [];
  let outcome: SendResult = { success: true, provider_message_id: 'wamid.X', error: null };
  const provider: WhatsAppProvider = {
    async sendTemplate(...a) { sent.push({ kind: 'template', args: a.slice(1) }); return outcome; },
    async sendText(...a) { sent.push({ kind: 'text', args: a.slice(1) }); return outcome; },
    async sendMedia(...a) { sent.push({ kind: 'media', args: a.slice(1) }); return outcome; },
    async uploadMedia(_c, _path, mime) { sent.push({ kind: 'upload', args: [mime] }); return { success: true, media_id: 'media-1', error: null }; },
    async testConnection() { return { success: true, error: null }; },
  };
  let app: Awaited<ReturnType<typeof buildApp>>;
  let h: { authorization: string };

  beforeAll(async () => {
    await resetAndSeed(db);
    const perms = ['whatsapp.settings'];
    await db.execute(`INSERT INTO permissions (id, permission_key, module) VALUES ${perms.map((p, i) => `(${i + 1}, '${p}', 'x')`).join(',')}`);
    await db.execute(`INSERT INTO role_permissions (role_id, permission_id) VALUES ${perms.map((_, i) => `(1, ${i + 1})`).join(',')}`);
    const hash = await hashPassword('pw12345');
    await db.execute('UPDATE users SET password_hash = ? WHERE id = 1', [hash]);
    // customer 2 (seeded, price_list_id NULL) opts in and was just created by the seed -> matches 'new_customers'
    await db.execute("UPDATE customers SET communication_preference = 'WhatsApp' WHERE id = 2");
    await db.execute("INSERT INTO notification_templates (template_key, channel, body, provider_template_name, template_param_order, is_active) VALUES ('order_ready', 'WhatsApp', 'Hi {customer_name}, from {business_name}', 'order_ready_en', '[\"customer_name\"]', 1)");
    app = await buildApp(buildServices(env, db, { provider }));
    h = { authorization: `Bearer ${(await app.inject({ method: 'POST', url: '/api/mobile/login', payload: { username: 'rahul', password: 'pw12345' } })).json().data.token}` };
    // created via the admin route (not a raw INSERT) so access_token_encrypted is a real ciphertext the
    // service's own Crypto instance can decrypt -- a placeholder string would fail decryptAccountConfig.
    await app.inject({ method: 'POST', url: '/api/mobile/wa_account_save', headers: h, payload: { account_name: 'Main', waba_id: 'w1', phone_number_id: 'p1', api_version: 'v21.0', access_token: 'TOK', is_active: true } });
  });
  afterAll(async () => {
    await app?.close();
    await close();
  });

  const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url: `/api/mobile/${url}`, headers: h, payload: payload as object });
  const get = (url: string) => app.inject({ method: 'GET', url: `/api/mobile/${url}`, headers: h });
  const templateId = () => db.query<any>("SELECT id FROM notification_templates WHERE template_key = 'order_ready'").then((r) => r[0].id);

  it('wa_marketing_rules_list / wa_marketing_rule_save / wa_marketing_rule_toggle', async () => {
    const list0 = await get('wa_marketing_rules_list');
    expect(list0.statusCode).toBe(200);
    expect(list0.json().data.segments).toContainEqual({ key: 'new_customers', label: 'New Customers (30 days)' });
    expect(list0.json().data.rules).toEqual([]);

    const tid = await templateId();
    const missing = await post('wa_marketing_rule_save', { rule_name: '', segment_key: 'bogus', template_id: tid });
    expect(missing.statusCode).toBe(422);
    expect(missing.json().error.message).toMatch(/Provide a name/);

    const created = await post('wa_marketing_rule_save', { rule_name: 'Win back', segment_key: 'new_customers', template_id: tid });
    expect(created.statusCode).toBe(200);
    const id = created.json().data.id;

    const list1 = await get('wa_marketing_rules_list');
    const row = list1.json().data.rules.find((r: any) => r.id === id);
    expect(row).toMatchObject({ rule_name: 'Win back', segment_key: 'new_customers', template_id: tid, template_key: 'order_ready', is_active: false });

    const toggled = await post('wa_marketing_rule_toggle', { id });
    expect(toggled.statusCode).toBe(200);
    const list2 = await get('wa_marketing_rules_list');
    expect(list2.json().data.rules.find((r: any) => r.id === id).is_active).toBe(true);
  });

  it('wa_rate_list_price_lists / wa_rate_list_send: validates and sends via WhatsApp', async () => {
    const lists = await get('wa_rate_list_price_lists');
    expect(lists.statusCode).toBe(200);
    expect(lists.json().data.price_lists).toContainEqual({ id: 1, price_list_name: 'Default' });

    const missing = await post('wa_rate_list_send', { customer_id: 0, price_list_id: 0 });
    expect(missing.statusCode).toBe(422);

    const noMobile = await post('wa_rate_list_send', { customer_id: 999999, price_list_id: 1 });
    expect(noMobile.statusCode).toBe(422);
    expect(noMobile.json().error.message).toMatch(/not found/);

    sent.length = 0;
    const r = await post('wa_rate_list_send', { customer_id: 2, price_list_id: 1 });
    expect(r.statusCode).toBe(200);
    expect(r.json().data.sent).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.kind).toBe('text');
    expect(sent[0]!.args[1]).toContain('Shirt (Dry Clean)');
  });

  it('wa_inbox_templates: returns active WhatsApp templates with parsed param_order', async () => {
    const r = await get('wa_inbox_templates');
    expect(r.statusCode).toBe(200);
    const tpl = r.json().data.templates.find((t: any) => t.template_key === 'order_ready');
    expect(tpl).toMatchObject({ body: 'Hi {customer_name}, from {business_name}', provider_template_name: 'order_ready_en', param_order: ['customer_name'] });
  });

  it('wa_campaigns_list / wa_campaign_preview / wa_campaign_send (no media): queues one message per eligible recipient', async () => {
    const list = await get('wa_campaigns_list');
    expect(list.statusCode).toBe(200);
    expect(list.json().data.segments).toContainEqual({ key: 'new_customers', label: 'New Customers (30 days)' });
    expect(list.json().data.templates).toContainEqual({ id: await templateId(), template_key: 'order_ready' });
    expect(list.json().data.campaigns).toEqual([]);

    const badSegment = await get('wa_campaign_preview?segment=bogus');
    expect(badSegment.statusCode).toBe(422);
    const preview = await get('wa_campaign_preview?segment=new_customers');
    expect(preview.statusCode).toBe(200);
    expect(preview.json().data.recipients).toHaveLength(1);
    expect(preview.json().data.recipients[0]).toMatchObject({ id: 2, mobile: '8888888888' });

    const badSend = await post('wa_campaign_send', { campaign_name: '', segment: 'new_customers', template_id: await templateId() });
    expect(badSend.statusCode).toBe(422);

    const r = await post('wa_campaign_send', { campaign_name: 'Diwali Offer', segment: 'new_customers', template_id: await templateId() });
    expect(r.statusCode).toBe(200);
    expect(r.json().data).toMatchObject({ queued: 1, skipped: 0 });
    const campaignId = r.json().data.campaign_id;

    const queueRows = await db.query<any>('SELECT * FROM whatsapp_outbound_queue WHERE campaign_id = ?', [campaignId]);
    expect(queueRows).toHaveLength(1);
    expect(queueRows[0]).toMatchObject({ message_type: 'template', to_number: '918888888888', status: 'Queued' });

    const list2 = await get('wa_campaigns_list');
    expect(list2.json().data.campaigns[0]).toMatchObject({ campaign_name: 'Diwali Offer', segment_key: 'new_customers', recipient_count: 1, status: 'Sending' });
  });

  it('wa_campaign_send (with media): sniffs the image, uploads it once, queues a media message', async () => {
    const image = multipart(
      { campaign_name: 'Photo Blast', segment: 'new_customers', template_id: String(await templateId()) },
      { name: 'promo.jpg', type: 'image/jpeg', data: fakeImage(JPEG_HEAD, 400) },
    );
    sent.length = 0;
    const r = await app.inject({ method: 'POST', url: '/api/mobile/wa_campaign_send', headers: { ...h, ...image.headers }, payload: image.payload });
    expect(r.statusCode).toBe(200);
    expect(r.json().data.queued).toBe(1);
    expect(sent.find((s) => s.kind === 'upload')).toMatchObject({ kind: 'upload', args: ['image/jpeg'] });

    const campaignId = r.json().data.campaign_id;
    const row = (await db.query<any>('SELECT * FROM whatsapp_outbound_queue WHERE campaign_id = ?', [campaignId]))[0];
    expect(row.message_type).toBe('media');
    expect(JSON.parse(row.payload_json)).toMatchObject({ media_id: 'media-1', media_type: 'image' });
  });

  it('wa_campaign_send: rejects a disguised non-image/pdf file and an oversized one', async () => {
    const notAnImage = multipart(
      { campaign_name: 'Bad', segment: 'new_customers', template_id: String(await templateId()) },
      { name: 'x.jpg', type: 'image/jpeg', data: Buffer.from('not actually an image') },
    );
    const badType = await app.inject({ method: 'POST', url: '/api/mobile/wa_campaign_send', headers: { ...h, ...notAnImage.headers }, payload: notAnImage.payload });
    expect(badType.statusCode).toBe(422);
    expect(badType.json().error.message).toMatch(/Media type not allowed/);

    const tooBig = multipart(
      { campaign_name: 'Big', segment: 'new_customers', template_id: String(await templateId()) },
      { name: 'big.jpg', type: 'image/jpeg', data: fakeImage(JPEG_HEAD, 11 * 1024 * 1024) },
    );
    const oversized = await app.inject({ method: 'POST', url: '/api/mobile/wa_campaign_send', headers: { ...h, ...tooBig.headers }, payload: tooBig.payload });
    expect(oversized.statusCode).toBe(422);
    expect(oversized.json().error.message).toMatch(/too large/);
  });

  it('requires whatsapp.settings permission', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/mobile/wa_marketing_rules_list' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/mobile/wa_campaigns_list' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/mobile/wa_inbox_templates' })).statusCode).toBe(401);
  });
});
