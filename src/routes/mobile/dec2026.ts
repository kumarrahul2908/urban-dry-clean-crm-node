import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ApiError, num, ok } from '../../lib/http.js';
import { leadService } from '../../services/leadService.js';
import { paymentScreenshots } from '../../services/paymentScreenshotService.js';

type Raw = Record<string, any>;
const jsonBody = (req: FastifyRequest): Raw => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Raw) : {});
const intOf = (v: unknown) => { const n = parseInt(String(v ?? ''), 10); return Number.isFinite(n) ? n : 0; };

/** Ports of the mobile endpoints added 23 Nov – 10 Dec 2026: leads_*, lead_*, payment_screenshot*. */
export async function registerMobileDec2026Routes(app: FastifyInstance) {
  const { db, env, paymentMode, dueReminder } = app.services;
  const route = (method: 'GET' | 'POST', name: string, permission: string, handler: (req: FastifyRequest, ctx: Awaited<ReturnType<typeof app.requireToken>>) => Promise<unknown>) => {
    const h = async (req: FastifyRequest) => {
      const ctx = await app.requireToken(req);
      app.requirePermission(ctx, permission);
      return handler(req, ctx);
    };
    app.route({ method, url: `/${name}`, handler: h });
    app.route({ method, url: `/${name}.php`, handler: h });
  };

  // ---- Due reminder (order-wise or customer-wise) -----------------------------------------------------------
  route('POST', 'whatsapp_send_due_reminder', 'accounts.view', async (req) => {
    const p = jsonBody(req);
    const orderId = intOf(p.order_id), customerId = intOf(p.customer_id);
    if (!orderId && !customerId) throw new ApiError('invalid_request', 'order_id or customer_id is required.', 422);
    const r = await dueReminder.send(customerId || null, orderId || null);
    if (!r.success) throw new ApiError(r.code, r.error ?? 'Could not send the reminder.', r.code === 'not_found' ? 404 : r.code === 'send_failed' ? 502 : 422);
    return ok({ queued: true, duplicate: r.duplicate, order_number: r.order_number, amount: r.amount });
  });

  // ---- Leads --------------------------------------------------------------------------------------------
  route('GET', 'leads_list', 'customers.view', async (req) => {
    let status = String((req.query as Raw).status ?? 'open');
    if (!['open', 'converted', 'dismissed', 'all'].includes(status)) status = 'open';
    return ok({ leads: await leadService.listLeads(db, status), open_count: await leadService.openCount(db) });
  });

  route('POST', 'lead_event', 'billing.view', async (req) => {
    const i = jsonBody(req);
    const event = String(i.event ?? '');
    if (!['call', 'missed_call', 'whatsapp_call', 'whatsapp_missed_call'].includes(event)) throw new ApiError('invalid_event', 'Unknown event.', 422);
    const id = await leadService.record(db, String(i.phone ?? ''), event, env.APP_TIMEZONE, i.name !== undefined && i.name !== null ? String(i.name) : null);
    return ok({ lead_id: id });
  });

  route('POST', 'lead_update', 'customers.view', async (req) => {
    const i = jsonBody(req);
    const id = intOf(i.id);
    const status = String(i.status ?? '');
    const notes = i.notes !== undefined && i.notes !== null ? Array.from(String(i.notes).trim()).slice(0, 255).join('') : null;
    if (!id || !['contacted', 'dismissed', 'new'].includes(status)) throw new ApiError('invalid_request', 'id and status required.', 422);
    return ok({ updated: await leadService.setStatus(db, id, status, notes) });
  });

  // ---- Payment mode edit (permission payments.adjust) -----------------------------------------------------
  route('POST', 'payment_mode_update', 'payments.adjust', async (req, ctx) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new ApiError('invalid_request', 'Invalid request payload.', 400);
    const i = req.body as Raw;
    const r = await paymentMode.change(intOf(i.line_id), intOf(i.payment_type_id), num(ctx.id), String(i.reason ?? ''), req.ip);
    if (!r.success) throw new ApiError('invalid_request', r.error, 422);
    return ok({ updated: true, from: r.from, to: r.to });
  });

  // ---- Payment screenshots --------------------------------------------------------------------------------
  route('GET', 'payment_screenshots_list', 'billing.view', async (req) => {
    const q = req.query as Raw;
    let tab = String(q.tab ?? 'new');
    if (!['new', 'recorded', 'dismissed', 'all'].includes(tab)) tab = 'new';
    const due = q.due !== undefined && q.due !== '' && q.due !== '0';
    return ok({ items: await paymentScreenshots.listItems(db, tab, due), new_count: await paymentScreenshots.newCount(db) });
  });

  route('POST', 'payment_screenshot_update', 'billing.view', async (req, ctx) => {
    const i = jsonBody(req);
    const id = intOf(i.message_id);
    const status = String(i.status ?? '');
    if (!id || !['recorded', 'dismissed', 'new'].includes(status)) throw new ApiError('invalid_request', 'message_id and status required.', 422);
    const isNum = typeof i.amount === 'number' || (typeof i.amount === 'string' && /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/.test(i.amount));
    const amount = i.amount !== undefined && i.amount !== null && isNum ? parseFloat(String(i.amount)) : null;
    const done = await paymentScreenshots.setStatus(db, id, status, num(ctx.id), amount, i.note !== undefined && i.note !== null ? String(i.note) : null);
    if (!done) throw new ApiError('not_found', 'Image not found.', 404);
    return ok({ updated: true });
  });
}
