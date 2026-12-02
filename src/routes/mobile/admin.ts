import type { FastifyInstance, FastifyRequest } from 'fastify';
import { hashPassword } from '../../lib/password.js';
import { ApiError, num, ok } from '../../lib/http.js';
import { phpEmpty, toInt } from '../../lib/php.js';
import { limitError } from '../../tenancy/limits.js';
import { sniffImage, type ImageKind } from '../../storage/imageSniff.js';
import type { StoredTemp } from '../../storage/localDisk.js';
import type { Db } from '../../db/pool.js';

type Raw = Record<string, any>;

/** Same keys modules/admin/settings.php writes (EDITABLE_KEYS) — the mobile equivalent of
 * Admin Settings. allow_overpayment/short_order_code_enabled are checkbox-style: present (any
 * value) = on, the key absent from the body = off, same as an HTML checkbox's semantics the web
 * page relies on. */
const SETTINGS_KEYS = [
  'business_name', 'address', 'phone', 'whatsapp', 'email', 'gstin',
  'opening_time', 'closing_time', 'invoice_prefix', 'order_prefix', 'barcode_prefix',
  'currency_symbol', 'delivery_charge_default', 'max_counter_discount_percent', 'default_due_days',
  'allow_overpayment',
  'short_order_code_enabled', 'short_order_code_prefix', 'short_order_code_digits',
  'password_reset_wa_template', 'password_reset_wa_language',
];
const CHECKBOX_KEYS = new Set(['allow_overpayment', 'short_order_code_enabled']);
const getLogoPath = async (db: Db): Promise<string | null> => {
  const [row] = await db.query<{ setting_value: string }>("SELECT setting_value FROM settings WHERE setting_key = 'logo_path'");
  return row?.setting_value || null;
};

/**
 * Port of modules/admin/users.php's business logic as JSON endpoints — same validation, same
 * self-deactivate guard, same audit trail, gated behind the same users.manage permission. The web
 * page has no separate "edit a role" or "edit a role's permissions" feature anywhere in this app
 * (roles/permissions are fixed, managed out of band) — admin_users_list's roles array is therefore
 * just a lookup for the role picker, not a CRUD resource of its own.
 */
export async function registerMobileAdminRoutes(app: FastifyInstance) {
  const { db, audit, storage, printConfig } = app.services;

  const route = (method: 'GET' | 'POST', name: string, handler: (req: FastifyRequest) => Promise<unknown>) => {
    app.route({ method, url: `/${name}`, handler });
    app.route({ method, url: `/${name}.php`, handler });
  };
  const auth = async (req: FastifyRequest, permission = 'users.manage') => {
    const ctx = await app.requireToken(req);
    app.requirePermission(ctx, permission);
    return ctx;
  };
  const payload = (req: FastifyRequest): Raw => {
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new ApiError('invalid_request', 'Invalid request payload.', 400);
    return b as Raw;
  };
  const lookups = async () => ({
    roles: (await db.query<Raw>('SELECT id, role_name FROM roles ORDER BY id')).map((r) => ({ id: num(r.id), role_name: r.role_name })),
    stores: (await db.query<Raw>('SELECT id, store_name FROM stores WHERE is_active = 1 ORDER BY store_name')).map((s) => ({ id: num(s.id), store_name: s.store_name })),
    workshops: (await db.query<Raw>('SELECT id, workshop_name FROM workshops WHERE is_active = 1 ORDER BY workshop_name')).map((w) => ({ id: num(w.id), workshop_name: w.workshop_name })),
  });

  // ---- list (bundles users + the three lookups the create/edit form needs, one round trip) -------
  route('GET', 'admin_users_list', async (req) => {
    await auth(req);
    const users = await db.query<Raw>(
      `SELECT u.id, u.full_name, u.username, u.email, u.mobile, u.employee_code, u.is_active, u.created_at, u.store_id, u.workshop_id,
       r.id AS role_id, r.role_name, s.store_name, w.workshop_name FROM users u JOIN roles r ON r.id = u.role_id
       LEFT JOIN stores s ON s.id = u.store_id LEFT JOIN workshops w ON w.id = u.workshop_id ORDER BY u.full_name`);
    return ok({
      users: users.map((u) => ({
        id: num(u.id), full_name: u.full_name, username: u.username, email: u.email, mobile: u.mobile, employee_code: u.employee_code,
        is_active: !!Number(u.is_active), created_at: u.created_at, store_id: u.store_id !== null ? num(u.store_id) : null, store_name: u.store_name,
        workshop_id: u.workshop_id !== null ? num(u.workshop_id) : null, workshop_name: u.workshop_name, role_id: num(u.role_id), role_name: u.role_name,
      })),
      ...(await lookups()),
    });
  });

  // ---- create / update (shared validation, mirroring the web page's single handler) ---------------
  const saveUser = async (req: FastifyRequest, isCreate: boolean) => {
    const ctx = await auth(req);
    const p = payload(req);
    const { roles, stores, workshops } = await lookups();
    const userId = toInt(p.user_id);
    const fullName = String(p.full_name ?? '').trim(), username = String(p.username ?? '').trim(), email = String(p.email ?? '').trim(),
      mobile = String(p.mobile ?? '').trim(), employeeCode = String(p.employee_code ?? '').trim();
    const roleId = toInt(p.role_id);
    let storeId: number | null = !phpEmpty(p.store_id) ? toInt(p.store_id) : null;
    let workshopId: number | null = !phpEmpty(p.workshop_id) ? toInt(p.workshop_id) : null;
    const isActive = p.is_active ? 1 : 0;
    const password = String(p.password ?? '');

    const errors: string[] = [];
    if (fullName === '') errors.push('Full name is required.');
    if (username === '') errors.push('Username is required.');
    const role = roles.find((r) => r.id === roleId);
    if (!role) errors.push('Please select a valid, existing role.');
    if (role?.role_name !== 'Workshop Staff') workshopId = null;
    if (workshopId !== null && !workshops.some((w) => w.id === workshopId)) errors.push('Please select a valid, active workshop.');
    if (storeId !== null && !stores.some((s) => s.id === storeId)) errors.push('Please select a valid, active store.');
    if (isCreate) { const lim = await limitError(db, 'users'); if (lim) errors.push(lim); }
    if (isCreate && Buffer.byteLength(password) < 8) errors.push('Password must be at least 8 characters.');
    if (!isCreate && password !== '' && Buffer.byteLength(password) < 8) errors.push('New password must be at least 8 characters (leave blank to keep the current password).');
    if (!isCreate && userId === ctx.id && !isActive) errors.push('You cannot deactivate your own account while logged in as it.');
    if (!isCreate && !userId) errors.push('Invalid user.');
    if (errors.length) throw new ApiError('validation_failed', errors[0]!, 422, { field_errors: errors });

    try {
      if (isCreate) {
        const hash = await hashPassword(password);
        const r = await db.execute(
          'INSERT INTO users (role_id, employee_code, full_name, username, email, mobile, password_hash, store_id, workshop_id, is_active) VALUES (?,?,?,?,?,?,?,?,?,?)',
          [roleId, phpEmpty(employeeCode) ? null : employeeCode, fullName, username, phpEmpty(email) ? null : email, phpEmpty(mobile) ? null : mobile, hash, storeId, workshopId, isActive]);
        await audit.record({ action: 'create', module: 'users', recordId: String(r.insertId), newValue: { username, role_id: roleId, store_id: storeId, workshop_id: workshopId }, userId: ctx.id, ip: req.ip });
        return ok({ user_id: num(r.insertId) });
      }
      const old = (await db.query<Raw>('SELECT * FROM users WHERE id = ?', [userId]))[0];
      if (!old) throw new ApiError('not_found', 'User not found.', 404);
      let sql = 'UPDATE users SET role_id=?, employee_code=?, full_name=?, username=?, email=?, mobile=?, store_id=?, workshop_id=?, is_active=?';
      const params: unknown[] = [roleId, phpEmpty(employeeCode) ? null : employeeCode, fullName, username, phpEmpty(email) ? null : email, phpEmpty(mobile) ? null : mobile, storeId, workshopId, isActive];
      if (password !== '') { sql += ', password_hash=?'; params.push(await hashPassword(password)); }
      sql += ' WHERE id = ?'; params.push(userId);
      await db.execute(sql, params);
      await audit.record({
        action: 'edit', module: 'users', recordId: String(userId),
        oldValue: { role_id: old.role_id, store_id: old.store_id, workshop_id: old.workshop_id ?? null, is_active: old.is_active },
        newValue: { role_id: roleId, store_id: storeId, workshop_id: workshopId, is_active: isActive, password_changed: password !== '' }, userId: ctx.id, ip: req.ip,
      });
      return ok({ user_id: userId });
    } catch (e) {
      if (e instanceof ApiError) throw e;
      const dup = (e as { sqlState?: string }).sqlState === '23000';
      throw new ApiError('validation_failed', dup ? 'That username, email, or employee code is already in use by another user.' : 'Could not save the user.', 422);
    }
  };
  route('POST', 'admin_user_create', (req) => saveUser(req, true));
  route('POST', 'admin_user_update', (req) => saveUser(req, false));

  // ---- toggle active ------------------------------------------------------------------------------
  route('POST', 'admin_user_toggle_active', async (req) => {
    const ctx = await auth(req);
    const p = payload(req);
    const userId = toInt(p.user_id);
    if (userId === ctx.id) throw new ApiError('invalid_request', 'You cannot deactivate your own account.', 422);
    const row = (await db.query<Raw>('SELECT is_active, full_name FROM users WHERE id = ?', [userId]))[0];
    if (!row) throw new ApiError('not_found', 'User not found.', 404);
    const ns = row.is_active ? 0 : 1;
    await db.execute('UPDATE users SET is_active = ? WHERE id = ?', [ns, userId]);
    await audit.record({ action: 'edit', module: 'users', recordId: String(userId), oldValue: { is_active: row.is_active }, newValue: { is_active: ns }, userId: ctx.id, ip: req.ip });
    return ok({ user_id: userId, is_active: !!ns });
  });

  // ---- business settings (modules/admin/settings.php) ---------------------------------------------
  route('GET', 'admin_settings_get', async (req) => {
    await auth(req, 'admin.settings');
    const rows = await db.query<{ setting_key: string; setting_value: string }>('SELECT setting_key, setting_value FROM settings WHERE setting_key IN (?)', [SETTINGS_KEYS]);
    const byKey = new Map(rows.map((r) => [r.setting_key, r.setting_value]));
    const settings: Raw = {};
    for (const key of SETTINGS_KEYS) settings[key] = CHECKBOX_KEYS.has(key) ? (byKey.get(key) ?? '0') === '1' : (byKey.get(key) ?? '');
    const logoPath = await getLogoPath(db);
    const stores = await db.query<Raw>('SELECT id, store_name, code_prefix FROM stores WHERE is_active = 1 ORDER BY store_name');
    return ok({
      settings,
      logo_url: logoPath ? storage.url('logo', logoPath) : null,
      stores: stores.map((s) => ({ id: num(s.id), store_name: s.store_name, code_prefix: s.code_prefix })),
    });
  });

  route('POST', 'admin_settings_save', async (req) => {
    const ctx = await auth(req, 'admin.settings');
    const p = payload(req);
    const errors: string[] = [];
    if ('short_order_code_prefix' in p && !/^[A-Za-z]$/.test(String(p.short_order_code_prefix ?? '').trim())) errors.push('Order Code prefix must be exactly one alphabetic character.');
    if ('short_order_code_digits' in p) {
      const d = toInt(p.short_order_code_digits);
      if (d < 1 || d > 10) errors.push('Order Code digit length must be between 1 and 10.');
    }
    const storePrefixes = Array.isArray(p.store_prefixes) ? p.store_prefixes : [];
    const storePrefixUpdates = new Map<number, string | null>();
    for (const entry of storePrefixes) {
      const sid = toInt((entry as Raw)?.store_id);
      const val = String((entry as Raw)?.code_prefix ?? '').trim().toUpperCase();
      if (!sid) continue;
      if (val !== '' && !/^[A-Z]$/.test(val)) { errors.push(`Store #${sid}'s Order Code prefix must be exactly one alphabetic character.`); continue; }
      storePrefixUpdates.set(sid, val === '' ? null : val);
    }
    if (errors.length) throw new ApiError('validation_failed', errors[0]!, 422, { field_errors: errors });

    for (const key of SETTINGS_KEYS) {
      if (!(key in p) && !CHECKBOX_KEYS.has(key)) continue;
      const value = CHECKBOX_KEYS.has(key) ? (p[key] ? '1' : '0') : String(p[key] ?? '').trim();
      await db.execute('INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)', [key, key === 'short_order_code_prefix' ? value.trim().toUpperCase() : value]);
    }
    if (storePrefixUpdates.size) {
      for (const [sid, val] of storePrefixUpdates) await db.execute('UPDATE stores SET code_prefix = ? WHERE id = ?', [val, sid]);
      await audit.record({ action: 'edit', module: 'stores', recordId: 'code_prefix', newValue: Object.fromEntries(storePrefixUpdates), userId: ctx.id, ip: req.ip });
    }
    await audit.record({ action: 'edit', module: 'settings', recordId: 'business_settings', newValue: { keys: SETTINGS_KEYS }, userId: ctx.id, ip: req.ip });
    return ok({ saved: true });
  });

  // ---- logo (branding.manage, same extra gate the web settings page applies) ----------------------
  const readSingleImage = async (req: FastifyRequest): Promise<(StoredTemp & { tooLarge: boolean }) | null> => {
    if (!req.isMultipart()) return null;
    let file: (StoredTemp & { tooLarge: boolean }) | null = null;
    for await (const part of req.parts()) {
      if (part.type !== 'file') continue;
      if (part.fieldname !== 'image' || file) { part.file.resume(); continue; }
      try {
        const tmp = await storage.receive(part.file);
        file = { ...tmp, tooLarge: part.file.truncated };
      } catch (e) {
        if ((e as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') { file = { tmpPath: '', bytes: 0, head: Buffer.alloc(0), tooLarge: true }; continue; }
        throw e;
      }
    }
    return file;
  };

  route('POST', 'admin_logo_upload', async (req) => {
    const ctx = await auth(req, 'branding.manage');
    const file = await readSingleImage(req);
    if (!file || (file.bytes === 0 && !file.tooLarge)) throw new ApiError('invalid_request', 'No image was received.', 422);
    if (file.tooLarge) { await storage.discard(file.tmpPath); throw new ApiError('validation_failed', 'Image is too large (max 5MB).', 422); }
    if (file.bytes > 5 * 1024 * 1024) { await storage.discard(file.tmpPath); throw new ApiError('validation_failed', 'Image is too large (max 5MB).', 422); }
    const kind: ImageKind | null = sniffImage(file.head);
    if (!kind) { await storage.discard(file.tmpPath); throw new ApiError('validation_failed', 'The uploaded file is not a valid image.', 422); }
    const filename = await storage.commit(file.tmpPath, 'logo', kind);
    const oldLogo = await getLogoPath(db);
    await db.execute("INSERT INTO settings (setting_key, setting_value) VALUES ('logo_path', ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)", [filename]);
    if (oldLogo) await storage.remove('logo', oldLogo);
    await audit.record({ action: 'edit', module: 'settings', recordId: 'logo_path', oldValue: { logo_path: oldLogo }, newValue: { logo_path: filename }, userId: ctx.id, ip: req.ip });
    return ok({ logo_url: storage.url('logo', filename) });
  });

  route('POST', 'admin_logo_delete', async (req) => {
    const ctx = await auth(req, 'branding.manage');
    const oldLogo = await getLogoPath(db);
    if (oldLogo) {
      await storage.remove('logo', oldLogo);
      await db.execute("UPDATE settings SET setting_value = '' WHERE setting_key = 'logo_path'");
      await audit.record({ action: 'delete', module: 'settings', recordId: 'logo_path', oldValue: { logo_path: oldLogo }, newValue: { logo_path: '' }, userId: ctx.id, ip: req.ip });
    }
    return ok({ deleted: true });
  });

  // ---- print settings (modules/admin/print_settings.php) ------------------------------------------
  const resolvePrintStore = async (ctx: { store_id: number | null }, requestedStoreId: number): Promise<number> => {
    if (ctx.store_id !== null) return ctx.store_id;
    if (requestedStoreId && (await db.query('SELECT id FROM stores WHERE id = ? AND is_active = 1', [requestedStoreId])).length) return requestedStoreId;
    const [first] = await db.query<{ id: number }>('SELECT id FROM stores WHERE is_active = 1 ORDER BY store_name LIMIT 1');
    return first ? Number(first.id) : 0;
  };
  const canActAsStore = async (ctx: { store_id: number | null }, storeId: number): Promise<boolean> => {
    if (ctx.store_id !== null) return ctx.store_id === storeId;
    return (await db.query('SELECT id FROM stores WHERE id = ? AND is_active = 1', [storeId])).length > 0;
  };

  route('GET', 'admin_print_settings_get', async (req) => {
    const ctx = await auth(req, 'master.manage');
    const requested = toInt((req.query as Raw).store_id);
    const storeId = await resolvePrintStore(ctx, requested);
    if (!storeId) throw new ApiError('not_found', 'No active store found. Please add a store first.', 404);
    const stores = await db.query<Raw>('SELECT id, store_name FROM stores WHERE is_active = 1 ORDER BY store_name');
    return ok({
      store_id: storeId,
      stores: stores.map((s) => ({ id: num(s.id), store_name: s.store_name })),
      tag: await printConfig.getTagConfig(storeId),
      invoice: await printConfig.getInvoiceConfig(storeId),
      delivery: await printConfig.getDeliveryConfig(storeId),
    });
  });

  route('POST', 'admin_print_settings_save', async (req) => {
    const ctx = await auth(req, 'master.manage');
    const p = payload(req);
    const storeId = toInt(p.store_id);
    if (!(await canActAsStore(ctx, storeId))) throw new ApiError('forbidden', 'You are not authorized to change print settings for that store.', 403);
    const form = String(p.form ?? '');
    const result = form === 'tag' ? await printConfig.saveTagConfig(storeId, p, ctx.id, req.ip)
      : form === 'invoice' ? await printConfig.saveInvoiceConfig(storeId, p, ctx.id, req.ip)
      : form === 'delivery' ? await printConfig.saveDeliveryConfig(storeId, p, ctx.id, req.ip)
      : { success: false, errors: ['form must be "tag", "invoice", or "delivery".'] };
    if (!result.success) throw new ApiError('validation_failed', result.errors[0] ?? 'Could not save print settings.', 422, { field_errors: result.errors });
    return ok({ saved: true });
  });
}
