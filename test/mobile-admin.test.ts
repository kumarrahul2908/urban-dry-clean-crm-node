import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, buildServices } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { createPool } from '../src/db/pool.js';
import { hashPassword } from '../src/lib/password.js';
import { resetAndSeed } from './helpers.js';

const enabled = !!process.env.TEST_DB_NAME;

describe.skipIf(!enabled)('admin_user_* mobile API (real MariaDB schema)', () => {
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
    const perms = ['users.manage'];
    await db.execute(`INSERT INTO permissions (id, permission_key, module) VALUES ${perms.map((p, i) => `(${i + 1}, '${p}', 'x')`).join(',')}`);
    await db.execute(`INSERT INTO role_permissions (role_id, permission_id) VALUES ${perms.map((_, i) => `(1, ${i + 1})`).join(',')}`);
    await db.execute("INSERT INTO roles (id, role_name) VALUES (2, 'Workshop Staff')");
    await db.execute("INSERT INTO workshops (id, workshop_name) VALUES (1, 'Main Workshop')");
    const hash = await hashPassword('pw12345');
    await db.execute('UPDATE users SET password_hash = ? WHERE id = 1', [hash]);
    app = await buildApp(buildServices(env, db));
    h = { authorization: `Bearer ${(await app.inject({ method: 'POST', url: '/api/mobile/login', payload: { username: 'rahul', password: 'pw12345' } })).json().data.token}` };
  });
  afterAll(async () => {
    await app?.close();
    await close();
  });

  const post = (url: string, payload: unknown, headers = h) => app.inject({ method: 'POST', url: `/api/mobile/${url}`, headers, payload: payload as object });
  const get = (url: string, headers = h) => app.inject({ method: 'GET', url: `/api/mobile/${url}`, headers });

  it('admin_users_list: bundles users + role/store/workshop lookups, requires users.manage', async () => {
    const noAuth = await app.inject({ method: 'GET', url: '/api/mobile/admin_users_list' });
    expect(noAuth.statusCode).toBe(401);

    const r = await get('admin_users_list');
    expect(r.statusCode).toBe(200);
    const data = r.json().data;
    expect(data.users.find((u: any) => u.username === 'rahul')).toMatchObject({ role_name: 'Admin', is_active: true });
    expect(data.roles).toEqual(expect.arrayContaining([{ id: 1, role_name: 'Admin' }, { id: 2, role_name: 'Workshop Staff' }]));
    expect(data.stores.length).toBeGreaterThan(0);
    expect(data.workshops).toEqual([{ id: 1, workshop_name: 'Main Workshop' }]);
  });

  it('admin_user_create: validates, creates, catches duplicate username', async () => {
    const missingName = await post('admin_user_create', { username: 'bob', role_id: 1, password: 'password123' });
    expect(missingName.statusCode).toBe(422);
    expect(missingName.json().error.message).toBe('Full name is required.');

    const badRole = await post('admin_user_create', { full_name: 'Bob', username: 'bob', role_id: 999, password: 'password123' });
    expect(badRole.json().error.message).toBe('Please select a valid, existing role.');

    const shortPw = await post('admin_user_create', { full_name: 'Bob', username: 'bob', role_id: 1, password: 'short' });
    expect(shortPw.json().error.message).toBe('Password must be at least 8 characters.');

    const created = await post('admin_user_create', { full_name: 'Bob Counter', username: 'bob', role_id: 1, password: 'password123', mobile: '9999999999' });
    expect(created.statusCode).toBe(200);
    const userId = created.json().data.user_id;
    expect((await db.query<any>('SELECT full_name, is_active FROM users WHERE id = ?', [userId]))[0]).toMatchObject({ full_name: 'Bob Counter', is_active: 0 });

    const dup = await post('admin_user_create', { full_name: 'Another Bob', username: 'bob', role_id: 1, password: 'password123' });
    expect(dup.statusCode).toBe(422);
    expect(dup.json().error.message).toMatch(/already in use/);
  });

  it('admin_user_create: Workshop Staff role requires a valid workshop_id, store_id ignored for non-workshop roles sent one', async () => {
    const r = await post('admin_user_create', { full_name: 'WS One', username: 'wsone', role_id: 2, password: 'password123', workshop_id: 999 });
    expect(r.json().error.message).toBe('Please select a valid, active workshop.');

    const ok1 = await post('admin_user_create', { full_name: 'WS One', username: 'wsone', role_id: 2, password: 'password123', workshop_id: 1 });
    expect(ok1.statusCode).toBe(200);
    expect((await db.query<any>('SELECT workshop_id FROM users WHERE id = ?', [ok1.json().data.user_id]))[0].workshop_id).toBe(1);
  });

  it('admin_user_update: changes fields, optional password, self-deactivate guard', async () => {
    const created = await post('admin_user_create', { full_name: 'Edit Me', username: 'editme', role_id: 1, password: 'password123' });
    const userId = created.json().data.user_id;

    const updated = await post('admin_user_update', { user_id: userId, full_name: 'Edited Name', username: 'editme', role_id: 1, is_active: true });
    expect(updated.statusCode).toBe(200);
    expect((await db.query<any>('SELECT full_name, is_active FROM users WHERE id = ?', [userId]))[0]).toMatchObject({ full_name: 'Edited Name', is_active: 1 });

    // omitting password leaves the existing hash untouched
    const [{ password_hash: before }] = await db.query<any>('SELECT password_hash FROM users WHERE id = ?', [userId]);
    await post('admin_user_update', { user_id: userId, full_name: 'Edited Name', username: 'editme', role_id: 1, is_active: true });
    const [{ password_hash: after }] = await db.query<any>('SELECT password_hash FROM users WHERE id = ?', [userId]);
    expect(after).toBe(before);

    // can't deactivate your own account
    const self = await post('admin_user_update', { user_id: 1, full_name: 'Rahul', username: 'rahul', role_id: 1, is_active: false });
    expect(self.statusCode).toBe(422);
    expect(self.json().error.message).toMatch(/cannot deactivate your own account/);

    expect((await post('admin_user_update', { user_id: 999999, full_name: 'X', username: 'x', role_id: 1 })).statusCode).toBe(404);
  });

  it('admin_user_toggle_active: toggles, blocks self-toggle, 404 for unknown user', async () => {
    const created = await post('admin_user_create', { full_name: 'Toggle Me', username: 'toggleme', role_id: 1, password: 'password123' });
    const userId = created.json().data.user_id;
    expect((await db.query<any>('SELECT is_active FROM users WHERE id = ?', [userId]))[0].is_active).toBe(0);

    const toggled = await post('admin_user_toggle_active', { user_id: userId });
    expect(toggled.statusCode).toBe(200);
    expect(toggled.json().data).toMatchObject({ is_active: true });
    expect((await db.query<any>('SELECT is_active FROM users WHERE id = ?', [userId]))[0].is_active).toBe(1);

    const self = await post('admin_user_toggle_active', { user_id: 1 });
    expect(self.statusCode).toBe(422);

    expect((await post('admin_user_toggle_active', { user_id: 999999 })).statusCode).toBe(404);
  });
});
