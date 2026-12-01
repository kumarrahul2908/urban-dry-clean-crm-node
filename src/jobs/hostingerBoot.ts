import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../config/env.js';
import { createPool } from '../db/pool.js';
import { applyMigrations, statements } from '../db/migrations.js';
import { hashPassword } from '../lib/password.js';

/**
 * Entry file for a TRIAL deploy on hosts where no shell is available (Hostinger Node.js apps): prepares a brand-new EMPTY database once
 * (schema.sql + reference data + a Super Admin from BOOT_ADMIN_USER / BOOT_ADMIN_PASS), runs the additive migrations on every start, then
 * starts the normal server. It refuses to touch a database that already has tables (never run it against live data).
 */
const PERMISSIONS = `accounts.view admin.settings audit.view billing.view branding.manage customer.export customer.import customers.create customers.edit customers.view
dashboard.view delivery.manage drivers.manage expenses.manage feedback.manage garment.create garment.delete garment.edit garment.view garment_tags.print garment_tags.reprint
garment_tags.view garments.manage master.manage notifications.manage order.export order.import orders.cancel orders.edit orders.view packing.manage payments.adjust
payments.collect payments.create payments.export payments.refund payments.view pickup.manage pos.create pos.manual_rate_override pos.override_discount pricelist.manage
pricing.bulk_update pricing.edit pricing.view qc.manage reports.view rework.manage users.manage wallet.manage whatsapp.settings workshop.billing workshop.manage`.split(/\s+/);

const env = loadEnv();
const { db, close } = createPool(env);
const root = fileURLToPath(new URL('../../', import.meta.url));
try {
  const tables = Number((await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE()'))[0]!.n);
  if (tables === 0) {
    console.log('[boot] empty database: loading schema + reference data');
    await db.execute('SET FOREIGN_KEY_CHECKS = 0');
    for (const st of statements(await readFile(root + 'db/schema/schema.sql', 'utf8'))) await db.execute(st);
    await applyMigrations(db, { log: (m) => console.log(m) }); // some seeded columns (e.g. garments.pieces_per_unit) come from migrations
    for (const st of statements(await readFile(root + 'db/trial-seed.sql', 'utf8'))) await db.execute(st);
    await db.execute("INSERT INTO roles (role_name) VALUES ('Super Admin')");
    const roleId = Number((await db.query<{ id: number }>("SELECT id FROM roles WHERE role_name = 'Super Admin'"))[0]!.id);
    for (const p of PERMISSIONS) await db.execute('INSERT IGNORE INTO permissions (permission_key, module) VALUES (?, ?)', [p, p.split('.')[0]]);
    await db.execute('INSERT IGNORE INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions', [roleId]);
    const user = process.env.BOOT_ADMIN_USER, pass = process.env.BOOT_ADMIN_PASS;
    if (!user || !pass) throw new Error('BOOT_ADMIN_USER / BOOT_ADMIN_PASS must be set for the first start');
    await db.execute('INSERT INTO users (role_id, full_name, username, password_hash, store_id, is_active) VALUES (?, ?, ?, ?, NULL, 1)', [roleId, 'Admin', user, await hashPassword(pass)]);
    await db.execute('SET FOREIGN_KEY_CHECKS = 1');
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
