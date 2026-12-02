import type { FastifyInstance, FastifyRequest } from 'fastify';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { ApiError, num, ok } from '../../lib/http.js';
import { numberFormat2, phpEmpty, toFloat, toInt } from '../../lib/php.js';
import { CustomerSegments } from '../../services/customerSegments.js';
import { sniffMime } from '../../web/uploads.js';

type Raw = Record<string, any>;
type Q = Record<string, unknown>;
const missingTable = (e: unknown) => /doesn't exist|Base table or view not found/.test(e instanceof Error ? e.message : String(e));
const MEDIA_ALLOWED: Record<string, [string, string]> = { 'image/jpeg': ['image', 'jpg'], 'image/png': ['image', 'png'], 'application/pdf': ['document', 'pdf'] };

/**
 * Port of modules/reports/whatsapp/{marketing,rate_list,campaigns,inbox}.php as JSON endpoints, all
 * gated behind whatsapp.settings same as the web pages (and same as waAdmin.ts's accounts/templates/
 * analytics). Campaign sending reuses WhatsAppService.enqueue/enqueueMedia exactly as the web page
 * does -- a campaign only ever queues messages, it never sends synchronously; they go out when the
 * queue worker next runs.
 */
export async function registerMobileWaMarketingRoutes(app: FastifyInstance) {
  const { db, whatsapp, storage, env } = app.services;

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
  const segmentsOut = () => Object.entries(CustomerSegments.available).map(([key, label]) => ({ key, label }));

  // ---- marketing automation rules -----------------------------------------------------------------
  route('GET', 'wa_marketing_rules_list', async (req) => {
    await auth(req);
    let rules: Raw[] = [];
    let tableMissing = false;
    try {
      rules = await db.query<Raw>('SELECT r.*, nt.template_key, s.store_name FROM whatsapp_marketing_rules r JOIN notification_templates nt ON nt.id = r.template_id LEFT JOIN stores s ON s.id = r.store_id ORDER BY r.id DESC');
    } catch (e) { if (missingTable(e)) tableMissing = true; else throw e; }
    const templates = await db.query<Raw>("SELECT id, template_key FROM notification_templates WHERE channel='WhatsApp' AND is_active=1");
    const stores = await db.query<Raw>('SELECT id, store_name FROM stores WHERE is_active=1 ORDER BY store_name');
    return ok({
      segments: segmentsOut(),
      rules: rules.map((r) => ({ id: num(r.id), rule_name: r.rule_name, segment_key: r.segment_key, template_id: num(r.template_id), template_key: r.template_key, store_id: r.store_id !== null ? num(r.store_id) : null, store_name: r.store_name, is_active: !!Number(r.is_active) })),
      templates: templates.map((t) => ({ id: num(t.id), template_key: t.template_key })),
      stores: stores.map((s) => ({ id: num(s.id), store_name: s.store_name })),
      table_missing: tableMissing,
    });
  });

  route('POST', 'wa_marketing_rule_save', async (req) => {
    const ctx = await auth(req);
    const p = payload(req);
    const name = String(p.rule_name ?? '').trim(), segment = String(p.segment_key ?? '').trim();
    const templateId = toInt(p.template_id);
    const storeId = !phpEmpty(p.store_id) ? toInt(p.store_id) : null;
    if (name === '' || !Object.prototype.hasOwnProperty.call(CustomerSegments.available, segment) || !templateId) {
      throw new ApiError('validation_failed', 'Provide a name and select both a segment and a template.', 422);
    }
    try {
      const r = await db.execute('INSERT INTO whatsapp_marketing_rules (rule_name, segment_key, template_id, store_id, is_active, created_by) VALUES (?,?,?,?,0,?)', [name, segment, templateId, storeId, ctx.id]);
      return ok({ id: num(r.insertId) });
    } catch (e) {
      if (missingTable(e)) throw new ApiError('server_error', 'The whatsapp_marketing_rules table does not exist yet.', 500);
      throw e;
    }
  });

  route('POST', 'wa_marketing_rule_toggle', async (req) => {
    await auth(req);
    const p = payload(req);
    try {
      await db.execute('UPDATE whatsapp_marketing_rules SET is_active = 1 - is_active WHERE id = ?', [toInt(p.id)]);
      return ok({ toggled: true });
    } catch (e) {
      if (missingTable(e)) throw new ApiError('server_error', 'The whatsapp_marketing_rules table does not exist yet.', 500);
      throw e;
    }
  });

  // ---- rate list (ad hoc single-customer send) ----------------------------------------------------
  route('GET', 'wa_rate_list_price_lists', async (req) => {
    await auth(req);
    const priceLists = await db.query<Raw>('SELECT id, price_list_name FROM price_lists WHERE is_active=1 ORDER BY price_list_name');
    return ok({ price_lists: priceLists.map((p) => ({ id: num(p.id), price_list_name: p.price_list_name })) });
  });

  route('POST', 'wa_rate_list_send', async (req) => {
    const ctx = await auth(req);
    const p = payload(req);
    const customerId = toInt(p.customer_id), priceListId = toInt(p.price_list_id);
    if (!customerId || !priceListId) throw new ApiError('invalid_request', 'Select both a customer and a price list.', 422);
    const customer = (await db.query<Raw>('SELECT id, full_name, mobile FROM customers WHERE id = ?', [customerId]))[0];
    if (!customer || phpEmpty(customer.mobile)) throw new ApiError('validation_failed', 'Customer not found or has no mobile number.', 422);
    const rates = await db.query<Raw>(
      `SELECT g.garment_name, s.service_name, pli.piece_rate, pli.weight_rate FROM price_list_items pli JOIN garments g ON g.id = pli.garment_id JOIN services s ON s.id = pli.service_id
       WHERE pli.price_list_id = ? AND (pli.piece_rate > 0 OR pli.weight_rate > 0) ORDER BY s.sort_order, g.garment_name LIMIT 30`, [priceListId]);
    const currencySymbol = (await db.query<{ setting_value: string }>("SELECT setting_value FROM settings WHERE setting_key = 'currency_symbol'"))[0]?.setting_value ?? 'Rs.';
    const money = (v: unknown) => `${currencySymbol} ${numberFormat2(toFloat(v))}`;
    const lines = rates.map((r) => `${r.garment_name} (${r.service_name}): ` + (toFloat(r.weight_rate) > 0 ? money(r.weight_rate) + '/kg' : money(r.piece_rate)));
    const businessName = (await db.query<{ setting_value: string }>("SELECT setting_value FROM settings WHERE setting_key = 'business_name'"))[0]?.setting_value ?? env.APP_NAME;
    const text = `Dear ${customer.full_name}, here is our current rate list:\n${lines.join('\n')}\nThanks, ${businessName}.`;
    const result = await whatsapp.sendDirectReply(customerId, customer.mobile, text, ctx.id);
    if (!result.success) throw new ApiError('send_failed', ('error' in result && result.error) || 'Could not send.', 502);
    return ok({ sent: true });
  });

  // ---- inbox (template picker for a reply composer) -----------------------------------------------
  route('GET', 'wa_inbox_templates', async (req) => {
    await auth(req);
    const templates = await db.query<Raw>("SELECT template_key, body, provider_template_name, template_param_order FROM notification_templates WHERE channel = 'WhatsApp' AND is_active = 1 ORDER BY template_key");
    return ok({
      templates: templates.map((t) => {
        let paramOrder: unknown = [];
        try { const d = JSON.parse(String(t.template_param_order ?? '')); if (Array.isArray(d) || (d && typeof d === 'object' && Object.keys(d).length)) paramOrder = d; } catch { /* [] */ }
        return { template_key: t.template_key, body: t.body, provider_template_name: t.provider_template_name, param_order: paramOrder };
      }),
    });
  });

  // ---- campaigns ------------------------------------------------------------------------------------
  route('GET', 'wa_campaigns_list', async (req) => {
    const ctx = await auth(req);
    const templates = await db.query<Raw>("SELECT id, template_key FROM notification_templates WHERE channel='WhatsApp' AND is_active=1 ORDER BY template_key");
    const fixed = ctx.store_id;
    const storeOptions = fixed === null
      ? await db.query<Raw>('SELECT id, store_name FROM stores WHERE is_active=1 ORDER BY store_name')
      : await db.query<Raw>('SELECT id, store_name FROM stores WHERE is_active=1 AND id IN (?) ORDER BY store_name', [fixed]);
    let campaigns: Raw[] = [];
    let tableMissing = false;
    try {
      campaigns = await db.query<Raw>('SELECT c.*, nt.template_key FROM whatsapp_campaigns c JOIN notification_templates nt ON nt.id = c.template_id ORDER BY c.id DESC LIMIT 20');
    } catch (e) { if (missingTable(e)) tableMissing = true; else throw e; }
    return ok({
      segments: segmentsOut(),
      templates: templates.map((t) => ({ id: num(t.id), template_key: t.template_key })),
      store_options: storeOptions.map((s) => ({ id: num(s.id), store_name: s.store_name })),
      campaigns: campaigns.map((c) => ({
        id: num(c.id), campaign_name: c.campaign_name, segment_key: c.segment_key, template_key: c.template_key,
        store_id: c.store_id !== null ? num(c.store_id) : null, status: c.status, recipient_count: num(c.recipient_count), created_at: c.created_at,
      })),
      table_missing: tableMissing,
    });
  });

  route('GET', 'wa_campaign_preview', async (req) => {
    const ctx = await auth(req);
    const q = req.query as Q;
    const segmentKey = String(q.segment ?? '').trim();
    const storeId = !phpEmpty(q.store_id) ? toInt(q.store_id) : null;
    if (!Object.prototype.hasOwnProperty.call(CustomerSegments.available, segmentKey)) throw new ApiError('invalid_request', 'Unknown segment.', 422);
    const segs = new CustomerSegments(db, ctx.store_id);
    const recipients = await segs.resolve(segmentKey, storeId);
    return ok({ recipients: recipients.map((r) => ({ id: num(r.id), full_name: r.full_name, mobile: r.mobile })) });
  });

  /** Reads multipart fields + an optional `media` file into memory (capped at 10MB while streaming),
   * same shape as ctx.files.media on the web side (webPage's own multipart parser). */
  const readCampaignUpload = async (req: FastifyRequest): Promise<{ fields: Raw; media: Buffer | null; mediaTooLarge: boolean }> => {
    if (!req.isMultipart()) return { fields: (req.body as Raw) ?? {}, media: null, mediaTooLarge: false };
    const fields: Raw = {};
    let media: Buffer | null = null;
    let mediaTooLarge = false;
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        if (part.fieldname !== 'media' || media) { part.file.resume(); continue; }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of part.file) {
          size += (chunk as Buffer).length;
          if (size > 10 * 1024 * 1024) { mediaTooLarge = true; continue; }
          chunks.push(chunk as Buffer);
        }
        if (!mediaTooLarge) media = Buffer.concat(chunks);
      } else {
        fields[part.fieldname] = String((part as { value: unknown }).value ?? '');
      }
    }
    return { fields, media, mediaTooLarge };
  };

  route('POST', 'wa_campaign_send', async (req) => {
    const ctx = await auth(req);
    const { fields: p, media, mediaTooLarge } = await readCampaignUpload(req);
    const segmentKey = String(p.segment ?? '').trim(), templateId = toInt(p.template_id), campaignName = String(p.campaign_name ?? '').trim();
    const requestedStoreId = !phpEmpty(p.store_id) ? toInt(p.store_id) : null;
    if (campaignName === '' || !Object.prototype.hasOwnProperty.call(CustomerSegments.available, segmentKey) || !templateId) {
      throw new ApiError('validation_failed', 'Please provide a campaign name and select both a segment and a template.', 422);
    }
    if (mediaTooLarge) throw new ApiError('validation_failed', 'Media file too large (max 10 MB) — campaign not sent.', 422);
    let mediaMime: string | null = null, mediaKind: string | null = null, mediaExt: string | null = null;
    if (media) {
      mediaMime = sniffMime(media);
      const allowed = MEDIA_ALLOWED[mediaMime];
      if (!allowed) throw new ApiError('validation_failed', `Media type not allowed (detected: ${mediaMime}) — campaign not sent.`, 422);
      [mediaKind, mediaExt] = allowed;
    }
    const template = (await db.query<Raw>("SELECT * FROM notification_templates WHERE id = ? AND channel='WhatsApp' AND is_active=1", [templateId]))[0];
    const segs = new CustomerSegments(db, ctx.store_id);
    const recipients = await segs.resolve(segmentKey, requestedStoreId);
    if (!template) throw new ApiError('validation_failed', 'Selected template is invalid.', 422);
    if (!recipients.length) throw new ApiError('validation_failed', 'This segment currently has zero eligible (WhatsApp opt-in) recipients — nothing to send.', 422);
    const account = await whatsapp.resolveAccountForStore(requestedStoreId);
    if (!account) throw new ApiError('validation_failed', 'No WhatsApp account is configured yet (Settings) — cannot send a campaign.', 422);

    let campaignId: number | null = null;
    try {
      const r = await db.execute("INSERT INTO whatsapp_campaigns (campaign_name, segment_key, template_id, store_id, account_id, status, recipient_count, created_by) VALUES (?,?,?,?,?, 'Sending', ?, ?)",
        [campaignName, segmentKey, templateId, requestedStoreId, account.id, recipients.length, ctx.id]);
      campaignId = Number(r.insertId);
    } catch (e) { if (!missingTable(e)) throw e; }

    let mediaId: string | null = null, mediaAccountId: number | null = null;
    if (media) {
      const dir = join(storage.root, 'whatsapp_media_tmp');
      await mkdir(dir, { recursive: true, mode: 0o750 });
      const mediaPath = join(dir, randomBytes(16).toString('hex') + '.' + mediaExt);
      await writeFile(mediaPath, media);
      const up = await whatsapp.uploadMediaOnce(requestedStoreId, mediaPath, mediaMime!);
      await unlink(mediaPath).catch(() => {});
      if (!up.success) throw new ApiError('validation_failed', 'Media upload failed: ' + up.error, 422);
      mediaId = up.media_id; mediaAccountId = up.account_id;
    }

    const businessName = (await db.query<{ setting_value: string }>("SELECT setting_value FROM settings WHERE setting_key = 'business_name'"))[0]?.setting_value ?? env.APP_NAME;
    let queued = 0, skipped = 0;
    for (const r of recipients) {
      const eventRef = `campaign:${campaignId ?? 'none'}:customer:${r.id}`;
      const result = mediaId
        ? await whatsapp.enqueueMedia(Number(r.id), null, r.mobile, mediaAccountId!, mediaId, mediaKind!, template.body ?? '', eventRef, campaignId)
        : await whatsapp.enqueue(Number(r.id), null, r.mobile, template.template_key, { customer_name: r.full_name, business_name: businessName }, eventRef, campaignId);
      if (result.success && !result.duplicate) queued++; else skipped++;
    }
    return ok({
      campaign_id: campaignId, queued, skipped,
      message: `Campaign queued: ${queued} message(s) added to the outbound queue` + (skipped ? `, ${skipped} skipped (already queued or account not configured)` : '') + '. They will actually send when the WhatsApp queue worker next runs — not immediately, including media.',
    });
  });
}
