import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Db } from '../db/pool.js';
import { applyMigrations, statements } from '../db/migrations.js';

/** Every permission key the code checks; the 'Super Admin' role gets all of them. */
export const ALL_PERMISSIONS = `accounts.view admin.settings audit.view billing.view branding.manage customer.export customer.import customers.create customers.edit customers.view
dashboard.view delivery.manage drivers.manage expenses.manage feedback.manage garment.create garment.delete garment.edit garment.view garment_tags.print garment_tags.reprint
garment_tags.view garments.manage master.manage notifications.manage order.export order.import orders.cancel orders.edit orders.view packing.manage payments.adjust
payments.collect payments.create payments.export payments.refund payments.view pickup.manage pos.create pos.manual_rate_override pos.override_discount pricelist.manage
pricing.bulk_update pricing.edit pricing.view qc.manage reports.view rework.manage users.manage wallet.manage whatsapp.settings workshop.billing workshop.manage`.split(/\s+/);

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

/**
 * Fills an EMPTY database with everything a business starts from — schema (`db/schema/schema.sql` + all migrations), reference data
 * (`db/trial-seed.sql`: org, store, taxes, price list, services, garments, statuses, settings…) and the 'Super Admin' role with every
 * permission — but NO users / customers / orders. The result is a ready TEMPLATE database for `tenant create` / public signup.
 * Refuses a database that already has tables. Returns the number of migrations applied.
 */
export async function initTemplateDb(db: Db, log: (m: string) => void = () => {}, root = repoRoot): Promise<{ migrations: number }> {
  const tables = Number((await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE()'))[0]!.n);
  if (tables > 0) throw new Error('database is not empty — refusing to initialise it');
  await db.execute('SET FOREIGN_KEY_CHECKS = 0');
  for (const st of statements(await readFile(root + 'db/schema/schema.sql', 'utf8'))) await db.execute(st);
  const m = await applyMigrations(db, { log }); // some seeded columns (e.g. garments.pieces_per_unit) come from migrations
  for (const st of statements(await readFile(root + 'db/trial-seed.sql', 'utf8'))) await db.execute(st);
  await db.execute("INSERT INTO roles (role_name) VALUES ('Super Admin')");
  const roleId = Number((await db.query<{ id: number }>("SELECT id FROM roles WHERE role_name = 'Super Admin'"))[0]!.id);
  for (const p of ALL_PERMISSIONS) await db.execute('INSERT IGNORE INTO permissions (permission_key, module) VALUES (?, ?)', [p, p.split('.')[0]]);
  await db.execute('INSERT IGNORE INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions', [roleId]);
  await db.execute('SET FOREIGN_KEY_CHECKS = 1');
  return { migrations: m.total };
}
