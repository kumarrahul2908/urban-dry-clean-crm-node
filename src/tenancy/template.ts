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

const set = (t: string) => t.split(/\s+/).filter(Boolean);
const NOT_FOR_STAFF = new Set(['users.manage', 'master.manage', 'admin.settings', 'branding.manage', 'whatsapp.settings', 'audit.view', 'pricelist.manage', 'pricing.bulk_update', 'pricing.edit', 'payments.adjust', 'garment.delete']);
/** Ready-made shop roles every new business starts with (the owner can edit/delete them on Admin → Manage Roles). 'Workshop Staff' is special-cased by the app (linked to one workshop). */
export const STARTER_ROLES: Record<string, string[]> = {
  'Store Manager': ALL_PERMISSIONS.filter((p) => !NOT_FOR_STAFF.has(p)),
  'Counter Staff': set(`dashboard.view customers.view customers.create customers.edit orders.view orders.edit pos.create payments.collect payments.create payments.view pickup.manage garment.view garment_tags.view garment_tags.print pricing.view`),
  'QC & Packing': set(`dashboard.view orders.view qc.manage packing.manage rework.manage garment.view garment_tags.view garment_tags.print garment_tags.reprint`),
  'Delivery Manager': set(`dashboard.view orders.view customers.view delivery.manage drivers.manage pickup.manage payments.collect payments.create payments.view`),
  'Workshop Staff': set(`workshop.manage workshop.billing`),
  'Accountant': set(`dashboard.view reports.view accounts.view billing.view expenses.manage payments.view payments.export order.export customer.export wallet.manage orders.view customers.view`),
};

/** Adds any missing starter role (never touches an existing role of the same name). Safe to run again; returns how many were added. */
export async function ensureStarterRoles(db: Db): Promise<number> {
  let added = 0;
  for (const [name, perms] of Object.entries(STARTER_ROLES)) {
    if ((await db.query('SELECT 1 FROM roles WHERE role_name = ?', [name])).length) continue;
    const r = await db.execute('INSERT INTO roles (role_name) VALUES (?)', [name]);
    for (const k of perms) await db.execute('INSERT IGNORE INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE permission_key = ?', [r.insertId, k]);
    added++;
  }
  return added;
}

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

/**
 * Fills an EMPTY database with everything a business starts from — schema (`db/schema/schema.sql` + all migrations), reference data
 * (`db/trial-seed.sql`: org, store, taxes, price list, services, garments, statuses, settings…) the 'Super Admin' role with every
 * permission and the starter shop roles — but NO users / customers / orders. The result is a ready TEMPLATE database for `tenant create` / public signup.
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
  await ensureStarterRoles(db);
  await db.execute('SET FOREIGN_KEY_CHECKS = 1');
  return { migrations: m.total };
}
