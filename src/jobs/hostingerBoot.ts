import { loadEnv } from '../config/env.js';
import { createPool } from '../db/pool.js';
import { applyMigrations } from '../db/migrations.js';
import { initTemplateDb } from '../tenancy/template.js';
import { hashPassword } from '../lib/password.js';

/**
 * Entry file for a TRIAL deploy on hosts where no shell is available (Hostinger Node.js apps): prepares a brand-new EMPTY database once
 * (schema.sql + reference data + a Super Admin from BOOT_ADMIN_USER / BOOT_ADMIN_PASS), runs the additive migrations on every start, then
 * starts the normal server. It refuses to touch a database that already has tables (never run it against live data).
 */
const env = loadEnv();
const { db, close } = createPool(env);
try {
  const tables = Number((await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE()'))[0]!.n);
  if (tables === 0) {
    console.log('[boot] empty database: loading schema + reference data');
    await initTemplateDb(db, (m) => console.log(m));
    const roleId = Number((await db.query<{ id: number }>("SELECT id FROM roles WHERE role_name = 'Super Admin'"))[0]!.id);
    const user = process.env.BOOT_ADMIN_USER, pass = process.env.BOOT_ADMIN_PASS;
    if (!user || !pass) throw new Error('BOOT_ADMIN_USER / BOOT_ADMIN_PASS must be set for the first start');
    await db.execute('INSERT INTO users (role_id, full_name, username, password_hash, store_id, is_active) VALUES (?, ?, ?, ?, NULL, 1)', [roleId, 'Admin', user, await hashPassword(pass)]);
    console.log('[boot] initial data created');
  }
  const r = await applyMigrations(db, { log: (m) => console.log(m) });
  console.log(`[boot] migrations up to date (${r.applied} applied now, ${r.total} total)`);
} catch (e) {
  console.error('[boot] FAILED:', (e as Error).message);
  process.exitCode = 1;
} finally {
  await close();
}
if (process.exitCode) process.exit(1);
await import('../server.js');
