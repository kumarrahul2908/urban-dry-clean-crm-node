import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { createPool } from '../src/db/pool.js';
import { provisionTenant } from '../src/tenancy/provision.js';
import { initControlSchema } from '../src/tenancy/registry.js';
import { createMultiTenant, type MultiTenant } from '../src/tenancy/runtime.js';
import { initTemplateDb } from '../src/tenancy/template.js';

vi.setConfig({ testTimeout: 120_000 });
const T = process.env.TEST_DB2_NAME, C = process.env.TEST_CONTROL_DB_NAME, AU = process.env.TEST_PROVISION_ADMIN_USER;
const on = !!(T && C && AU);

/** `tenant template-init`: a template database built from the repo alone (no live data), then a business provisioned from it. */
describe.skipIf(!on)('template database from the repo', () => {
  if (!on) { it.skip('requires TEST_DB2_NAME / TEST_CONTROL_DB_NAME / TEST_PROVISION_ADMIN_USER', () => {}); return; }
  const base = { DB_HOST: process.env.TEST_DB_HOST ?? '127.0.0.1', DB_PORT: process.env.TEST_DB_PORT ?? '3306', DB_USER: process.env.TEST_DB_USER ?? '', DB_PASS: process.env.TEST_DB_PASS ?? '' };
  const AP = process.env.TEST_PROVISION_ADMIN_PASS ?? '';
  const env = loadEnv({ NODE_ENV: 'test', ...base, DB_NAME: T!, CONTROL_DB_NAME: C!, CONTROL_MASTER_KEY: 'master-key-for-tests', APP_SECRET_KEY: 'unused', UPLOAD_DIR: '/tmp/udc-mt-uploads', TENANT_UPLOAD_ROOT: '/tmp/udc-mt-uploads', PROVISION_DB_USER: AU, PROVISION_DB_PASS: AP } as NodeJS.ProcessEnv);
  const adm = createPool({ ...env, DB_NAME: 'information_schema', DB_USER: AU!, DB_PASS: AP }), ctl = createPool({ ...env, DB_NAME: C! });
  const TPL = 'udc_tpl_repo';
  const dropAll = async () => { await adm.db.execute(`DROP DATABASE IF EXISTS ${TPL}`); await adm.db.execute('DROP DATABASE IF EXISTS udc_t_fromrepo'); for (const h of ['%', 'localhost', '127.0.0.1']) await adm.db.execute(`DROP USER IF EXISTS 'udc_fromrepo'@'${h}'`); };
  let mt: MultiTenant; let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    await dropAll();
    await adm.db.execute(`CREATE DATABASE ${TPL} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await ctl.db.execute('SET FOREIGN_KEY_CHECKS = 0'); for (const t of ['tenant_domains', 'tenants', 'tenant_events']) await ctl.db.execute(`DROP TABLE IF EXISTS ${t}`);
    await initControlSchema(ctl.db);
    mt = createMultiTenant(env); app = await buildApp(mt.services, mt); await app.ready();
  });
  afterAll(async () => { await app?.close(); await mt?.close(); await dropAll(); await Promise.all([ctl.close(), adm.close()]); });

  it('initialises an empty database, refuses a non-empty one, and a business provisioned from it can log in', async () => {
    const tdb = createPool({ ...env, DB_NAME: TPL, DB_USER: AU!, DB_PASS: AP });
    try {
      const r = await initTemplateDb(tdb.db);
      expect(r.migrations).toBeGreaterThan(10);
      expect((await tdb.db.query('SELECT 1 FROM users')).length).toBe(0);
      expect((await tdb.db.query('SELECT 1 FROM customers')).length).toBe(0);
      expect((await tdb.db.query('SELECT 1 FROM orders')).length).toBe(0);
      expect((await tdb.db.query('SELECT 1 FROM order_statuses')).length).toBeGreaterThan(3);
      expect((await tdb.db.query('SELECT 1 FROM garments')).length).toBeGreaterThan(0);
      expect((await tdb.db.query('SELECT 1 FROM return_reasons')).length).toBeGreaterThan(0);
      expect((await tdb.db.query<{ n: number }>("SELECT COUNT(*) AS n FROM role_permissions rp JOIN roles r ON r.id = rp.role_id WHERE r.role_name = 'Super Admin'"))[0]!.n).toBeGreaterThan(40);
      await expect(initTemplateDb(tdb.db)).rejects.toThrow(/not empty/);
    } finally { await tdb.close(); }

    await provisionTenant(env, mt.registry, { slug: 'fromrepo', name: 'From Repo Co', host: 'fromrepo.test', templateDb: TPL, admin: { username: 'owner', password: 'owner-pass-1', fullName: 'Owner' } });
    const g = await app.inject({ method: 'GET', url: '/modules/auth/login.php', headers: { host: 'fromrepo.test' } });
    const csrf = /name="csrf_token" value="([0-9a-f]{64})"/.exec(g.body)?.[1] ?? '';
    const sc = ([] as string[]).concat(g.headers['set-cookie'] as string[] | string).map((c) => c.split(';')[0]).join('; ');
    const p = await app.inject({ method: 'POST', url: '/modules/auth/login.php', headers: { host: 'fromrepo.test', cookie: sc, 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ csrf_token: csrf, username: 'owner', password: 'owner-pass-1' }).toString() });
    expect(p.statusCode).toBe(302);
    const jar = new Map<string, string>();
    for (const c of [sc, ([] as string[]).concat(p.headers['set-cookie'] as string[] | string).map((x) => x.split(';')[0]).join('; ')].join('; ').split('; ').filter(Boolean)) jar.set(c.split('=')[0]!, c);
    const cookie = [...jar.values()].join('; ');
    for (const path of ['/modules/dashboard/landing.php', '/modules/orders/list.php', '/modules/pos/index.php', '/modules/orders/challan_list.php']) {
      const page = await app.inject({ method: 'GET', url: path, headers: { host: 'fromrepo.test', cookie } });
      expect(page.statusCode, path).toBe(200);
    }
  });
});
