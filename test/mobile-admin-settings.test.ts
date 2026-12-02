import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, buildServices } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { createPool } from '../src/db/pool.js';
import { hashPassword } from '../src/lib/password.js';
import { resetAndSeed } from './helpers.js';

const enabled = !!process.env.TEST_DB_NAME;
const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0]);
const fakeImage = (head: Buffer, size: number) => Buffer.concat([head, randomBytes(Math.max(0, size - head.length))]);

function multipart(file: { name: string; type: string; data: Buffer }) {
  const boundary = `----t${randomBytes(8).toString('hex')}`;
  const parts: Buffer[] = [
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`),
    file.data, Buffer.from(`\r\n--${boundary}--\r\n`),
  ];
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

describe.skipIf(!enabled)('admin_settings_* / admin_print_settings_* / admin_logo_* mobile API (real MariaDB schema)', () => {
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
    const perms = ['admin.settings', 'branding.manage', 'master.manage'];
    await db.execute(`INSERT INTO permissions (id, permission_key, module) VALUES ${perms.map((p, i) => `(${i + 1}, '${p}', 'x')`).join(',')}`);
    await db.execute(`INSERT INTO role_permissions (role_id, permission_id) VALUES ${perms.map((_, i) => `(1, ${i + 1})`).join(',')}`);
    const hash = await hashPassword('pw12345');
    await db.execute('UPDATE users SET password_hash = ? WHERE id = 1', [hash]);
    app = await buildApp(buildServices(env, db));
    h = { authorization: `Bearer ${(await app.inject({ method: 'POST', url: '/api/mobile/login', payload: { username: 'rahul', password: 'pw12345' } })).json().data.token}` };
  });
  afterAll(async () => {
    await app?.close();
    await close();
  });

  const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url: `/api/mobile/${url}`, headers: h, payload: payload as object });
  const get = (url: string) => app.inject({ method: 'GET', url: `/api/mobile/${url}`, headers: h });

  it('admin_settings_get / admin_settings_save: round-trips business settings, validates prefix/digits, saves per-store prefix', async () => {
    const before = await get('admin_settings_get');
    expect(before.statusCode).toBe(200);
    expect(before.json().data.settings).toMatchObject({ allow_overpayment: false, short_order_code_enabled: expect.any(Boolean) });
    expect(before.json().data.logo_url).toBeNull();
    const storeId = before.json().data.stores[0].id;

    const badPrefix = await post('admin_settings_save', { short_order_code_prefix: 'AB' });
    expect(badPrefix.statusCode).toBe(422);
    expect(badPrefix.json().error.message).toMatch(/exactly one alphabetic character/);

    const badDigits = await post('admin_settings_save', { short_order_code_digits: 11 });
    expect(badDigits.statusCode).toBe(422);

    const saved = await post('admin_settings_save', {
      business_name: 'My Shop', gstin: '07ABCDE1234F1Z5', allow_overpayment: true, short_order_code_prefix: 'z',
      store_prefixes: [{ store_id: storeId, code_prefix: 'q' }],
    });
    expect(saved.statusCode).toBe(200);

    const after = await get('admin_settings_get');
    expect(after.json().data.settings).toMatchObject({ business_name: 'My Shop', gstin: '07ABCDE1234F1Z5', allow_overpayment: true, short_order_code_prefix: 'Z' });
    expect(after.json().data.stores[0]).toMatchObject({ code_prefix: 'Q' });

    expect((await app.inject({ method: 'GET', url: '/api/mobile/admin_settings_get' })).statusCode).toBe(401);
  });

  it('admin_logo_upload / admin_logo_delete: validates, uploads, replaces, deletes', async () => {
    const notAnImage = multipart({ name: 'x.txt', type: 'text/plain', data: Buffer.from('hello') });
    const badUpload = await app.inject({ method: 'POST', url: '/api/mobile/admin_logo_upload', headers: { ...h, ...notAnImage.headers }, payload: notAnImage.payload });
    expect(badUpload.statusCode).toBe(422);
    expect(badUpload.json().error.message).toMatch(/not a valid image/);

    const image1 = multipart({ name: 'logo.jpg', type: 'image/jpeg', data: fakeImage(JPEG_HEAD, 200) });
    const up1 = await app.inject({ method: 'POST', url: '/api/mobile/admin_logo_upload', headers: { ...h, ...image1.headers }, payload: image1.payload });
    expect(up1.statusCode).toBe(200);
    const url1 = up1.json().data.logo_url;
    expect(url1).toMatch(/\/uploads\/logo\//);

    const got = await get('admin_settings_get');
    expect(got.json().data.logo_url).toBe(url1);

    // uploading a second logo replaces (deletes) the first
    const image2 = multipart({ name: 'logo2.jpg', type: 'image/jpeg', data: fakeImage(JPEG_HEAD, 300) });
    const up2 = await app.inject({ method: 'POST', url: '/api/mobile/admin_logo_upload', headers: { ...h, ...image2.headers }, payload: image2.payload });
    expect(up2.json().data.logo_url).not.toBe(url1);

    const del = await post('admin_logo_delete', {});
    expect(del.statusCode).toBe(200);
    expect((await get('admin_settings_get')).json().data.logo_url).toBeNull();
  });

  it('admin_print_settings_get / admin_print_settings_save: tag/invoice/delivery configs round-trip', async () => {
    const r = await get('admin_print_settings_get');
    expect(r.statusCode).toBe(200);
    const storeId = r.json().data.store_id;
    expect(r.json().data.tag).toMatchObject({ tag_unit: 'in' });

    const saveTag = await post('admin_print_settings_save', { store_id: storeId, form: 'tag', tag_unit: 'mm', tag_width: 40, tag_height: 80, tag_printer_name: 'Zebra' });
    expect(saveTag.statusCode).toBe(200);
    const afterTag = await get('admin_print_settings_get');
    expect(afterTag.json().data.tag).toMatchObject({ tag_unit: 'mm', tag_width_mm: 40, tag_height_mm: 80, tag_printer_name: 'Zebra' });

    const saveInvoice = await post('admin_print_settings_save', { store_id: storeId, form: 'invoice', invoice_printer_type: 'thermal', invoice_unit: 'mm', invoice_width: 80, invoice_paper_size: '80mm' });
    expect(saveInvoice.statusCode).toBe(200);

    const badForm = await post('admin_print_settings_save', { store_id: storeId, form: 'bogus' });
    expect(badForm.statusCode).toBe(422);

    const badWidth = await post('admin_print_settings_save', { store_id: storeId, form: 'tag', tag_unit: 'mm', tag_width: -5, tag_height: 80 });
    expect(badWidth.statusCode).toBe(422);
  });
});
