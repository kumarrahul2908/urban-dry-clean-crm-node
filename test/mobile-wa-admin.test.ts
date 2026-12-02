import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, buildServices } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { createPool } from '../src/db/pool.js';
import { hashPassword } from '../src/lib/password.js';
import { resetAndSeed } from './helpers.js';

const enabled = !!process.env.TEST_DB_NAME;

describe.skipIf(!enabled)('wa_account_* / wa_template_* mobile API (real MariaDB schema)', () => {
  const env = loadEnv({
    NODE_ENV: 'test',
    DB_HOST: process.env.TEST_DB_HOST ?? '127.0.0.1', DB_PORT: process.env.TEST_DB_PORT ?? '3306',
    DB_NAME: process.env.TEST_DB_NAME || 'unused', DB_USER: process.env.TEST_DB_USER || 'unused', DB_PASS: process.env.TEST_DB_PASS ?? '',
    APP_SECRET_KEY: 'k',
  } as NodeJS.ProcessEnv);
  const { db, close } = createPool(env);
  let app: Awaited<ReturnType<typeof buildApp>>;
  let h: { authorization: string };

  beforeAll(async () => {
    await resetAndSeed(db);
    const perms = ['whatsapp.settings'];
    await db.execute(`INSERT INTO permissions (id, permission_key, module) VALUES ${perms.map((p, i) => `(${i + 1}, '${p}', 'x')`).join(',')}`);
    await db.execute(`INSERT INTO role_permissions (role_id, permission_id) VALUES ${perms.map((_, i) => `(1, ${i + 1})`).join(',')}`);
    const hash = await hashPassword('pw12345');
    // a fixed store_id would store-scope wa_analytics (joined via orders.store_id) and exclude any
    // ad hoc/campaign message not tied to an order -- cleared so this test's company-wide view matches
    await db.execute('UPDATE users SET password_hash = ?, store_id = NULL WHERE id = 1', [hash]);
    app = await buildApp(buildServices(env, db));
    h = { authorization: `Bearer ${(await app.inject({ method: 'POST', url: '/api/mobile/login', payload: { username: 'rahul', password: 'pw12345' } })).json().data.token}` };
  });
  afterAll(async () => {
    await app?.close();
    await close();
  });

  const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url: `/api/mobile/${url}`, headers: h, payload: payload as object });
  const get = (url: string) => app.inject({ method: 'GET', url: `/api/mobile/${url}`, headers: h });

  it('wa_account_save: validates, creates, updates (credentials write-only), deletes', async () => {
    const missingWaba = await post('wa_account_save', { account_name: 'Main', phone_number_id: 'p1', api_version: 'v21.0', access_token: 'TOK' });
    expect(missingWaba.statusCode).toBe(422);
    expect(missingWaba.json().error.message).toBe('WABA ID is required.');

    const badVersion = await post('wa_account_save', { account_name: 'Main', waba_id: 'w1', phone_number_id: 'p1', api_version: '21', access_token: 'TOK' });
    expect(badVersion.json().error.message).toMatch(/API version/);

    const created = await post('wa_account_save', { account_name: 'Main', waba_id: 'w1', phone_number_id: 'p1', api_version: 'v21.0', access_token: 'TOK', is_active: true });
    expect(created.statusCode).toBe(200);
    const accountId = created.json().data.id;

    const list = await get('wa_accounts_list');
    const row = list.json().data.accounts.find((a: any) => a.id === accountId);
    expect(row).toMatchObject({ account_name: 'Main', waba_id: 'w1', phone_number_id: 'p1', is_active: true });
    expect(row.access_token_encrypted).toBeUndefined();
    expect(row.access_token).toBeUndefined();

    const updated = await post('wa_account_save', { id: accountId, account_name: 'Main Updated', waba_id: 'w1', phone_number_id: 'p1', api_version: 'v22.0', is_active: true });
    expect(updated.statusCode).toBe(200);
    expect((await db.query<any>('SELECT account_name, api_version FROM whatsapp_accounts WHERE id = ?', [accountId]))[0]).toMatchObject({ account_name: 'Main Updated', api_version: 'v22.0' });

    const del = await post('wa_account_delete', { id: accountId });
    expect(del.statusCode).toBe(200);
    expect(await db.query('SELECT id FROM whatsapp_accounts WHERE id = ?', [accountId])).toHaveLength(0);

    expect((await post('wa_account_delete', { id: 999999 })).statusCode).toBe(404);
  });

  it('wa_template_save: validates, creates, updates, catches duplicate key+channel, deletes', async () => {
    const missing = await post('wa_template_save', { channel: 'WhatsApp', body: 'hi' });
    expect(missing.statusCode).toBe(422);
    expect(missing.json().error.message).toBe('Template key is required.');

    const created = await post('wa_template_save', { template_key: 'order_ready', channel: 'WhatsApp', body: 'Hi {customer_name}', is_active: true });
    expect(created.statusCode).toBe(200);
    const id = created.json().data.id;

    const dup = await post('wa_template_save', { template_key: 'order_ready', channel: 'WhatsApp', body: 'dup' });
    expect(dup.statusCode).toBe(422);
    expect(dup.json().error.message).toMatch(/already exists/);

    const list = await get('wa_templates_list');
    expect(list.json().data.templates.find((t: any) => t.id === id)).toMatchObject({ template_key: 'order_ready', channel: 'WhatsApp', is_active: true });
    expect(list.json().data.known_variables).toContain('{customer_name}');

    const updated = await post('wa_template_save', { id, template_key: 'order_ready', channel: 'WhatsApp', body: 'Updated body', is_active: false });
    expect(updated.statusCode).toBe(200);
    expect((await db.query<any>('SELECT body, is_active FROM notification_templates WHERE id = ?', [id]))[0]).toMatchObject({ body: 'Updated body', is_active: 0 });

    const del = await post('wa_template_delete', { id });
    expect(del.statusCode).toBe(200);
    expect(await db.query('SELECT id FROM notification_templates WHERE id = ?', [id])).toHaveLength(0);
  });

  it('requires whatsapp.settings permission', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/mobile/wa_accounts_list' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/mobile/wa_templates_list' })).statusCode).toBe(401);
  });

  it('wa_analytics: counters, rates, and per-campaign stats for a date range', async () => {
    await db.execute(
      `INSERT INTO whatsapp_outbound_queue (to_number, payload_json, status) VALUES
       ('910000000001', '{}', 'Sent'), ('910000000002', '{}', 'Delivered'), ('910000000003', '{}', 'Read'),
       ('910000000004', '{}', 'Failed'), ('910000000005', '{}', 'Queued')`);
    const r = await get('wa_analytics');
    expect(r.statusCode).toBe(200);
    const d = r.json().data;
    expect(d.counters).toMatchObject({ sent: 1, delivered: 1, read: 1, failed: 1, queued: 1 });
    // totalSent = sent+delivered+read = 3; delivered+read = 2 -> deliveryRate = 2/3*100 = 66.7
    expect(d.delivery_rate).toBeCloseTo(66.7, 1);
    expect(d.read_rate).toBeCloseTo(33.3, 1);
    // totalAttempted = 5, failed = 1 -> 20.0
    expect(d.failure_rate).toBeCloseTo(20.0, 1);

    const templateId = (await db.execute("INSERT INTO notification_templates (template_key, channel, body) VALUES ('campaign_tpl', 'WhatsApp', 'hi')")).insertId;
    const accountId = (await db.execute("INSERT INTO whatsapp_accounts (account_name, provider, waba_id, phone_number_id, access_token_encrypted, api_version, is_active) VALUES ('Main', 'meta', 'w1', 'p1', 'enc', 'v21.0', 1)")).insertId;
    await db.execute("INSERT INTO whatsapp_campaigns (campaign_name, segment_key, template_id, account_id, recipient_count) VALUES ('Diwali Offer', 'all', ?, ?, 2)", [templateId, accountId]);
    const r2 = await get('wa_analytics');
    expect(r2.json().data.campaign_stats.find((c: any) => c.campaign_name === 'Diwali Offer')).toMatchObject({ recipients: 0 });
  });
});
