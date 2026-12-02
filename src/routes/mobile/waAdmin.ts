import type { FastifyInstance, FastifyRequest } from 'fastify';
import { todayIn } from '../../lib/dates.js';
import { ApiError, num, ok } from '../../lib/http.js';
import { phpEmpty, phpRound, toInt } from '../../lib/php.js';

type Raw = Record<string, any>;
type Q = Record<string, unknown>;
const orNull = (s: string) => (phpEmpty(s) ? null : s);
const sqlState = (e: unknown) => (e as { sqlState?: string }).sqlState;
const msgOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const missingTable = (e: unknown) => /doesn't exist|Base table or view not found/.test(msgOf(e));

/**
 * Port of modules/reports/whatsapp/settings.php (account config) and
 * modules/reports/whatsapp/templates.php as JSON endpoints — same validation, same
 * create/update/delete flow, gated behind the same whatsapp.settings permission. Encrypted
 * credentials (access_token/app_secret) are write-only here, same as the web form: the list never
 * returns them decrypted, and update only re-encrypts when a new value is actually sent.
 */
export async function registerMobileWaAdminRoutes(app: FastifyInstance) {
  const { db, audit, crypto, env } = app.services;
  const tz = env.APP_TIMEZONE;

  const route = (method: 'GET' | 'POST', name: string, handler: (req: FastifyRequest) => Promise<unknown>) => {
    app.route({ method, url: `/${name}`, handler });
    app.route({ method, url: `/${name}.php`, handler });
  };
  const auth = async (req: FastifyRequest) => {
    const ctx = await app.requireToken(req);
    app.requirePermission(ctx, 'whatsapp.settings');
    return ctx;
  };
  const payload = (req: FastifyRequest): Raw => {
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new ApiError('invalid_request', 'Invalid request payload.', 400);
    return b as Raw;
  };

  // ---- accounts (API settings) ---------------------------------------------------------------------
  route('GET', 'wa_accounts_list', async (req) => {
    await auth(req);
    let accounts: Raw[] = [];
    let tableMissing = false;
    try {
      accounts = await db.query<Raw>(
        `SELECT wa.id, wa.store_id, wa.account_name, wa.waba_id, wa.phone_number_id, wa.sender_display_number, wa.app_id, wa.webhook_verify_token, wa.api_version, wa.is_active, s.store_name
         FROM whatsapp_accounts wa LEFT JOIN stores s ON s.id = wa.store_id ORDER BY wa.id DESC`);
    } catch (e) { if (missingTable(e)) tableMissing = true; else throw e; }
    const stores = await db.query<Raw>('SELECT id, store_name FROM stores WHERE is_active = 1 ORDER BY store_name');
    return ok({
      accounts: accounts.map((a) => ({
        id: num(a.id), store_id: a.store_id !== null ? num(a.store_id) : null, store_name: a.store_name, account_name: a.account_name,
        waba_id: a.waba_id, phone_number_id: a.phone_number_id, sender_display_number: a.sender_display_number, app_id: a.app_id,
        webhook_verify_token: a.webhook_verify_token, api_version: a.api_version, is_active: !!Number(a.is_active),
      })),
      stores: stores.map((s) => ({ id: num(s.id), store_name: s.store_name })),
      table_missing: tableMissing,
    });
  });

  route('POST', 'wa_account_save', async (req) => {
    const ctx = await auth(req);
    const p = payload(req);
    if (!crypto.isConfigured()) throw new ApiError('server_error', 'APP_SECRET_KEY is not configured — credentials cannot be safely encrypted yet.', 500);
    const storeId = !phpEmpty(p.store_id) ? toInt(p.store_id) : null;
    const accountName = String(p.account_name ?? '').trim(), wabaId = String(p.waba_id ?? '').trim(), phoneNumberId = String(p.phone_number_id ?? '').trim();
    const senderNumber = String(p.sender_display_number ?? '').trim(), appId = String(p.app_id ?? '').trim(), webhookVerifyToken = String(p.webhook_verify_token ?? '').trim();
    const apiVersion = String(p.api_version ?? '').trim();
    const isActive = p.is_active ? 1 : 0;
    const accessToken = String(p.access_token ?? ''), appSecret = String(p.app_secret ?? '');
    const accountId = toInt(p.id);

    const errors: string[] = [];
    if (accountName === '') errors.push('Account name is required.');
    if (wabaId === '') errors.push('WABA ID is required.');
    if (phoneNumberId === '') errors.push('Phone Number ID is required.');
    if (!/^v\d{1,3}\.\d$/.test(apiVersion)) errors.push('API version should look like "v21.0".');
    if (!accountId && accessToken === '') errors.push('Access Token is required for a new account.');
    if (errors.length) throw new ApiError('validation_failed', errors[0]!, 422, { field_errors: errors });

    try {
      if (accountId) {
        let sql = 'UPDATE whatsapp_accounts SET store_id=?, account_name=?, waba_id=?, phone_number_id=?, sender_display_number=?, app_id=?, webhook_verify_token=?, api_version=?, is_active=?';
        const params: unknown[] = [storeId, accountName, wabaId, phoneNumberId, orNull(senderNumber), orNull(appId), orNull(webhookVerifyToken), apiVersion, isActive];
        if (accessToken !== '') { sql += ', access_token_encrypted=?'; params.push(crypto.encrypt(accessToken)); }
        if (appSecret !== '') { sql += ', app_secret_encrypted=?'; params.push(crypto.encrypt(appSecret)); }
        sql += ' WHERE id=?'; params.push(accountId);
        await db.execute(sql, params);
        await audit.record({ action: 'edit', module: 'whatsapp_accounts', recordId: String(accountId), newValue: { account_name: accountName }, userId: ctx.id, ip: req.ip });
        return ok({ id: accountId });
      }
      const r = await db.execute(
        "INSERT INTO whatsapp_accounts (store_id, account_name, provider, waba_id, phone_number_id, sender_display_number, access_token_encrypted, app_id, app_secret_encrypted, webhook_verify_token, api_version, is_active) VALUES (?,?,'meta',?,?,?,?,?,?,?,?,?)",
        [storeId, accountName, wabaId, phoneNumberId, orNull(senderNumber), crypto.encrypt(accessToken), orNull(appId), appSecret !== '' ? crypto.encrypt(appSecret) : null, orNull(webhookVerifyToken), apiVersion, isActive]);
      await audit.record({ action: 'create', module: 'whatsapp_accounts', recordId: String(r.insertId), newValue: { account_name: accountName }, userId: ctx.id, ip: req.ip });
      return ok({ id: num(r.insertId) });
    } catch (e) {
      if (missingTable(e)) throw new ApiError('server_error', 'The whatsapp_accounts table does not exist yet.', 500);
      throw new ApiError('validation_failed', 'Could not save: ' + (sqlState(e) === '23000' ? 'that WABA ID / Phone Number ID may already be in use.' : 'a database error occurred.'), 422);
    }
  });

  route('POST', 'wa_account_delete', async (req) => {
    const ctx = await auth(req);
    const p = payload(req);
    const deleteId = toInt(p.id);
    try {
      const oldRow = (await db.query<Raw>('SELECT account_name, waba_id, phone_number_id, is_active FROM whatsapp_accounts WHERE id = ?', [deleteId]))[0];
      if (!oldRow) throw new ApiError('not_found', 'That account no longer exists.', 404);
      await db.execute('DELETE FROM whatsapp_accounts WHERE id = ?', [deleteId]);
      await audit.record({ action: 'delete', module: 'whatsapp_accounts', recordId: String(deleteId), oldValue: oldRow, userId: ctx.id, ip: req.ip });
      return ok({ deleted: true });
    } catch (e) {
      if (e instanceof ApiError) throw e;
      if (missingTable(e)) throw new ApiError('server_error', 'The whatsapp_accounts table does not exist yet.', 500);
      if (sqlState(e) === '23000') throw new ApiError('validation_failed', 'This account cannot be deleted because messages were already sent with it (their history refers to it). Edit it and untick "Active" instead.', 422);
      throw new ApiError('validation_failed', 'Could not delete the account.', 422);
    }
  });

  // ---- notification templates (any channel: SMS/WhatsApp/Email) -----------------------------------
  const KNOWN_VARIABLES = ['customer_name', 'order_number', 'order_total', 'paid_amount', 'due_amount', 'store_name', 'store_phone', 'business_name', 'due_date'];

  route('GET', 'wa_templates_list', async (req) => {
    await auth(req);
    const templates = await db.query<Raw>('SELECT * FROM notification_templates ORDER BY channel, template_key');
    return ok({
      templates: templates.map((t) => ({
        id: num(t.id), template_key: t.template_key, channel: t.channel, subject: t.subject, body: t.body, is_active: !!Number(t.is_active),
        provider_template_name: t.provider_template_name ?? null, language: t.language ?? null, template_param_order: t.template_param_order ?? null,
      })),
      known_variables: KNOWN_VARIABLES.map((v) => `{${v}}`),
    });
  });

  route('POST', 'wa_template_save', async (req) => {
    await auth(req);
    const p = payload(req);
    const id = toInt(p.id);
    const templateKey = String(p.template_key ?? '').trim(), channel = String(p.channel ?? '').trim(), subject = String(p.subject ?? '').trim(), bodyText = String(p.body ?? '').trim();
    const isActive = p.is_active ? 1 : 0;
    const errors: string[] = [];
    if (templateKey === '') errors.push('Template key is required.');
    if (!['SMS', 'WhatsApp', 'Email'].includes(channel)) errors.push('Select a valid channel.');
    if (bodyText === '') errors.push('Message body is required.');
    if (errors.length) throw new ApiError('validation_failed', errors[0]!, 422, { field_errors: errors });
    try {
      if (id) {
        await db.execute('UPDATE notification_templates SET template_key=?, channel=?, subject=?, body=?, is_active=? WHERE id=?', [templateKey, channel, orNull(subject), bodyText, isActive, id]);
        return ok({ id });
      }
      const r = await db.execute('INSERT INTO notification_templates (template_key, channel, subject, body, is_active) VALUES (?,?,?,?,?)', [templateKey, channel, orNull(subject), bodyText, isActive]);
      return ok({ id: num(r.insertId) });
    } catch (e) {
      throw new ApiError('validation_failed', sqlState(e) === '23000' ? 'That template key + channel combination already exists.' : 'Could not save the template.', 422);
    }
  });

  route('POST', 'wa_template_delete', async (req) => {
    await auth(req);
    const p = payload(req);
    await db.execute('DELETE FROM notification_templates WHERE id = ?', [toInt(p.id)]);
    return ok({ deleted: true });
  });

  // ---- analytics (modules/reports/whatsapp/analytics.php) ----------------------------------------
  route('GET', 'wa_analytics', async (req) => {
    const ctx = await auth(req);
    const q = req.query as Q;
    const today = todayIn(tz);
    const dateFrom = 'date_from' in q ? String(q.date_from) : today.slice(0, 8) + '01';
    const dateTo = 'date_to' in q ? String(q.date_to) : today;
    const fixed = ctx.store_id;
    const sfSql = fixed !== null ? ' AND o.store_id IN (?)' : '';
    const sfParams: unknown[] = fixed !== null ? [fixed] : [];
    const counters = new Map<string, number>([['Queued', 0], ['Sent', 0], ['Delivered', 0], ['Read', 0], ['Failed', 0]]);
    let queueMissing = false;
    try {
      const rows = await db.query<Raw>(
        `SELECT q.status, COUNT(*) AS cnt FROM whatsapp_outbound_queue q LEFT JOIN orders o ON o.id = q.order_id WHERE DATE(q.created_at) BETWEEN ? AND ?${sfSql} GROUP BY q.status`,
        [dateFrom, dateTo, ...sfParams]);
      for (const r of rows) if (counters.has(r.status)) counters.set(r.status, Number(r.cnt));
    } catch { queueMissing = true; }
    const c = (k: string) => counters.get(k)!;
    const totalSent = c('Sent') + c('Delivered') + c('Read');
    const deliveryRate = totalSent > 0 ? phpRound(((c('Delivered') + c('Read')) / totalSent) * 100, 1) : 0;
    const readRate = totalSent > 0 ? phpRound((c('Read') / totalSent) * 100, 1) : 0;
    const totalAttempted = [...counters.values()].reduce((a, b) => a + b, 0);
    const failureRate = totalAttempted > 0 ? phpRound((c('Failed') / totalAttempted) * 100, 1) : 0;
    let campaignStats: Raw[] = [];
    try {
      campaignStats = await db.query<Raw>(
        `SELECT c.id, c.campaign_name, COUNT(q.id) AS recipients, SUM(q.status IN ('Sent','Delivered','Read')) AS sent, SUM(q.status IN ('Delivered','Read')) AS delivered,
         SUM(q.status = 'Read') AS read_count, SUM(q.status = 'Failed') AS failed FROM whatsapp_campaigns c LEFT JOIN whatsapp_outbound_queue q ON q.campaign_id = c.id
         WHERE DATE(c.created_at) BETWEEN ? AND ? GROUP BY c.id ORDER BY c.id DESC LIMIT 20`, [dateFrom, dateTo]);
    } catch { /* tables not set up yet — empty list is correct */ }
    return ok({
      date_from: dateFrom, date_to: dateTo, queue_missing: queueMissing,
      counters: { queued: c('Queued'), sent: c('Sent'), delivered: c('Delivered'), read: c('Read'), failed: c('Failed') },
      delivery_rate: deliveryRate, read_rate: readRate, failure_rate: failureRate,
      campaign_stats: campaignStats.map((s) => ({
        id: num(s.id), campaign_name: s.campaign_name, recipients: num(s.recipients), sent: num(s.sent), delivered: num(s.delivered), read: num(s.read_count), failed: num(s.failed),
      })),
    });
  });
}
