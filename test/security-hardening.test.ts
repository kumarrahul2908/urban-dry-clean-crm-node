import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, buildServices } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { createPool } from '../src/db/pool.js';
import { hashPassword } from '../src/lib/password.js';
import { dbUserFor } from '../src/tenancy/provision.js';
import { fputcsv } from '../src/web/csv.js';
import { resetAndSeed } from './helpers.js';

/** Findings of the Dec-2026 security review: each case below failed before the fix. */
describe('csv / provisioning helpers', () => {
  it('neutralises spreadsheet formulas but not numbers', () => {
    expect(fputcsv(['=1+1', '+cmd|x', '@SUM(A1)', '-5.50', '+919999999999', 'plain'])).toBe(`'=1+1,'+cmd|x,'@SUM(A1),-5.50,+919999999999,plain\n`);
  });
  it('long slugs get distinct DB users (no 32-char truncation collision)', () => {
    const a = dbUserFor('a'.repeat(29) + 'x'), b = dbUserFor('a'.repeat(29) + 'y');
    expect(a).not.toBe(b); expect(a.length).toBeLessThanOrEqual(32); expect(b.length).toBeLessThanOrEqual(32);
    expect(dbUserFor('shop')).toBe('udc_shop');
  });
});

const on = !!process.env.TEST_DB_NAME;
describe.skipIf(!on)('web security hardening', () => {
  const env = loadEnv({ NODE_ENV: 'test', DB_HOST: process.env.TEST_DB_HOST ?? '127.0.0.1', DB_PORT: process.env.TEST_DB_PORT ?? '3306', DB_NAME: process.env.TEST_DB_NAME || 'x', DB_USER: process.env.TEST_DB_USER || 'x', DB_PASS: process.env.TEST_DB_PASS ?? '', APP_SECRET_KEY: 'k', APP_TIMEZONE: 'Asia/Kolkata', APP_URL: 'https://example.test', UPLOAD_DIR: mkdtempSync(join(tmpdir(), 'udc-sec-')) } as NodeJS.ProcessEnv);
  const { db, close } = createPool(env);
  let app: Awaited<ReturnType<typeof buildApp>>;
  const PW = 'pw-12345-ok';

  beforeAll(async () => {
    await resetAndSeed(db);
    const perm = async (key: string) => { await db.execute('INSERT IGNORE INTO permissions (permission_key, module) VALUES (?, ?)', [key, 'x']); };
    for (const k of ['users.manage', 'orders.view', 'orders.edit', 'orders.cancel', 'payments.view', 'accounts.view', 'billing.view']) await perm(k);
    await db.execute("INSERT INTO roles (id, role_name) VALUES (2, 'Super Admin'), (3, 'Users Manager'), (4, 'Counter')");
    await db.execute("INSERT INTO role_permissions (role_id, permission_id) SELECT 3, id FROM permissions WHERE permission_key IN ('users.manage')");
    await db.execute("INSERT INTO role_permissions (role_id, permission_id) SELECT 4, id FROM permissions WHERE permission_key IN ('orders.view','orders.edit','orders.cancel','accounts.view')");
    await db.execute("INSERT INTO role_permissions (role_id, permission_id) SELECT 2, id FROM permissions");
    await db.execute("INSERT INTO stores (id, organization_id, store_name, store_type, is_active) VALUES (2, 1, 'Branch', 'branch', 1)");
    const h = await hashPassword(PW);
    await db.execute('INSERT INTO users (id, role_id, full_name, username, password_hash, store_id, is_active) VALUES (20, 2, "Owner", "owner", ?, NULL, 1), (21, 3, "Mgr", "mgr", ?, 1, 1), (22, 4, "Counter1", "c1", ?, 1, 1), (23, 4, "Counter2", "c2", ?, 2, 1)', [h, h, h, h]);
    app = await buildApp(buildServices(env, db)); await app.ready();
  });
  afterAll(async () => { await app?.close(); await close(); });

  const csrfOf = (html: string) => /name="csrf_token" value="([0-9a-f]{64})"/.exec(html)?.[1] ?? /name="csrf-token" content="([0-9a-f]{64})"/.exec(html)?.[1] ?? '';
  const cookieOf = (r: { headers: Record<string, unknown> }, old = '') => { const sc = r.headers['set-cookie']; const c = (Array.isArray(sc) ? sc : sc ? [String(sc)] : []).map((x) => x.split(';')[0]!).find((x) => x.startsWith('udc_sid=')); return c ?? old; };
  const login = async (username: string, password = PW) => {
    const g = await app.inject({ method: 'GET', url: '/modules/auth/login.php' });
    let cookie = cookieOf(g);
    const p = await app.inject({ method: 'POST', url: '/modules/auth/login.php', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ csrf_token: csrfOf(g.body), username, password }).toString() });
    cookie = cookieOf(p, cookie);
    return { cookie, status: p.statusCode, body: p.body };
  };
  const get = (cookie: string, url: string) => app.inject({ method: 'GET', url, headers: { cookie } });
  const post = async (cookie: string, url: string, fields: Record<string, string>, csrfFrom = url) => {
    const page = await get(cookie, csrfFrom);
    return app.inject({ method: 'POST', url, headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ csrf_token: csrfOf(page.body), ...fields }).toString() });
  };

  it('a users.manage holder cannot create/assign/touch a Super Admin', async () => {
    const mgr = await login('mgr');
    expect(mgr.status).toBe(302);
    const page = await get(mgr.cookie, '/modules/admin/users.php');
    expect(/<option[^>]*>\s*Super Admin/.test(page.body)).toBe(false); // not offered in the role list
    const create = await post(mgr.cookie, '/modules/admin/users.php', { action: 'create', full_name: 'Evil', username: 'evil', role_id: '2', password: 'password-123', is_active: 'on' });
    expect(create.statusCode).toBe(200); // re-rendered with an error, no redirect
    expect((await db.query('SELECT id FROM users WHERE username = ?', ['evil'])).length).toBe(0);
    const promote = await post(mgr.cookie, '/modules/admin/users.php', { action: 'update', user_id: '21', full_name: 'Mgr', username: 'mgr', role_id: '2', is_active: 'on' });
    expect(promote.statusCode).toBe(200);
    expect(Number((await db.query<{ role_id: number }>('SELECT role_id FROM users WHERE id = 21'))[0]!.role_id)).toBe(3);
    const takeover = await post(mgr.cookie, '/modules/admin/users.php', { action: 'update', user_id: '20', full_name: 'Owner', username: 'owner', role_id: '3', password: 'hacked-pass-1', is_active: 'on' });
    expect(takeover.statusCode).toBe(200);
    expect(Number((await db.query<{ role_id: number }>('SELECT role_id FROM users WHERE id = 20'))[0]!.role_id)).toBe(2);
    const owner = await login('owner'); expect(owner.status).toBe(302); // old password still works
    // the Super Admin can still manage users
    const ok = await post(owner.cookie, '/modules/admin/users.php', { action: 'create', full_name: 'Fine', username: 'fine', role_id: '4', password: 'password-123', is_active: 'on' });
    expect(ok.statusCode).toBe(302);
  });

  it('deactivating a user ends their open web session; a password change ends the others', async () => {
    const owner = await login('owner');
    const s1 = await login('c1'), s2 = await login('c1');
    expect((await get(s1.cookie, '/modules/orders/list.php')).statusCode).toBe(200);
    // password change from session 2 -> session 1 is logged out, session 2 survives
    const chg = await post(s2.cookie, '/modules/auth/change-password.php', { current_password: PW, new_password: 'new-pass-12345', new_password_confirm: 'new-pass-12345' });
    expect(chg.statusCode).toBeLessThan(400);
    expect((await get(s1.cookie, '/modules/orders/list.php')).statusCode).toBe(302); // other session ended
    expect((await get(s2.cookie, '/modules/orders/list.php')).statusCode).toBe(200); // the one that changed it stays
    const s3 = await login('c1', 'new-pass-12345');
    expect(s3.status).toBe(302);
    expect((await get(s3.cookie, '/modules/orders/list.php')).statusCode).toBe(200);
    const off = await post(owner.cookie, '/modules/admin/users.php', { action: 'toggle_active', user_id: '22' });
    expect(off.statusCode).toBe(302);
    const after = await get(s3.cookie, '/modules/orders/list.php');
    expect(after.statusCode).toBe(302); expect(String(after.headers.location)).toContain('login.php');
    await db.execute('UPDATE users SET is_active = 1 WHERE id = 22');
  });

  it('unknown and deactivated accounts get the generic message', async () => {
    const unknown = await login('nobody-here', 'whatever-1');
    expect(unknown.body).toContain('Invalid username or password.');
    await db.execute('UPDATE users SET is_active = 0 WHERE id = 23');
    const wrong = await login('c2', 'wrong-password');
    expect(wrong.body).toContain('Invalid username or password.');
    expect(wrong.body).not.toContain('deactivated');
    await db.execute('UPDATE users SET is_active = 1 WHERE id = 23');
  });

  it('a 15-minute account lock lasts 15 minutes (locked_until is in the DB session time zone, not UTC)', async () => {
    await db.execute('UPDATE users SET locked_until = NOW() + INTERVAL 15 MINUTE WHERE id = 23');
    const r = await login('c2');
    const mins = Number(/Try again in (\d+) minute/.exec(r.body)?.[1]);
    expect(mins).toBeGreaterThan(0); expect(mins).toBeLessThanOrEqual(15);
    await db.execute('UPDATE users SET locked_until = NULL, failed_login_count = 0 WHERE id = 23');
  });

  it('a store-bound login cannot change another store\'s order, and cannot read it when the business scopes orders to the store', async () => {
    await db.execute("INSERT INTO orders (id, order_number, customer_id, price_list_id, store_id, status_id, order_date, due_date, order_mode, grand_total, current_due) VALUES (900, 'X900', 1, 1, 2, (SELECT id FROM order_statuses WHERE status_key = 'new' OR status_key <> 'cancelled' ORDER BY id LIMIT 1), CURDATE(), CURDATE(), 'piece', 10, 10)");
    const c1 = await login('c1', 'new-pass-12345'); // fixed to store 1; order 900 belongs to store 2
    const jsonPost = async (path: string, payload: Record<string, unknown>) => {
      const page = await get(c1.cookie, '/modules/orders/list.php');
      return app.inject({ method: 'POST', url: path, headers: { cookie: c1.cookie, 'content-type': 'application/json' }, payload: { csrf_token: csrfOf(page.body), ...payload } });
    };
    const rm = await jsonPost('/modules/orders/cancel.php', { order_id: 900, reason: 'x' });
    expect(rm.statusCode).toBe(403);
    expect((await get(c1.cookie, '/modules/orders/edit.php?id=900')).statusCode).toBe(403);
    // reads: allowed while the setting is off (PHP behaviour), hidden once it is on
    await db.execute("DELETE FROM settings WHERE setting_key = 'orders_scope_to_store'");
    expect((await get(c1.cookie, '/modules/orders/view.php?id=900')).statusCode).toBe(200);
    await db.execute("INSERT INTO settings (setting_key, setting_value) VALUES ('orders_scope_to_store', '1')");
    const hidden = await get(c1.cookie, '/modules/orders/view.php?id=900');
    expect(hidden.statusCode).toBe(302);
    const owner = await login('owner');
    expect((await get(owner.cookie, '/modules/orders/view.php?id=900')).statusCode).toBe(200); // floating owner sees everything
    await db.execute("DELETE FROM settings WHERE setting_key = 'orders_scope_to_store'");
  });

  it('anonymous multipart is not parsed (redirected to login before any body is buffered)', async () => {
    const boundary = '----x';
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="f"; filename="a.bin"\r\nContent-Type: application/octet-stream\r\n\r\n${'A'.repeat(1000)}\r\n--${boundary}--\r\n`;
    const r = await app.inject({ method: 'POST', url: '/modules/orders/list.php', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: body });
    expect(r.statusCode).toBe(302);
  });
});
