import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { canActAsStoreForOrder, canEditOrderOfStore, orderHiddenFromStore, resolveAuthorizedStoreId } from '../../auth/stores.js';
import type { UserContext } from '../../auth/apiAuth.js';
import { isAdminRole, resolveBackDate } from '../../lib/backDate.js';
import { ApiError, num, ok } from '../../lib/http.js';
import { isNumeric, phpEmpty, phpRound, round2, toFloat, toInt } from '../../lib/php.js';
import { qInt, qStr } from '../../lib/query.js';
import { getSetting } from '../../services/settings.js';

type Q = Record<string, unknown>;
type Raw = Record<string, any>;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const fmt2 = (n: number) => round2(n).toFixed(2);
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Ports of the order / payment endpoints under api/mobile/ (+ OrderEditGuard). */
export async function registerMobileOrderRoutes(app: FastifyInstance) {
  const { db, orders: orderSvc, wallet, env } = app.services;

  const route = (method: 'GET' | 'POST', name: string, handler: (req: FastifyRequest) => Promise<unknown>) => {
    app.route({ method, url: `/${name}`, handler });
    app.route({ method, url: `/${name}.php`, handler });
  };
  const auth = async (req: FastifyRequest, permission: string) => {
    const ctx = await app.requireToken(req);
    app.requirePermission(ctx, permission);
    return ctx;
  };
  const payload = (req: FastifyRequest): Raw => {
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new ApiError('invalid_request', 'Invalid request payload.', 400);
    return b as Raw;
  };
  const clientRequestIdOf = (v: unknown): string => {
    const id = String(v ?? '').trim();
    if (id === '' || id.length > 64) throw new ApiError('invalid_request', 'A valid client_request_id is required.', 422);
    return id;
  };

  // ---- OrderEditGuard --------------------------------------------------------------------
  const loadForMutation = async (ctx: UserContext, orderId: number): Promise<Raw> => {
    if (orderId <= 0) throw new ApiError('invalid_request', 'A valid order_id is required.', 422);
    const [order] = await db.query<Raw>('SELECT o.*, os.status_key FROM orders o JOIN order_statuses os ON os.id = o.status_id WHERE o.id = ?', [orderId]);
    if (!order) throw new ApiError('not_found', 'Order not found.', 404);
    if (!canEditOrderOfStore(ctx, Number(order.store_id))) throw new ApiError('forbidden', 'You can only change orders of your own store.', 403);
    return order;
  };
  const failFromService = (result: { errors?: string[] }, fallback: string): never => {
    const errors = result.errors ?? [fallback];
    const first = String(errors[0] ?? fallback);
    const moved = /no longer/i.test(first) || /cannot be cancelled/i.test(first);
    throw new ApiError(moved ? 'order_not_editable' : 'validation_failed', first, moved ? 409 : 422, { field_errors: errors });
  };
  const actions = async (ctx: UserContext, order: Raw, itemCount: number) => {
    const perms = ctx.permissions;
    const open = order.status_key === 'order_created' && canEditOrderOfStore(ctx, Number(order.store_id));
    const canEdit = open && perms.includes('orders.edit');
    return {
      can_edit: canEdit,
      can_add_item: canEdit && (order.order_mode ?? '') !== 'weight',
      can_remove_item: canEdit && itemCount > 1,
      can_cancel: open && perms.includes('orders.cancel'),
      can_override_discount: perms.includes('pos.override_discount'),
      can_manual_rate_override: perms.includes('pos.manual_rate_override'),
      max_discount_percent: toFloat(await getSetting(db, 'max_counter_discount_percent', '0')),
    };
  };
  const receivableStatus = async (orderId: number): Promise<string | null> =>
    (await db.query<{ status: string }>('SELECT status FROM accounts_receivable WHERE order_id = ?', [orderId]))[0]?.status ?? null;

  // ---- create ----------------------------------------------------------------------------
  route('POST', 'pos_orders_create', async (req) => {
    const ctx = await auth(req, 'pos.create');
    const p = payload(req);
    const clientRequestId = clientRequestIdOf(p.client_request_id);

    const replay = async () => {
      const [ex] = await db.query<Raw>('SELECT id, order_number, short_order_code, invoice_number, grand_total FROM orders WHERE client_request_id = ? AND created_by = ?', [clientRequestId, ctx.id]);
      return ex
        ? ok({ order_id: Number(ex.id), order_number: ex.short_order_code ?? ex.order_number, invoice_number: ex.invoice_number, grand_total: num(ex.grand_total), warnings: [], idempotent_replay: true })
        : null;
    };
    const existing = await replay();
    if (existing) return existing;

    const canOverrideDiscount = ctx.permissions.includes('pos.override_discount');
    const canManualOverrideRate = ctx.permissions.includes('pos.manual_rate_override');
    const requested = p.store_id !== undefined && p.store_id !== null ? toInt(p.store_id) : null;
    const store = await resolveAuthorizedStoreId(db, ctx, requested);
    if (!store.success) throw new ApiError('store_required', store.error!, 422, { needs_selection: store.needs_selection });

    delete p.order_date_resolved;
    const [bd, bdErr] = resolveBackDate(p.order_date, isAdminRole(ctx.role_name), env.APP_TIMEZONE);
    if (bdErr) throw new ApiError('invalid_request', bdErr, 422);
    if (bd) p.order_date_resolved = bd;
    const result = await orderSvc.createOrder(p, { userId: ctx.id, ip: req.ip }, canOverrideDiscount, store.store_id!, canManualOverrideRate, clientRequestId);
    if (!result.success) {
      if (result.error_code === 'duplicate_client_request') {
        const again = await replay();
        if (again) return again;
      }
      throw new ApiError('validation_failed', 'Could not create the order.', 422, { field_errors: result.errors });
    }
    return ok({ order_id: result.order_id, order_number: result.order_number, invoice_number: result.invoice_number, grand_total: result.grand_total, warnings: result.warnings, idempotent_replay: false });
  });

  route('POST', 'laundry_orders_create', async (req) => {
    const ctx = await auth(req, 'pos.create');
    const p = payload(req);
    const clientRequestId = clientRequestIdOf(p.client_request_id);
    const replay = async () => {
      const [ex] = await db.query<Raw>('SELECT id, order_number, short_order_code, grand_total FROM orders WHERE client_request_id = ? AND created_by = ?', [clientRequestId, ctx.id]);
      return ex ? ok({ order_id: Number(ex.id), order_number: ex.short_order_code ?? ex.order_number, grand_total: num(ex.grand_total), warnings: [], idempotent_replay: true }) : null;
    };
    const existing = await replay();
    if (existing) return existing;

    const canOverrideDiscount = ctx.permissions.includes('pos.override_discount');
    const requested = p.store_id !== undefined && p.store_id !== null ? toInt(p.store_id) : null;
    const store = await resolveAuthorizedStoreId(db, ctx, requested);
    if (!store.success) throw new ApiError('store_required', store.error!, 422, { needs_selection: store.needs_selection });
    delete p.order_date_resolved;
    const [bd, bdErr] = resolveBackDate(p.order_date, isAdminRole(ctx.role_name), env.APP_TIMEZONE);
    if (bdErr) throw new ApiError('invalid_request', bdErr, 422);
    if (bd) p.order_date_resolved = bd;
    const result = await orderSvc.createLaundryOrder(p, { userId: ctx.id, ip: req.ip }, canOverrideDiscount, store.store_id!, clientRequestId);
    if (!result.success) {
      if (result.error_code === 'duplicate_client_request') {
        const again = await replay();
        if (again) return again;
      }
      throw new ApiError('validation_failed', 'Could not create the Laundry order.', 422, { field_errors: result.errors });
    }
    return ok({ order_id: result.order_id, order_number: result.order_number, grand_total: result.grand_total, warnings: result.warnings, idempotent_replay: false });
  });

  // ---- reads -----------------------------------------------------------------------------
  /** With the `orders_scope_to_store` setting on (new SaaS businesses), a store-bound login only lists its own store's orders; an exact order/invoice number still finds any store's order (cross-store pickups, returns). Floating logins (owner) see all. */
  const storeScope = async (ctx: { store_id: number | null }, search: string, params: unknown[]): Promise<string> => {
    if (ctx.store_id === null || (await getSetting(db, 'orders_scope_to_store', '0')) !== '1') return '';
    params.push(ctx.store_id);
    return ' AND o.store_id = ?';
  };

  route('GET', 'orders_list', async (req) => {
    const ctx = await auth(req, 'orders.view');
    const q = req.query as Q;
    const search = qStr(q.q);
    const statusFilter = qInt(q.status_id);
    // same date_mode choice modules/orders/list.php has: order_date (the original behaviour) or due_date
    const dateMode = q.date_mode === 'due_date' ? 'due_date' : 'order_date';
    const dateFrom = qStr(q.from);
    const dateTo = qStr(q.to);
    const page = Math.max(1, qInt(q.page));
    const perPage = 20;
    let where = '1=1';
    const params: unknown[] = [];
    if (search !== '') {
      where += ' AND (o.order_number LIKE ? OR o.invoice_number LIKE ? OR c.full_name LIKE ? OR c.mobile LIKE ?)';
      params.push(...Array(4).fill(`%${search}%`));
    }
    if (statusFilter) { where += ' AND o.status_id = ?'; params.push(statusFilter); }
    if (dateFrom !== '') { where += ` AND DATE(o.${dateMode}) >= ?`; params.push(dateFrom); }
    if (dateTo !== '') { where += ` AND DATE(o.${dateMode}) <= ?`; params.push(dateTo); }
    where += await storeScope(ctx, search, params);
    const [{ n }] = (await db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM orders o JOIN customers c ON c.id = o.customer_id WHERE ${where}`, params)) as [{ n: number }];
    const results = await db.query(
      `SELECT o.id, o.order_number, o.short_order_code, o.invoice_number, o.order_date, o.due_date, o.order_mode,
              o.grand_total, o.total_paid, o.current_due, o.status_id,
              c.full_name AS customer_name, c.mobile AS customer_mobile,
              os.status_label, os.status_key, os.color
       FROM orders o JOIN customers c ON c.id = o.customer_id JOIN order_statuses os ON os.id = o.status_id
       WHERE ${where} ORDER BY o.id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, (page - 1) * perPage],
    );
    // short_order_code is the user-facing identifier; order_number is the fallback only when a code was never issued
    for (const r of results as Raw[]) r.order_number = r.short_order_code ?? r.order_number;
    return ok({ results, page, per_page: perPage, total: num(n), total_pages: Math.ceil(num(n) / perPage) });
  });

  route('GET', 'orders_search', async (req) => {
    const ctx = await auth(req, 'packing.manage');
    const q = qStr((req.query as Q).q);
    if (q.length < 2) return ok({ results: [] });
    const like = `%${q}%`;
    const sp: unknown[] = [];
    const scope = await storeScope(ctx, q, sp);
    const results = await db.query(
      `SELECT o.id, o.order_number, o.short_order_code, o.invoice_number, c.full_name AS customer_name, c.mobile
       FROM orders o JOIN customers c ON c.id = o.customer_id
       WHERE (o.order_number LIKE ? OR o.short_order_code LIKE ? OR o.invoice_number LIKE ? OR c.full_name LIKE ? OR c.mobile LIKE ?)${scope}
       ORDER BY o.id DESC LIMIT 15`,
      [like, like, like, like, like, ...sp],
    );
    for (const r of results as Raw[]) r.order_number = r.short_order_code ?? r.order_number;
    return ok({ results });
  });

  route('GET', 'orders_detail', async (req) => {
    const ctx = await auth(req, 'orders.view');
    const id = qInt((req.query as Q).id);
    if (id <= 0) throw new ApiError('invalid_request', 'A valid order id is required.', 422);
    const [order] = await db.query<Raw>(
      `SELECT o.id, o.order_number, o.short_order_code, o.invoice_number, o.customer_id, o.store_id, s.store_name, o.price_list_id,
              o.order_mode, o.order_date, o.due_date, o.due_time, o.urgent_level_id,
              ul.level_name AS urgent_level_name, o.notes, o.workshop_notes, o.home_delivery, o.subtotal, o.discount_type,
              o.discount_value, o.discount_amount, o.urgent_charge, o.tax_amount, o.delivery_charge,
              o.grand_total, o.advance_paid, o.total_paid, o.current_due, o.status_id,
              os.status_key, os.status_label, os.color,
              c.full_name AS customer_name, c.mobile AS customer_mobile, c.address AS customer_address
       FROM orders o
       JOIN customers c ON c.id = o.customer_id
       JOIN order_statuses os ON os.id = o.status_id
       LEFT JOIN urgent_levels ul ON ul.id = o.urgent_level_id
       LEFT JOIN stores s ON s.id = o.store_id
       WHERE o.id = ?`,
      [id],
    );
    if (!order) throw new ApiError('not_found', 'Order not found.', 404);
    if (order && (await orderHiddenFromStore(db, ctx.store_id, Number(order.store_id)))) throw new ApiError('not_found', 'Order not found.', 404);
    order.order_number = order.short_order_code ?? order.order_number;

    let items: Raw[] = [];
    let laundryGarments: Raw[] = [];
    if (order.order_mode === 'weight') {
      items = await db.query<Raw>('SELECT oi.*, s.service_name FROM order_items oi JOIN services s ON s.id = oi.service_id WHERE oi.order_id = ? ORDER BY oi.id', [id]);
      laundryGarments = await db.query<Raw>(
        `SELECT lg.id, lg.order_item_id, g.garment_name, bc.item_sequence, oi.quantity AS total_garments
         FROM laundry_garments lg
         JOIN order_items oi ON oi.id = lg.order_item_id
         JOIN garments g ON g.id = lg.garment_id
         LEFT JOIN barcodes bc ON bc.laundry_garment_id = lg.id
         WHERE oi.order_id = ? ORDER BY bc.item_sequence`,
        [id],
      );
    } else {
      const all = await db.query<Raw>(
        `SELECT oi.*, COALESCE(g.garment_name, 'Unknown Garment') AS garment_name, g.sku,
                COALESCE(s.service_name, 'Unknown Service') AS service_name, b.brand_name, col.color_name
         FROM order_items oi
         LEFT JOIN garments g ON g.id = oi.garment_id
         LEFT JOIN services s ON s.id = oi.service_id
         LEFT JOIN brands b ON b.id = oi.brand_id
         LEFT JOIN colors col ON col.id = oi.color_id
         WHERE oi.order_id = ? ORDER BY oi.id`,
        [id],
      );
      items = all.filter((it) => !phpEmpty(it.garment_id) || !phpEmpty(it.service_id) || Number(it.subtotal) > 0 || Number(it.total) > 0);
      const defects = await db.query<{ order_item_id: number; defect_name: string }>(
        `SELECT oid.order_item_id, d.defect_name FROM order_item_defects oid
         JOIN defects d ON d.id = oid.defect_id WHERE oid.order_item_id IN (SELECT id FROM order_items WHERE order_id = ?)`,
        [id],
      );
      const byItem = new Map<number, string[]>();
      for (const d of defects) byItem.set(Number(d.order_item_id), [...(byItem.get(Number(d.order_item_id)) ?? []), d.defect_name]);
      items = items.map((it) => ({ ...it, defects: byItem.get(Number(it.id)) ?? [] }));
    }

    const payments = await db.query(
      `SELECT p.*, u.full_name AS created_by_name,
        GROUP_CONCAT(CONCAT(pt.type_name, ': ', ptx.amount, CASE WHEN ptx.reference_no IS NOT NULL THEN CONCAT(' (', ptx.reference_no, ')') ELSE '' END) SEPARATOR ', ') AS breakdown
       FROM payments p
       JOIN payment_transactions ptx ON ptx.payment_id = p.id
       JOIN payment_types pt ON pt.id = ptx.payment_type_id
       LEFT JOIN users u ON u.id = p.created_by
       WHERE p.order_id = ? GROUP BY p.id ORDER BY p.id DESC`,
      [id],
    );
    const walletBalance = await wallet.getBalance(Number(order.customer_id));
    const [{ n }] = (await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM order_items WHERE order_id = ?', [id])) as [{ n: number }];
    return ok({
      order,
      order_actions: await actions(ctx, order, num(n)),
      receivable_status: await receivableStatus(id),
      items,
      laundry_garments: laundryGarments,
      payments,
      wallet_balance: walletBalance,
      due_reminders: await app.services.dueReminder.stats(null, id),
      delivery_info: (await db.query<Raw>('SELECT delivered_by, notes FROM order_delivery_info WHERE order_id = ?', [id]).catch(() => []))[0] ?? null,
    });
  });

  route('GET', 'payments_list', async (req) => {
    const ctx = await app.requireToken(req);
    if (!ctx.permissions.includes('payments.view') && !ctx.permissions.includes('payments.collect')) {
      throw new ApiError('forbidden', 'You do not have permission to view payments.', 403);
    }
    const q = req.query as Q;
    let dateFrom = qStr(q.date_from);
    let dateTo = qStr(q.date_to);
    if (dateFrom !== '' && !ISO_DATE.test(dateFrom)) dateFrom = '';
    if (dateTo !== '' && !ISO_DATE.test(dateTo)) dateTo = '';
    const paymentTypeId = qInt(q.payment_type_id);
    const search = qStr(q.q);
    const page = Math.max(1, qInt(q.page));
    const perPage = 30;

    const where = ['1=1'];
    const params: unknown[] = [];
    if (dateFrom !== '') { where.push('p.payment_date >= ?'); params.push(`${dateFrom} 00:00:00`); }
    if (dateTo !== '') { where.push('p.payment_date <= ?'); params.push(`${dateTo} 23:59:59`); }
    if (search !== '') {
      where.push('(o.order_number LIKE ? OR o.short_order_code LIKE ? OR c.full_name LIKE ? OR pt.reference_no LIKE ? OR p.payment_number LIKE ?)');
      params.push(...Array(5).fill(`%${search}%`));
    }
    if (paymentTypeId) { where.push('EXISTS (SELECT 1 FROM payment_transactions ptf WHERE ptf.payment_id = p.id AND ptf.payment_type_id = ?)'); params.push(paymentTypeId); }
    const w = where.join(' AND ');
    const [{ n }] = (await db.query<{ n: number }>(
      `SELECT COUNT(DISTINCT p.id) AS n FROM payments p LEFT JOIN orders o ON o.id = p.order_id JOIN customers c ON c.id = p.customer_id LEFT JOIN payment_transactions pt ON pt.payment_id = p.id WHERE ${w}`,
      params,
    )) as [{ n: number }];
    // Filtered list ka total (saare pages ka, sirf dikhne wale 30 ka nahi). Refund minus. Method filter laga ho to usi method ki lines
    // ka total; nahi to Own Use / Staff ko chhodkar (wo paisa aaya nahi) -- unka alag internal_amount.
    const idsSql = `SELECT DISTINCT p.id FROM payments p LEFT JOIN orders o ON o.id = p.order_id JOIN customers c ON c.id = p.customer_id LEFT JOIN payment_transactions pt ON pt.payment_id = p.id WHERE ${w}`;
    const sumSql = (typeCond: string) => `SELECT COALESCE(SUM(IF(p.payment_kind = 'Refund', -ptx.amount, ptx.amount)), 0) AS v
       FROM payment_transactions ptx JOIN payments p ON p.id = ptx.payment_id JOIN payment_types ty ON ty.id = ptx.payment_type_id
       WHERE p.id IN (${idsSql}) AND ${typeCond}`;
    let totalAmount = 0, internalAmount = 0;
    if (paymentTypeId) {
      totalAmount = phpRound(toFloat((await db.query<Raw>(sumSql('ptx.payment_type_id = ?'), [...params, paymentTypeId]))[0]?.v), 2);
    } else {
      totalAmount = phpRound(toFloat((await db.query<Raw>(sumSql("ty.type_name NOT IN ('Own Use','Staff')"), params))[0]?.v), 2);
      internalAmount = phpRound(toFloat((await db.query<Raw>(sumSql("ty.type_name IN ('Own Use','Staff')"), params))[0]?.v), 2);
    }
    const rows = await db.query<Raw>(
      `SELECT DISTINCT p.id, p.payment_number, p.order_id, o.order_number, o.short_order_code, c.full_name AS customer_name,
              p.payment_date, p.total_amount, p.payment_kind, p.remarks, u.full_name AS created_by_name
       FROM payments p LEFT JOIN orders o ON o.id = p.order_id JOIN customers c ON c.id = p.customer_id
       LEFT JOIN payment_transactions pt ON pt.payment_id = p.id LEFT JOIN users u ON u.id = p.created_by
       WHERE ${w} ORDER BY p.payment_date DESC, p.id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, (page - 1) * perPage],
    );
    const linesByPayment = new Map<number, Raw[]>();
    if (rows.length) {
      const lines = await db.query<Raw>(
        `SELECT pt.id AS line_id, pt.payment_id, pty.type_name, pt.amount, pt.reference_no
         FROM payment_transactions pt JOIN payment_types pty ON pty.id = pt.payment_type_id
         WHERE pt.payment_id IN (?) ORDER BY pt.id`,
        [rows.map((r) => r.id)],
      );
      for (const l of lines) {
        const k = Number(l.payment_id);
        linesByPayment.set(k, [...(linesByPayment.get(k) ?? []), { line_id: Number(l.line_id), type_name: l.type_name, amount: num(l.amount), reference_no: l.reference_no }]);
      }
    }
    const types = await db.query<Raw>('SELECT id, type_name FROM payment_types WHERE is_active=1 ORDER BY sort_order');
    return ok({
      payments: rows.map((p) => ({
        id: num(p.id), payment_number: p.payment_number, order_id: p.order_id !== null ? num(p.order_id) : null, order_number: p.short_order_code ?? p.order_number,
        customer_name: p.customer_name, payment_date: p.payment_date, total_amount: num(p.total_amount), payment_kind: p.payment_kind,
        remarks: p.remarks, created_by_name: p.created_by_name, lines: linesByPayment.get(Number(p.id)) ?? [],
      })),
      payment_types: types.map((t) => ({ id: num(t.id), type_name: t.type_name })),
      can_edit_mode: ctx.permissions.includes('payments.adjust'),
      page, per_page: perPage, total: num(n), total_amount: totalAmount, internal_amount: internalAmount,
    });
  });

  // ---- payment / refund --------------------------------------------------------------------
  const normalizeLines = (input: unknown): { payment_type_id: number; amount: number }[] => {
    const out: { payment_type_id: number; amount: number }[] = [];
    if (!Array.isArray(input)) return out;
    for (const line of input) {
      if (!line || typeof line !== 'object' || Array.isArray(line)) continue;
      const typeId = toInt((line as Raw).payment_type_id);
      const amount = round2(toFloat((line as Raw).amount));
      if (typeId <= 0 || amount <= 0) continue;
      out.push({ payment_type_id: typeId, amount });
    }
    return out.sort((a, b) => a.payment_type_id - b.payment_type_id);
  };
  const currentDue = async (orderId: number) => num((await db.query<{ current_due: string }>('SELECT current_due FROM orders WHERE id = ?', [orderId]))[0]?.current_due ?? 0);

  route('POST', 'orders_record_payment', async (req) => {
    const ctx = await auth(req, 'payments.collect');
    const p = payload(req);
    const orderId = toInt(p.order_id);
    const clientRequestId = String(p.client_request_id ?? '').trim();
    const walletAmount = Math.max(0, round2(toFloat(p.wallet_amount)));
    if (!orderId) throw new ApiError('invalid_request', 'A valid order_id is required.', 422);
    if (clientRequestId === '' || clientRequestId.length > 64) throw new ApiError('invalid_request', 'A valid client_request_id is required.', 422);

    const [order] = await db.query<Raw>('SELECT id, customer_id, store_id FROM orders WHERE id = ?', [orderId]);
    if (!order) throw new ApiError('not_found', 'Order not found.', 404);
    const requestedStoreId = typeof p.store_id === 'number' || (typeof p.store_id === 'string' && isNumeric(p.store_id)) ? toInt(p.store_id) : null;
    if (!(await canActAsStoreForOrder(db, ctx, Number(order.store_id), requestedStoreId))) throw new ApiError('forbidden', "You are not authorized to collect payment for this order's store.", 403);

    const lines = normalizeLines(p.payment_lines);
    if (lines.length === 0 && walletAmount <= 0) throw new ApiError('invalid_request', 'At least one payment line or a wallet amount is required.', 422);
    let canonical = `${orderId}|${lines.map((l) => `${l.payment_type_id}:${fmt2(l.amount)}`).join(',')}|wallet:${fmt2(walletAmount)}`;
    const [backDt, bdErr] = resolveBackDate(p.back_date, isAdminRole(ctx.role_name), env.APP_TIMEZONE);
    if (bdErr) throw new ApiError('invalid_request', bdErr, 422);
    if (backDt) canonical += `|date:${backDt.slice(0, 10)}`;

    const result = await orderSvc.recordPayment(orderId, Number(order.customer_id), lines, walletAmount, { userId: ctx.id, ip: req.ip }, { clientRequestId, requestFingerprint: sha256(canonical), paymentDateTime: backDt });
    if (!result.success) {
      if (result.error_code === 'idempotency_conflict') throw new ApiError('idempotency_conflict', result.errors?.[0] ?? 'Idempotency conflict.', 409);
      throw new ApiError('validation_failed', 'Could not record payment.', 422, { field_errors: result.errors });
    }
    return ok({ payment_id: result.payment_id, payment_number: result.payment_number, updated_due: await currentDue(orderId), wallet_credited: Number(result.wallet_credited ?? 0), idempotent_replay: result.idempotent_replay ?? false });
  });

  route('POST', 'orders_record_refund', async (req) => {
    const ctx = await auth(req, 'payments.refund');
    const p = payload(req);
    const orderId = toInt(p.order_id);
    const clientRequestId = String(p.client_request_id ?? '').trim();
    const refundAmount = round2(toFloat(p.refund_amount));
    const creditToWallet = !phpEmpty(p.credit_to_wallet);
    const reason = String(p.reason ?? '').trim();
    const remarks = String(p.remarks ?? '').trim();
    if (!orderId) throw new ApiError('invalid_request', 'A valid order_id is required.', 422);
    if (clientRequestId === '' || clientRequestId.length > 64) throw new ApiError('invalid_request', 'A valid client_request_id is required.', 422);
    if (reason === '') throw new ApiError('invalid_request', 'A refund reason is required.', 422);
    if (refundAmount <= 0) throw new ApiError('invalid_request', 'Refund amount must be greater than zero.', 422);

    const [order] = await db.query<Raw>('SELECT id, customer_id, store_id FROM orders WHERE id = ?', [orderId]);
    if (!order) throw new ApiError('not_found', 'Order not found.', 404);
    const requestedStoreId = typeof p.store_id === 'number' || (typeof p.store_id === 'string' && isNumeric(p.store_id)) ? toInt(p.store_id) : null;
    if (!(await canActAsStoreForOrder(db, ctx, Number(order.store_id), requestedStoreId))) throw new ApiError('forbidden', "You are not authorized to process a refund for this order's store.", 403);

    const lines = normalizeLines(p.refund_lines);
    const canonical = `${orderId}|refund:${fmt2(refundAmount)}|wallet:${creditToWallet ? '1' : '0'}|${lines.map((l) => `${l.payment_type_id}:${fmt2(l.amount)}`).join(',')}|reason:${reason}|remarks:${remarks}`;
    const result = await orderSvc.processRefund(orderId, refundAmount, lines, creditToWallet, reason, remarks, { userId: ctx.id, ip: req.ip }, clientRequestId, sha256(canonical));
    if (!result.success) {
      if (result.error_code === 'idempotency_conflict') throw new ApiError('idempotency_conflict', result.errors?.[0] ?? 'Idempotency conflict.', 409);
      throw new ApiError('validation_failed', 'Could not process refund.', 422, { field_errors: result.errors });
    }
    return ok({ payment_id: result.payment_id, refund_number: result.refund_number, updated_due: await currentDue(orderId), idempotent_replay: result.idempotent_replay ?? false });
  });

  // ---- edit / cancel / items ---------------------------------------------------------------
  route('POST', 'order_cancel', async (req) => {
    const ctx = await auth(req, 'orders.cancel');
    const p = payload(req);
    const order = await loadForMutation(ctx, toInt(p.order_id));
    const orderId = Number(order.id);
    if (order.status_key === 'cancelled') throw new ApiError('already_cancelled', 'This order is already cancelled.', 409, { receivable_status: await receivableStatus(orderId) });
    const reason = typeof p.reason === 'string' || typeof p.reason === 'number' ? String(p.reason).trim() : '';
    if (reason.trim() === '') throw new ApiError('validation_failed', 'A cancellation reason is required.', 422);
    const result = await orderSvc.cancelOrder(orderId, reason, { userId: ctx.id, ip: req.ip });
    if (!result.success) failFromService(result, 'Could not cancel order.');
    return ok({ order_id: orderId, cancelled: true, receivable_status: await receivableStatus(orderId), warning: result.warning ?? null });
  });

  // "Mark as Delivered" status change. Simpler than the web version -- Android already has a
  // fully-built, always-available payment UI (CollectPaymentSection, calling orders_record_payment
  // above) shown independently whenever an order has a due balance, regardless of delivery status.
  // Rather than duplicating payment-collection logic here too, this does ONLY the status change
  // (markDelivered() with an empty payment-lines array).
  route('POST', 'orders_mark_delivered', async (req) => {
    const ctx = await auth(req, 'billing.view');
    const p = payload(req);
    const orderId = toInt(p.order_id);
    if (!orderId) throw new ApiError('invalid_request', 'A valid order_id is required.', 422);
    const [order] = await db.query<Raw>('SELECT id, store_id FROM orders WHERE id = ?', [orderId]);
    if (!order) throw new ApiError('not_found', 'Order not found.', 404);
    // canEditOrderOfStore() (not canActAsStoreForOrder(), which deliberately fails closed for
    // admin/no-fixed-store identities -- correct for payment collection, wrong here) -- Mark as
    // Delivered is a status change, same breadth as edit/cancel.
    if (!canEditOrderOfStore(ctx, Number(order.store_id))) throw new ApiError('forbidden', "You are not authorized to update this order's store.", 403);
    const [backDt, bdErr] = resolveBackDate(p.back_date, isAdminRole(ctx.role_name), env.APP_TIMEZONE);
    if (bdErr) throw new ApiError('invalid_request', bdErr, 422);
    const result = await orderSvc.markDelivered(orderId, { userId: ctx.id, ip: req.ip }, [], backDt, String(p.delivered_by ?? ''), String(p.delivery_notes ?? ''));
    if (!result.success) throw new ApiError('action_failed', (result.errors ?? ['Could not mark the order delivered.']).join(' '), 422);
    return ok({ order_id: orderId, status: 'Delivered' });
  });

  route('POST', 'order_edit', async (req) => {
    const ctx = await auth(req, 'orders.edit');
    const p = payload(req);
    const str = (k: string) => (typeof p[k] === 'string' || typeof p[k] === 'number' || typeof p[k] === 'boolean' ? String(p[k]) : '');
    const order = await loadForMutation(ctx, toInt(p.order_id));
    const orderId = Number(order.id);
    if (order.status_key !== 'order_created') throw new ApiError('order_not_editable', 'This order can no longer be edited — processing has begun.', 409);

    const homeDelivery = !phpEmpty(p.home_delivery);
    const changes: Raw = {
      due_date: str('due_date').trim(),
      due_time: str('due_time').trim() || null,
      urgent_level_id: !phpEmpty(p.urgent_level_id) ? toInt(p.urgent_level_id) : null,
      discount_type: ['Percent', 'Flat'].includes(str('discount_type')) ? str('discount_type') : 'Percent',
      discount_value: Math.max(0, toFloat(p.discount_value)),
      notes: str('notes').trim(),
      workshop_notes: str('workshop_notes').trim(),
      home_delivery: homeDelivery ? 1 : 0,
      delivery_charge: homeDelivery ? Math.max(0, toFloat(p.delivery_charge)) : 0,
    };
    const reason = str('reason').trim();

    const errors: string[] = [];
    const validDate = ISO_DATE.test(changes.due_date) && new Date(`${changes.due_date}T00:00:00Z`).toISOString().slice(0, 10) === changes.due_date;
    if (!validDate) errors.push('A valid due date (YYYY-MM-DD) is required.');
    if (changes.due_time !== null && !/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(changes.due_time)) errors.push('Due time must be HH:MM.');
    if (changes.urgent_level_id !== null) {
      if (!(await db.query('SELECT id FROM urgent_levels WHERE id = ? AND is_active = 1', [changes.urgent_level_id])).length) errors.push('Unknown urgent level.');
    }
    const canOverrideDiscount = ctx.permissions.includes('pos.override_discount');
    const maxDiscount = toFloat(await getSetting(db, 'max_counter_discount_percent', '0'));
    if (!canOverrideDiscount && changes.discount_type === 'Percent' && changes.discount_value > maxDiscount + 0.01) errors.push(`Discount exceeds your authorized limit of ${maxDiscount}%.`);
    if (errors.length) throw new ApiError('validation_failed', errors[0]!, 422, { field_errors: errors });

    const typeNow = order.discount_type || 'Percent';
    const discountChanged = changes.discount_type !== typeNow || Math.abs(changes.discount_value - Number(order.discount_value)) >= 0.005;
    const urgentChanged = toInt(changes.urgent_level_id) !== toInt(order.urgent_level_id);
    if (!discountChanged) { delete changes.discount_type; delete changes.discount_value; }
    if (!urgentChanged) delete changes.urgent_level_id;

    const same = !discountChanged && !urgentChanged
      && changes.due_date === String(order.due_date)
      && String(changes.due_time ?? '').slice(0, 5) === String(order.due_time ?? '').slice(0, 5)
      && changes.notes === String(order.notes ?? '')
      && changes.workshop_notes === String(order.workshop_notes ?? '')
      && changes.home_delivery === toInt(order.home_delivery)
      && Math.abs(changes.delivery_charge - Number(order.delivery_charge)) < 0.005;
    if (same) return ok({ order_id: orderId, changed: false, grand_total: num(order.grand_total), current_due: num(order.current_due) });

    const result = await orderSvc.editOrder(orderId, changes, { userId: ctx.id, ip: req.ip }, reason, canOverrideDiscount);
    if (!result.success) failFromService(result, 'Could not update order.');
    const [t] = await db.query<Raw>('SELECT grand_total, current_due FROM orders WHERE id = ?', [orderId]);
    return ok({ order_id: orderId, changed: true, grand_total: num(t!.grand_total), current_due: num(t!.current_due) });
  });

  route('POST', 'order_item_add', async (req) => {
    const ctx = await auth(req, 'orders.edit');
    const p = payload(req);
    const clientRequestId = clientRequestIdOf(typeof p.client_request_id === 'string' || typeof p.client_request_id === 'number' ? p.client_request_id : '');
    const order = await loadForMutation(ctx, toInt(p.order_id));
    const orderId = Number(order.id);
    const [seen] = await db.query<{ id: number }>('SELECT id FROM order_items WHERE order_id = ? AND client_request_id = ?', [orderId, clientRequestId]);
    if (seen) return ok({ order_id: orderId, item_id: Number(seen.id), idempotent_replay: true });
    if (order.status_key !== 'order_created') throw new ApiError('order_not_editable', 'This order can no longer be edited (processing has begun).', 409);
    if (order.order_mode === 'weight') throw new ApiError('validation_failed', 'This is a Per-Weight (Laundry) order and items cannot be added to it.', 422);

    const scalar = (v: unknown) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
    const raw: Raw = {
      garment_id: toInt(p.garment_id),
      service_id: toInt(p.service_id),
      quantity: toFloat(p.quantity),
      weight: toFloat(p.weight),
      rate_override: p.rate_override !== undefined && p.rate_override !== null && p.rate_override !== '' && scalar(p.rate_override) ? p.rate_override : null,
      manual_override: !phpEmpty(p.manual_override),
      brand_id: !phpEmpty(p.brand_id) ? toInt(p.brand_id) : null,
      color_id: !phpEmpty(p.color_id) ? toInt(p.color_id) : null,
      remarks: scalar(p.remarks) ? String(p.remarks) : '',
      defect_ids: Array.isArray(p.defect_ids) ? p.defect_ids.map(toInt).filter((n: number) => n !== 0) : [],
      // the app's add-garment screen sends this; a garment added to an existing order keeps its packaging choice
      packaging_style: typeof p.packaging_style === 'string' ? p.packaging_style : null,
    };
    const result = await orderSvc.addItem(orderId, raw, { userId: ctx.id, ip: req.ip }, ctx.permissions.includes('pos.manual_rate_override'), clientRequestId);
    if (!result.success) failFromService(result, 'Could not add item.');
    return ok({ order_id: orderId, item_id: Number(result.item_id), idempotent_replay: !!result.idempotent_replay, tags_changed: result.tags_changed ?? 'none', tags_notice: result.tags_notice ?? null });
  });

  route('POST', 'order_item_update', async (req) => {
    const ctx = await auth(req, 'orders.edit');
    const p = payload(req);
    const itemId = toInt(p.item_id);
    if (itemId <= 0) throw new ApiError('invalid_request', 'item_id is required.', 422);
    const order = await loadForMutation(ctx, toInt(p.order_id));
    const orderId = Number(order.id);
    if (order.status_key !== 'order_created') throw new ApiError('order_not_editable', 'This order can no longer be edited (processing has begun).', 409);

    // only fields the request actually carries are changed; anything omitted keeps its current value
    const scalar = (v: unknown) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
    const has = (k: string) => Object.prototype.hasOwnProperty.call(p, k);
    const raw: Raw = {};
    if (has('quantity')) raw.quantity = toFloat(p.quantity);
    if (has('weight')) raw.weight = toFloat(p.weight);
    if (has('rate_override')) raw.rate_override = p.rate_override !== '' && scalar(p.rate_override) ? p.rate_override : null;
    if (has('manual_override')) raw.manual_override = !phpEmpty(p.manual_override);
    if (has('brand_id')) raw.brand_id = !phpEmpty(p.brand_id) ? toInt(p.brand_id) : null;
    if (has('color_id')) raw.color_id = !phpEmpty(p.color_id) ? toInt(p.color_id) : null;
    if (has('remarks')) raw.remarks = scalar(p.remarks) ? String(p.remarks) : '';
    if (has('defect_ids')) raw.defect_ids = Array.isArray(p.defect_ids) ? p.defect_ids.map(toInt).filter((n: number) => n !== 0) : [];
    // packaging_style and garment_id/service_id (the garment itself can be changed in place; updateItem() validates both and only
    // allows it while the line is still Pending)
    if (has('packaging_style')) raw.packaging_style = typeof p.packaging_style === 'string' ? p.packaging_style : null;
    if (!phpEmpty(p.garment_id)) raw.garment_id = toInt(p.garment_id);
    if (!phpEmpty(p.service_id)) raw.service_id = toInt(p.service_id);

    const result = await orderSvc.updateItem(orderId, itemId, raw, { userId: ctx.id, ip: req.ip }, ctx.permissions.includes('pos.manual_rate_override'));
    if (!result.success) failFromService(result, 'Could not update item.');
    return ok({ order_id: orderId, item_id: itemId, tags_changed: result.tags_changed ?? 'none', tags_notice: result.tags_notice ?? null });
  });

  route('POST', 'order_item_remove', async (req) => {
    const ctx = await auth(req, 'orders.edit');
    const p = payload(req);
    const order = await loadForMutation(ctx, toInt(p.order_id));
    const orderId = Number(order.id);
    const itemId = toInt(p.item_id);
    if (!(await db.query('SELECT id FROM order_items WHERE id = ? AND order_id = ?', [itemId, orderId])).length) throw new ApiError('item_not_found', 'Item not found on this order.', 404);
    if (order.status_key !== 'order_created') throw new ApiError('order_not_editable', 'This order can no longer be edited (processing has begun).', 409);
    const result = await orderSvc.removeItem(orderId, itemId, { userId: ctx.id, ip: req.ip });
    if (!result.success) failFromService(result, 'Could not remove item.');
    return ok({ order_id: orderId, item_id: itemId, removed: true, tags_changed: result.tags_changed ?? 'none', tags_notice: result.tags_notice ?? null });
  });
  // Mobile twin of the "Change customer" card in modules/orders/edit.php: moves an order to a different customer via
  // OrderService.changeOrderCustomer() (reason required; refused once any payment / wallet entry / pickup / delivery exists).
  route('POST', 'order_change_customer', async (req) => {
    const ctx = await auth(req, 'orders.edit');
    const p = payload(req);
    const order = await loadForMutation(ctx, toInt(p.order_id));
    const orderId = Number(order.id);
    if (order.status_key !== 'order_created') throw new ApiError('order_not_editable', 'This order can no longer be edited — processing has begun.', 409);
    const newCustomerId = toInt(p.new_customer_id);
    if (newCustomerId <= 0) throw new ApiError('validation_failed', 'Select the new customer.', 422);
    const reason = typeof p.reason === 'string' || typeof p.reason === 'number' || typeof p.reason === 'boolean' ? String(p.reason).trim() : '';
    const result = await orderSvc.changeOrderCustomer(orderId, newCustomerId, { userId: ctx.id, ip: req.ip }, reason);
    if (!result.success) failFromService(result, 'Could not change customer.');
    const [c] = await db.query<Raw>('SELECT c.id, c.full_name, c.mobile FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = ?', [orderId]);
    return ok({ order_id: orderId, customer_id: toInt(c?.id ?? 0), customer_name: String(c?.full_name ?? ''), customer_phone: String(c?.mobile ?? '') });
  });
}
