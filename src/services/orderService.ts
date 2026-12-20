import type { Db } from '../db/pool.js';
import type { AuditLog } from '../audit/auditLog.js';
import { BusinessError, IdempotencyConflictError } from '../lib/errors.js';
import { addDays, datePlusDays, yearIn } from '../lib/dates.js';
import { datetimeIn } from '../lib/tzFormat.js';
import { isNumeric, phpEmpty, phpRound, round2, toFloat, toInt } from '../lib/php.js';
import type { CustomerWallet } from './customerWallet.js';
import { generateDocumentNumber, generateInvoiceNumber, generateOrderNumber, generateShortOrderCode } from './documentNumber.js';
import { GarmentTagService } from './garmentTagService.js';
import type { OrderHooks } from './hooks.js';
import type { NotificationService } from './notificationService.js';
import { OrderFinance } from './orderFinance.js';
import type { PricingEngine, RateRow } from './pricingEngine.js';
import { getSetting } from './settings.js';
import { formatCurrency } from './settingsFmt.js';

type Raw = Record<string, any>;
export interface Actor { userId: number; ip?: string | null }
export interface Result { success: boolean; errors?: string[]; [k: string]: any }

import { limitError } from '../tenancy/limits.js';
const clean = (v: unknown): string => String(v ?? '').trim();

/**
 * PHP: in_array($in ?? 'Percent', ['Percent','Flat'], true) ? $in : 'Percent'. When the client omits
 * discount_type the PHP stores NULL (and, because NULL !== 'Percent', prices the discount as FLAT).
 * Kept bug-for-bug so totals never change for an old client; see docs/PARITY.md.
 */
export function phpDiscountType(v: unknown): string | null {
  return ['Percent', 'Flat'].includes((v ?? 'Percent') as string) ? ((v ?? null) as string | null) : 'Percent';
}
const asObj = (v: unknown): Raw => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : {});
const asList = (v: unknown): Raw[] => (Array.isArray(v) ? v.map(asObj) : []);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const fail = (...errors: string[]): Result => ({ success: false, errors });

/** The four per-garment packaging choices the POS / app offer (order_items.packaging_style enum). */
export const PACKAGING_STYLES: Record<string, string> = { FOLD: 'Fold', HANGER: 'Hanger', HALF_FOLD: 'Half Fold', HANGER_AND_FOLD: 'Hanger + Fold' };

/** A valid packaging_style value, or null for "none" / anything unrecognised. */
export function normalizePackagingStyle(v: unknown): string | null {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(PACKAGING_STYLES, v) ? v : null;
}

/** What happened to an order's tags after an item add/update/remove: the one notice every screen (web and app) shows. */
export type TagsChanged = 'none' | 'content' | 'added' | 'renumbered';
export function tagsNotice(changed: string | null | undefined): string | null {
  switch (changed) {
    case 'renumbered': return 'Tag numbers on this order have changed. Print all tags for this order again.';
    case 'added': return 'New tags were created. Print the tags for this order again.';
    case 'content': return "The details printed on this garment's tags have changed. Print its tags again.";
    default: return null;
  }
}

interface PricedLine {
  packaging_style?: string | null;
  garment_id: number; service_id: number; garment_name: string; service_name: string;
  quantity: number; unit: string; unit_price: number; weight: number | null; weight_rate: number | null;
  subtotal: number; tax_percent: number; brand_id: number | null; color_id: number | null;
  defect_ids: number[]; remarks: string; rate_overridden: boolean; is_manual_override: boolean;
  original_configured_rate: string | null; pieces_per_unit: number; piece_names: string | null;
  discount?: number; tax?: number; total?: number;
}

/**
 * Port of includes/OrderService.php: order creation (piece + laundry/weight), payments, refunds,
 * item add/remove, edit, cancel and the aggregate recalculation. Business rules, messages and
 * rounding are kept 1:1; see docs/PARITY.md for the deliberate differences.
 *
 * Every public method returns {success, errors?...} like the PHP original and never throws for
 * business failures. Unexpected (non-business) errors are logged and reported generically instead
 * of leaking SQL text to the client.
 */
export class OrderService {
  constructor(
    private readonly db: Db,
    private readonly audit: AuditLog,
    private readonly wallet: CustomerWallet,
    private readonly pricing: PricingEngine,
    private readonly finance: OrderFinance,
    private readonly notifications: NotificationService,
    private readonly hooks: OrderHooks,
    private readonly tz: string,
    private readonly log: (m: string) => void = console.error,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Everything that must join one transaction, bound to its Db handle. */
  private scoped(t: Db) {
    return { db: t, audit: this.audit.using(t), wallet: this.wallet.using(t), finance: this.finance.using(t), tags: new GarmentTagService(t) };
  }

  async isEditable(order: { status_id: number }, db: Db = this.db): Promise<boolean> {
    const r = await db.query<{ status_key: string }>('SELECT status_key FROM order_statuses WHERE id = ?', [order.status_id]);
    return r[0]?.status_key === 'order_created';
  }

  // ---------------------------------------------------------------------------------------
  // Pricing of one piece/weight line (shared by createOrder and addItem; messages differ).
  // ---------------------------------------------------------------------------------------
  private async priceLine(raw: Raw, priceListId: number, canManualOverrideRate: boolean, label: { create: boolean; idx: number }): Promise<{ error: string } | { line: PricedLine }> {
    const { db, pricing } = { db: this.db, pricing: this.pricing };
    const c = label.create;
    const garmentId = toInt(raw.garment_id);
    const serviceId = toInt(raw.service_id);
    const [svcRow] = await db.query<{ billing_unit: string }>('SELECT billing_unit FROM services WHERE id = ?', [serviceId]);
    const mode: 'weight' | 'piece' = svcRow?.billing_unit === 'weight' ? 'weight' : 'piece';
    let quantity = toFloat(raw.quantity);
    const weight = toFloat(raw.weight);
    const rateOverrideRaw = raw.rate_override ?? null;
    const hasRateOverride = rateOverrideRaw !== null && rateOverrideRaw !== '';
    const claimsManualOverride = !phpEmpty(raw.manual_override);

    const [g] = await db.query<{ garment_name: string; pieces_per_unit: number | null; piece_names: string | null }>('SELECT garment_name, pieces_per_unit, piece_names FROM garments WHERE id = ?', [garmentId]);
    const garmentName = g?.garment_name || `Garment #${garmentId}`;
    // a Set garment (e.g. 2-piece Suit) is ONE ordered unit but several physical pieces, each tagged; weight lines never multiply
    const piecesPerUnit = mode === 'piece' ? Math.max(1, toInt(g?.pieces_per_unit ?? 1)) : 1;
    const pieceNames = mode === 'piece' ? (g?.piece_names ?? null) : null;
    const [s] = await db.query<{ service_name: string }>('SELECT service_name FROM services WHERE id = ?', [serviceId]);
    const serviceName = s?.service_name || `Service #${serviceId}`;

    const pre = c ? `${garmentName}: ` : '';
    const cap = (t: string) => (c ? t : t.charAt(0).toUpperCase() + t.slice(1));
    if (!garmentId || !serviceId) return { error: c ? `Line ${label.idx + 1}: garment and service are required.` : 'Garment and service are required.' };
    if (mode === 'piece' && quantity <= 0) return { error: `${pre}${cap('quantity must be greater than zero.')}` };
    if (mode === 'weight' && weight <= 0) return { error: `${pre}${cap('weight must be greater than zero.')}` };
    if (hasRateOverride && (!isNumeric(rateOverrideRaw) || toFloat(rateOverrideRaw) < 0)) {
      return { error: `${pre}${cap('the entered rate override must be a non-negative number.')}` };
    }

    const rate = await pricing.getRate(priceListId, garmentId, serviceId);
    const weightRateMissing = mode === 'weight' && (rate === null || rate.weight_rate === null);
    const noConfiguredPrice = rate === null || weightRateMissing;

    let lineSubtotal: number, unitPrice: number, weightSnap: number | null, weightRateSnap: number | null, taxPercent: number, isManual: boolean;
    if (claimsManualOverride) {
      if (!canManualOverrideRate) return { error: `${pre}${cap('you are not authorized to use Manual Rate Override.')}` };
      if (!hasRateOverride) return { error: `${pre}${cap('a manual override rate is required.')}` };
      if (mode === 'weight') {
        const r = toFloat(rateOverrideRaw);
        lineSubtotal = round2(weight * r); unitPrice = 0; weightSnap = weight; weightRateSnap = r; quantity = 1;
      } else {
        const r = toFloat(rateOverrideRaw);
        lineSubtotal = round2(quantity * r); unitPrice = r; weightSnap = null; weightRateSnap = null;
      }
      taxPercent = rate !== null ? toFloat(rate.tax_percent ?? 0) : 0;
      isManual = true;
    } else if (noConfiguredPrice) {
      return {
        error: rate === null
          ? `No price configured for ${garmentName} / ${serviceName}. Please configure a rate before selling this item, or use Manual Rate Override if authorized.`
          : `${garmentName} / ${serviceName} is not configured for weight-based pricing. Use Manual Rate Override if authorized.`,
      };
    } else {
      // rate_override is deliberately NOT consulted here: it only ever takes effect together
      // with manual_override (the branch above), which is the only path that checks
      // pos.manual_rate_override and writes the audit trail. Reading it here too - even with a
      // configured price already in place - would let a rate override through with neither.
      const rt = rate as RateRow;
      if (mode === 'weight') {
        const r = toFloat(rt.weight_rate);
        lineSubtotal = round2(weight * r);
        if (rt.min_weight_charge !== null && lineSubtotal < toFloat(rt.min_weight_charge)) lineSubtotal = round2(toFloat(rt.min_weight_charge));
        unitPrice = 0; weightSnap = weight; weightRateSnap = r; quantity = 1;
      } else {
        const r = toFloat(rt.piece_rate);
        lineSubtotal = round2(quantity * r); unitPrice = r; weightSnap = null; weightRateSnap = null;
      }
      taxPercent = toFloat(rt.tax_percent ?? 0);
      isManual = false;
    }

    return {
      line: {
        garment_id: garmentId, service_id: serviceId, garment_name: garmentName, service_name: serviceName,
        quantity, unit: mode === 'weight' ? 'Kg' : String(raw.unit ?? 'Pcs'), pieces_per_unit: piecesPerUnit, piece_names: pieceNames, unit_price: unitPrice,
        weight: weightSnap, weight_rate: weightRateSnap, subtotal: lineSubtotal, tax_percent: taxPercent,
        brand_id: !phpEmpty(raw.brand_id) ? toInt(raw.brand_id) : null,
        color_id: !phpEmpty(raw.color_id) ? toInt(raw.color_id) : null,
        defect_ids: (Array.isArray(raw.defect_ids) ? raw.defect_ids : []).map(toInt).filter((n: number) => n !== 0),
        // rate_overridden now always matches is_manual_override: the fix above means a
        // rate_override value only ever affects the price when manual_override also applied.
        remarks: clean(raw.remarks), rate_overridden: isManual, is_manual_override: isManual,
        // per-garment packaging (Fold / Hanger / Half Fold / Hanger + Fold) chosen in the POS or app garment modal
        packaging_style: normalizePackagingStyle(raw.packaging_style),
        original_configured_rate: isManual ? (rate !== null ? (mode === 'weight' ? rate.weight_rate : (rate.piece_rate ?? null)) : null) : null,
      },
    };
  }

  /** Discount/urgent/tax split shared by createOrder, createLaundryOrder (items) — same arithmetic as PHP. */
  private computeTotals(items: { subtotal: number; tax_percent: number; discount?: number; tax?: number; total?: number }[], discountType: string | null, discountValue: number, urgentPct: number, deliveryCharge: number) {
    const subtotal = round2(sum(items.map((i) => i.subtotal)));
    let discountAmount = discountType === 'Percent' ? round2((subtotal * Math.min(discountValue, 100)) / 100) : round2(Math.min(discountValue, subtotal));
    const effectiveDiscountPercent = subtotal > 0 ? (discountAmount / subtotal) * 100 : 0;
    return { subtotal, discountAmount, effectiveDiscountPercent, finish: (maxCap?: { discountAmount: number }) => {
      if (maxCap) discountAmount = maxCap.discountAmount;
      const urgentCharge = round2(((subtotal - discountAmount) * urgentPct) / 100);
      const taxableBase = round2(subtotal - discountAmount + urgentCharge);
      let runningDiscount = 0, runningTax = 0;
      const n = items.length;
      items.forEach((p, i) => {
        const share = subtotal > 0 ? p.subtotal / subtotal : 0;
        p.discount = i === n - 1 ? round2(discountAmount - runningDiscount) : round2(discountAmount * share);
        p.tax = round2(taxableBase * share * p.tax_percent / 100);
        runningDiscount += p.discount;
        runningTax += p.tax;
        p.total = round2(p.subtotal - p.discount + p.tax);
      });
      const finalDiscount = round2(runningDiscount);
      const taxAmount = round2(runningTax);
      return { discountAmount: finalDiscount, urgentCharge, taxableBase, taxAmount, grandTotal: round2(taxableBase + taxAmount + deliveryCharge) };
    } };
  }

  // ---------------------------------------------------------------------------------------
  // createOrder (per-piece)
  // ---------------------------------------------------------------------------------------
  async createOrder(input: Raw, actor: Actor, canOverrideDiscount: boolean, storeId: number, canManualOverrideRate = false, clientRequestId: string | null = null): Promise<Result> {
    { const lim = await limitError(this.db, 'orders'); if (lim) return { success: false, errors: [lim] }; }
    const errors: string[] = [];
    let warnings: string[] = [];
    const customerId = toInt(input.customer_id);
    const items = Array.isArray(input.items) ? asList(input.items) : [];
    const urgentLevelId = !phpEmpty(input.urgent_level_id) ? toInt(input.urgent_level_id) : null;
    const discountType = phpDiscountType(input.discount_type);
    const discountValue = Math.max(0, toFloat(input.discount_value));
    const homeDelivery = !phpEmpty(input.home_delivery);
    const deliveryCharge = homeDelivery ? Math.max(0, toFloat(input.delivery_charge)) : 0;
    const notes = clean(input.notes);
    const packagingPreference = ['HANGER', 'FOLD'].includes(input.packaging_preference) ? input.packaging_preference : null;
    const priceListOverride = !phpEmpty(input.price_list_id) ? toInt(input.price_list_id) : null;
    const paymentLines = asList(input.payments);
    const walletAmount = Math.max(0, toFloat(input.wallet_amount));

    const [customer] = await this.db.query('SELECT * FROM customers WHERE id = ? AND is_active = 1', [customerId]);
    if (!customer) errors.push('Please select a valid, active customer.');
    if (items.length === 0) errors.push('Add at least one garment to the order.');

    let urgentLevel: Raw | undefined;
    if (urgentLevelId) {
      [urgentLevel] = await this.db.query<Raw>('SELECT * FROM urgent_levels WHERE id = ? AND is_active = 1', [urgentLevelId]);
      if (!urgentLevel) errors.push('Selected urgent level is invalid or inactive.');
    }
    if (errors.length) return { success: false, errors };

    let priceListId: number;
    try {
      priceListId = priceListOverride || (await this.pricing.resolvePriceListId(customerId));
    } catch (e) {
      return fail((e as Error).message);
    }

    const priced: PricedLine[] = [];
    for (let idx = 0; idx < items.length; idx++) {
      const r = await this.priceLine(items[idx]!, priceListId, canManualOverrideRate, { create: true, idx });
      if ('error' in r) errors.push(r.error);
      else priced.push(r.line);
    }
    if (errors.length) return { success: false, errors };
    if (priced.length === 0) return fail('No valid items to order.');

    const totals = this.computeTotals(priced, discountType, discountValue, urgentLevel ? toFloat(urgentLevel.surcharge_percent) : 0, deliveryCharge);
    if (totals.subtotal <= 0) return fail('Order subtotal must be greater than zero.');
    const maxDiscount = toFloat(await getSetting(this.db, 'max_counter_discount_percent', '0'));
    if (!canOverrideDiscount && totals.effectiveDiscountPercent > maxDiscount + 0.01) {
      return fail(`This discount (${round2Str1(totals.effectiveDiscountPercent)}%) exceeds your authorized limit of ${maxDiscount}%. Ask a manager to apply a higher discount.`);
    }
    const { discountAmount, urgentCharge, taxAmount, grandTotal } = totals.finish();
    const subtotal = totals.subtotal;

    let paymentTotal = 0;
    for (const pl of paymentLines) {
      const amt = toFloat(pl.amount);
      if (amt < 0) return fail('Payment amounts cannot be negative.');
      paymentTotal += amt;
    }
    const totalCollected = round2(paymentTotal + walletAmount);
    const allowOverpayment = (await getSetting(this.db, 'allow_overpayment', '0')) === '1';
    if (!allowOverpayment && totalCollected > grandTotal + 0.01) {
      return fail(`Payment amount (${await formatCurrency(this.db, totalCollected)}) cannot exceed the order total (${await formatCurrency(this.db, grandTotal)}).`);
    }
    if (walletAmount > 0) {
      const balance = await this.wallet.getBalance(customerId);
      if (walletAmount > balance + 0.01) {
        return fail(`Requested advance/wallet amount exceeds the customer's available balance of ${await formatCurrency(this.db, balance)}.`);
      }
    }

    const dayOffset = urgentLevel ? toInt(urgentLevel.day_offset) : toInt(await getSetting(this.db, 'default_due_days', '2'));
    // Server-resolved back date (BackDate.resolve in the endpoint) -- never taken from client JSON directly.
    const backDateTime = !phpEmpty(input.order_date_resolved) ? String(input.order_date_resolved) : null;
    const orderDateTime = backDateTime ?? datetimeIn(this.tz, this.now().getTime());
    const dueDate = !phpEmpty(input.due_date) ? String(input.due_date) : (backDateTime !== null ? addDays(backDateTime.slice(0, 10), dayOffset) : datePlusDays(this.tz, dayOffset, this.now()));
    const dueTime = !phpEmpty(input.due_time) ? String(input.due_time) : null;
    const willRecordPayment = (paymentLines.length > 0 && paymentTotal > 0) || walletAmount > 0;

    let orderNumber: string, shortOrderCode: string | null, invoiceNumber: string, paymentNumber: string | null;
    try {
      orderNumber = await generateOrderNumber(this.db, yearIn(this.tz, this.now()));
      shortOrderCode = await generateShortOrderCode(this.db, storeId);
      invoiceNumber = await generateInvoiceNumber(this.db);
      paymentNumber = willRecordPayment ? await generateDocumentNumber(this.db, 'payment_prefix', 6) : null;
    } catch (e) {
      this.log(`[order-service] number generation failed: ${(e as Error).message}`);
      return fail('Could not generate an order number. Please try again.');
    }

    const [status] = await this.db.query<{ id: number }>("SELECT id FROM order_statuses WHERE status_key = 'order_created'");
    if (!status) return fail('System configuration error: order_created status is missing.');

    let orderId = 0;
    try {
      await this.db.tx(async (t) => {
        const sc = this.scoped(t);
        const ins = await t.execute(
          `INSERT INTO orders (order_number, short_order_code, invoice_number, customer_id, store_id, price_list_id, order_date,
             due_date, due_time, urgent_level_id, home_delivery, notes, packaging_preference, subtotal, discount_type, discount_value,
             discount_amount, urgent_charge, tax_amount, delivery_charge, grand_total, status_id, order_type, created_by, client_request_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'Counter', ?, ?)`,
          [orderNumber, shortOrderCode, invoiceNumber, customerId, storeId, priceListId, orderDateTime, dueDate, dueTime, urgentLevelId, homeDelivery ? 1 : 0,
            notes, packagingPreference, subtotal, discountType, discountValue, discountAmount, urgentCharge, taxAmount, deliveryCharge, grandTotal,
            status.id, actor.userId, clientRequestId],
        );
        orderId = ins.insertId;

        // order-wide running count of physical pieces tagged so far (a 2-piece Suit pushes every later tag number by 2)
        let tagSequence = 1;
        for (let seq = 0; seq < priced.length; seq++) {
          const p = priced[seq]!;
          const it = await t.execute(
            `INSERT INTO order_items (order_id, garment_id, service_id, quantity, unit, pieces_per_unit, piece_names, unit_price, weight,
               weight_rate, is_manual_override, subtotal, discount, tax_percent, tax, total, brand_id, color_id, remarks, packaging_style)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [orderId, p.garment_id, p.service_id, p.quantity, p.unit, p.pieces_per_unit, p.piece_names, p.unit_price, p.weight, p.weight_rate, p.is_manual_override ? 1 : 0,
              p.subtotal, p.discount, p.tax_percent, p.tax, p.total, p.brand_id, p.color_id, p.remarks, p.packaging_style ?? null],
          );
          const itemId = it.insertId;
          if (p.is_manual_override) {
            await sc.audit.record({
              action: 'manual_rate_override', module: 'order_items', recordId: String(itemId),
              oldValue: { configured_rate: p.original_configured_rate },
              newValue: { garment: p.garment_name, service: p.service_name, billing_unit: p.weight !== null ? 'weight' : 'piece', override_rate: p.weight !== null ? p.weight_rate : p.unit_price, authorized_by_user_id: actor.userId, order_id: orderId },
              userId: actor.userId, ip: actor.ip,
            });
          }
          for (const defectId of p.defect_ids) {
            await t.execute('INSERT INTO order_item_defects (order_item_id, defect_id, recorded_by) VALUES (?,?,?)', [itemId, defectId, actor.userId]);
          }
          const pieceCount = Math.max(1, Math.round(p.quantity * p.pieces_per_unit));
          await sc.tags.generateForItem(orderId, orderNumber, itemId, tagSequence, pieceCount);
          tagSequence += pieceCount;
        }

        await sc.audit.record({
          action: 'create', module: 'orders', recordId: String(orderId),
          newValue: { order_number: orderNumber, customer_id: customerId, grand_total: grandTotal, item_count: priced.length, items_with_rate_override: priced.filter((p) => p.rate_overridden).length },
          userId: actor.userId, ip: actor.ip,
        });
        const pay = await this.recordPaymentIn(sc, orderId, customerId, paymentLines, walletAmount, actor, { paymentNumber, clientRequestId: null, requestFingerprint: null, paymentDateTime: backDateTime, strict: true });
        warnings = warnings.concat(pay.errors ?? []);
        await sc.finance.recalculatePayments(orderId, actor.userId, actor.ip);
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'ER_DUP_ENTRY' && clientRequestId) return { success: false, errors: ['duplicate_client_request'], error_code: 'duplicate_client_request' };
      return this.wrapSaveError(e, 'Could not save the order — no changes were made.');
    }

    await this.afterCreate(customerId, orderId, orderNumber, grandTotal, true, shortOrderCode ?? orderNumber, backDateTime === null);
    // short_order_code is THE user-facing identifier: this central return is where every caller (web submit, mobile create) gets it
    return { success: true, order_id: orderId, order_number: shortOrderCode ?? orderNumber, invoice_number: invoiceNumber, grand_total: grandTotal, warnings };
  }

  private wrapSaveError(e: unknown, head: string): Result {
    if (e instanceof BusinessError) return fail(`${head} (${e.message})`);
    this.log(`[order-service] ${head} ${(e as Error)?.stack ?? e}`);
    return fail(`${head} (An unexpected error occurred.)`);
  }

  private async afterCreate(customerId: number, orderId: number, orderNumber: string, grandTotal: number, notify = true, waOrderNumber = orderNumber, whatsapp = true) {
    // PHP's createLaundryOrder() never wrote the in-app 'order_created' notification; only createOrder() did.
    if (notify) await this.notifications.notify('order_created', `Order ${waOrderNumber} created for ${await formatCurrency(this.db, grandTotal)}.`, customerId, orderId);
    try {
      // back-dated (purani) entry: customer ko WhatsApp nahi jata
      if (whatsapp) await this.hooks.orderCreated({ customerId, orderId, orderNumber: waOrderNumber, grandTotal });
    } catch (e) {
      this.log(`order_created hook failed: ${(e as Error).message}`);
    }
  }

  // ---------------------------------------------------------------------------------------
  // Payments
  // ---------------------------------------------------------------------------------------
  /** Filters submitted lines to valid, active payment types; resolves the Wallet type. Pure reads. */
  private async preparePayment(db: Db, paymentLines: Raw[], walletAmountIn: number) {
    const softErrors: string[] = [];
    let walletAmount = walletAmountIn;
    const lines: { payment_type_id: number; amount: number }[] = [];
    for (const pl of paymentLines) {
      const typeId = toInt(pl.payment_type_id);
      const amt = round2(toFloat(pl.amount));
      if (amt <= 0) continue;
      const ok = await db.query('SELECT id FROM payment_types WHERE id = ? AND is_active = 1', [typeId]);
      if (!ok.length) { softErrors.push('Invalid or inactive payment type was skipped.'); continue; }
      lines.push({ payment_type_id: typeId, amount: amt });
    }
    let walletTypeId: number | null = null;
    if (walletAmount > 0) {
      const [w] = await db.query<{ id: number }>("SELECT id FROM payment_types WHERE type_name = 'Wallet' AND is_active = 1");
      walletTypeId = w ? Number(w.id) : null;
      if (!walletTypeId) {
        softErrors.push('Wallet payment type is not configured/active — the advance/wallet amount was not applied.');
        walletAmount = 0;
      }
    }
    return { lines, walletAmount, walletTypeId, softErrors };
  }

  /** Core of recordPayment(): runs on a scoped (transaction) handle; throws on failure. */
  private async recordPaymentIn(
    sc: ReturnType<OrderService['scoped']>, orderId: number, customerId: number, paymentLines: Raw[], walletAmountIn: number, actor: Actor,
    o: { paymentNumber: string | null; clientRequestId: string | null; requestFingerprint: string | null; paymentDateTime?: string | null; strict?: boolean },
  ): Promise<Result> {
    const { db } = sc;
    const { lines, walletAmount, walletTypeId, softErrors } = await this.preparePayment(db, paymentLines, walletAmountIn);
    if (lines.length === 0 && walletAmount <= 0) return { success: true, errors: softErrors };
    if (o.paymentNumber === null) throw new Error('recordPayment() requires a pre-generated paymentNumber inside a transaction.');
    const paymentNumber = o.paymentNumber;

    const [locked] = await db.query<Raw>('SELECT * FROM orders WHERE id = ? FOR UPDATE', [orderId]);
    if (!locked) throw new BusinessError(`Order #${orderId} not found.`);

    if (o.clientRequestId !== null) {
      const [ex] = await db.query<Raw>('SELECT id, payment_number, request_fingerprint FROM payments WHERE client_request_id = ? AND order_id = ?', [o.clientRequestId, orderId]);
      if (ex) {
        if (o.requestFingerprint !== null && ex.request_fingerprint === o.requestFingerprint) {
          return { success: true, errors: softErrors, payment_number: ex.payment_number, payment_id: Number(ex.id), idempotent_replay: true };
        }
        throw new IdempotencyConflictError('This request was already submitted with different payment details. Refresh and try again if this is a new payment.');
      }
    }

    const [st] = await db.query<{ status_key: string }>('SELECT status_key FROM order_statuses WHERE id = ?', [locked.status_id]);
    if (st?.status_key === 'cancelled') {
      throw new BusinessError('This order has been cancelled and can no longer accept payments. Use the refund/adjustment workflow instead.');
    }

    const totalPaidSoFar = await sc.finance.netPaid(orderId);
    const trueOutstanding = round2(Number(locked.grand_total) - totalPaidSoFar);
    const requestedTotal = round2(sum(lines.map((l) => l.amount)) + walletAmount);
    const allowOverpayment = (await getSetting(db, 'allow_overpayment', '0')) === '1';
    let walletCredited = 0;
    let walletCreditMode: string | null = null;
    let walletAmountEff = walletAmount;
    if (!allowOverpayment && requestedTotal > Math.max(0, trueOutstanding) + 0.01 && !o.strict) {
      // Rahul (28 Nov): customer ne jyada de diya to payment RECEIVE mark ho, aur extra amount customer ke wallet me jama ho.
      // Order ko sirf utna hi diya jata hai jitna baaki hai; baaki (excess) isi transaction me wallet deposit hota hai.
      let remainingCut = round2(requestedTotal - Math.max(0, trueOutstanding));
      for (let i = lines.length - 1; i >= 0 && remainingCut > 0.001; i--) {
        const cut = Math.min(lines[i]!.amount, remainingCut);
        if (walletCreditMode === null) {
          const [nm] = await db.query<{ type_name: string }>('SELECT type_name FROM payment_types WHERE id = ?', [lines[i]!.payment_type_id]);
          walletCreditMode = String(nm?.type_name ?? '');
        }
        lines[i]!.amount = round2(lines[i]!.amount - cut);
        remainingCut = round2(remainingCut - cut);
        walletCredited = round2(walletCredited + cut);
      }
      for (let i = lines.length - 1; i >= 0; i--) if (!(lines[i]!.amount > 0)) lines.splice(i, 1);
      // Excess bigger than the non-wallet lines: just apply less of the wallet balance.
      if (remainingCut > 0.001) walletAmountEff = Math.max(0, round2(walletAmountEff - remainingCut));
    } else if (!allowOverpayment && requestedTotal > Math.max(0, trueOutstanding) + 0.01) {
      throw new BusinessError(
        `Payment amount (${await formatCurrency(db, requestedTotal)}) exceeds the current outstanding balance of ${await formatCurrency(db, Math.max(0, trueOutstanding))}. This order may have just been paid by another user — please refresh the order and try again.`,
      );
    }

    if (walletAmountEff > 0) {
      await sc.wallet.redeem(customerId, walletAmountEff, `Applied to order/payment ${paymentNumber}`, orderId, actor.userId, actor.ip ?? null);
      lines.push({ payment_type_id: walletTypeId!, amount: round2(walletAmountEff) });
    }
    if (walletCredited > 0) {
      await sc.wallet.deposit(customerId, walletCredited, walletCreditMode, `Extra payment on order/payment ${paymentNumber}`, orderId, actor.userId, actor.ip ?? null);
    }
    if (lines.length === 0) {
      // Order was already fully paid; the whole amount went to the wallet.
      await sc.audit.record({ action: 'payment', module: 'orders', recordId: String(orderId), newValue: { wallet_credit_only: walletCredited }, userId: actor.userId, ip: actor.ip });
      return { success: true, errors: softErrors, payment_number: paymentNumber, payment_id: 0, wallet_credited: walletCredited };
    }
    const total = round2(sum(lines.map((l) => l.amount)));
    const ins = await db.execute(
      `INSERT INTO payments (payment_number, client_request_id, request_fingerprint, order_id, customer_id, payment_date, total_amount, payment_kind, created_by)
       VALUES (?,?,?,?,?,?,?, 'Partial', ?)`,
      [paymentNumber, o.clientRequestId, o.requestFingerprint, orderId, customerId, o.paymentDateTime ?? datetimeIn(this.tz, this.now().getTime()), total, actor.userId],
    );
    const paymentId = ins.insertId;
    for (const l of lines) await db.execute('INSERT INTO payment_transactions (payment_id, payment_type_id, amount) VALUES (?,?,?)', [paymentId, l.payment_type_id, l.amount]);
    await sc.audit.record({ action: 'payment', module: 'orders', recordId: String(orderId), newValue: { payment_number: paymentNumber, total }, userId: actor.userId, ip: actor.ip });
    await sc.finance.recalculatePayments(orderId, actor.userId, actor.ip);
    return { success: true, errors: softErrors, payment_number: paymentNumber, payment_id: paymentId, wallet_credited: walletCredited, _total: total };
  }

  /** recordPayment() with its own transaction (the standalone "collect payment" flow). */
  async recordPayment(
    orderId: number, customerId: number, paymentLines: Raw[], walletAmount: number, actor: Actor,
    o: { clientRequestId?: string | null; requestFingerprint?: string | null; paymentDateTime?: string | null } = {},
  ): Promise<Result> {
    // Nothing to record is not an error, and must not burn a payment number (same order as PHP).
    const prep = await this.preparePayment(this.db, paymentLines, walletAmount);
    if (prep.lines.length === 0 && prep.walletAmount <= 0) return { success: true, errors: prep.softErrors };
    let paymentNumber: string;
    try {
      paymentNumber = await generateDocumentNumber(this.db, 'payment_prefix', 6);
    } catch (e) {
      this.log(`[order-service] payment number generation failed: ${(e as Error).message}`);
      return fail('Could not generate a payment number. Please try again.');
    }
    try {
      const res = await this.db.tx((t) =>
        this.recordPaymentIn(this.scoped(t), orderId, customerId, paymentLines, walletAmount, actor, {
          paymentNumber, clientRequestId: o.clientRequestId ?? null, requestFingerprint: o.requestFingerprint ?? null, paymentDateTime: o.paymentDateTime ?? null,
        }),
      );
      if (res.success && res.payment_id && !res.idempotent_replay && res._total !== undefined) {
        await this.notifications.notify('payment_received', `Payment of ${await formatCurrency(this.db, res._total)} recorded (receipt ${res.payment_number}).`, customerId, orderId);
      }
      delete res._total;
      return res;
    } catch (e) {
      if (e instanceof IdempotencyConflictError) return { success: false, errors: [e.message], error_code: 'idempotency_conflict' };
      return fail(this.prefixed(e, 'Could not record payment: '));
    }
  }

  private prefixed(e: unknown, prefix: string): string {
    if (e instanceof BusinessError) return `${prefix}${e.message}`;
    this.log(`[order-service] ${prefix}${(e as Error)?.stack ?? e}`);
    return `${prefix}An unexpected error occurred.`;
  }

  // ---------------------------------------------------------------------------------------
  // Refunds
  // ---------------------------------------------------------------------------------------
  async processRefund(
    orderId: number, refundAmount: number, refundLines: Raw[], creditToWallet: boolean, reason: string, remarks: string,
    actor: Actor, clientRequestId: string | null = null, requestFingerprint: string | null = null,
  ): Promise<Result> {
    if (reason.trim() === '') return fail('A refund reason is required.');
    if (refundAmount <= 0) return fail('Refund amount must be greater than zero.');
    const [order] = await this.db.query<Raw>('SELECT * FROM orders WHERE id = ?', [orderId]);
    if (!order) return fail('Order not found.');

    const lines: { payment_type_id: number; amount: number }[] = [];
    if (creditToWallet) {
      const [w] = await this.db.query<{ id: number }>("SELECT id FROM payment_types WHERE type_name = 'Wallet' AND is_active = 1");
      if (!w) return fail('Wallet payment type is not configured/active — cannot credit wallet.');
      lines.push({ payment_type_id: Number(w.id), amount: round2(refundAmount) });
    } else {
      if (refundLines.length === 0) return fail('At least one refund method/amount line is required.');
      const lineErrors: string[] = [];
      const seen = new Set<number>();
      for (let idx = 0; idx < refundLines.length; idx++) {
        const rl = asObj(refundLines[idx]);
        const label = `Refund line ${idx + 1}`;
        const typeId = toInt(rl.payment_type_id);
        const amt = round2(toFloat(rl.amount));
        if (typeId <= 0) { lineErrors.push(`${label}: a payment method must be selected.`); continue; }
        if (amt <= 0) { lineErrors.push(`${label}: amount must be greater than zero.`); continue; }
        if (seen.has(typeId)) {
          const [n] = await this.db.query<{ type_name: string }>('SELECT type_name FROM payment_types WHERE id = ?', [typeId]);
          lineErrors.push(`${label}: duplicate payment method "${n?.type_name || `payment type #${typeId}`}" — combine it into a single line instead of listing it twice.`);
          continue;
        }
        const [active] = await this.db.query<{ type_name: string }>('SELECT type_name FROM payment_types WHERE id = ? AND is_active = 1', [typeId]);
        if (!active) {
          const [any] = await this.db.query<{ type_name: string }>('SELECT type_name FROM payment_types WHERE id = ?', [typeId]);
          lineErrors.push(any ? `${label}: payment method "${any.type_name}" is currently inactive and cannot be used for a refund.` : `${label}: payment method (#${typeId}) does not exist.`);
          continue;
        }
        seen.add(typeId);
        lines.push({ payment_type_id: typeId, amount: amt });
      }
      if (lineErrors.length) return { success: false, errors: lineErrors };
      if (lines.length === 0) return fail('At least one valid refund method/amount line is required.');
      const linesTotal = round2(sum(lines.map((l) => l.amount)));
      if (Math.abs(linesTotal - refundAmount) > 0.01) {
        return fail(`Refund method amounts (${await formatCurrency(this.db, linesTotal)}) must add up exactly to the refund amount (${await formatCurrency(this.db, refundAmount)}).`);
      }
    }

    let refundNumber: string;
    try {
      refundNumber = await generateDocumentNumber(this.db, 'refund_prefix', 6);
    } catch {
      return fail('Could not generate a refund number. Please try again.');
    }

    try {
      return await this.db.tx(async (t) => {
        const sc = this.scoped(t);
        const [locked] = await t.query<Raw>('SELECT * FROM orders WHERE id = ? FOR UPDATE', [orderId]);
        if (!locked) throw new BusinessError(`Order #${orderId} not found.`);

        if (clientRequestId !== null) {
          const [ex] = await t.query<Raw>('SELECT id, payment_number, request_fingerprint FROM payments WHERE client_request_id = ? AND order_id = ?', [clientRequestId, orderId]);
          if (ex) {
            if (requestFingerprint !== null && ex.request_fingerprint === requestFingerprint) {
              return { success: true, errors: [], refund_number: ex.payment_number, payment_id: Number(ex.id), idempotent_replay: true } as Result;
            }
            throw new IdempotencyConflictError('This refund request was already submitted with different details. Refresh and try again if this is a new refund.');
          }
        }

        const netPaid = await sc.finance.netPaid(orderId);
        if (refundAmount > Math.max(0, netPaid) + 0.01) {
          throw new BusinessError(
            `Refund amount (${await formatCurrency(t, refundAmount)}) exceeds the net amount actually paid on this order (${await formatCurrency(t, Math.max(0, netPaid))}). This may have changed since the page loaded — please refresh and try again.`,
          );
        }

        const combinedRemarks = (reason + (remarks !== '' ? ` — ${remarks}` : '')).trim();
        const ins = await t.execute(
          `INSERT INTO payments (payment_number, client_request_id, request_fingerprint, order_id, customer_id, payment_date, total_amount, payment_kind, remarks, approved_by, created_by)
           VALUES (?,?,?,?,?,NOW(),?, 'Refund', ?, ?, ?)`,
          [refundNumber, clientRequestId, requestFingerprint, orderId, locked.customer_id, refundAmount, combinedRemarks, actor.userId, actor.userId],
        );
        const paymentId = ins.insertId;
        for (const l of lines) await t.execute('INSERT INTO payment_transactions (payment_id, payment_type_id, amount) VALUES (?,?,?)', [paymentId, l.payment_type_id, l.amount]);
        if (creditToWallet) {
          await sc.wallet.deposit(Number(locked.customer_id), refundAmount, 'Refund', `Refund for order ${locked.short_order_code ?? locked.order_number} (${refundNumber})`, orderId, actor.userId, actor.ip ?? null);
        }
        await sc.audit.record({
          action: 'refund', module: 'orders', recordId: String(orderId),
          newValue: { refund_number: refundNumber, amount: refundAmount, method: creditToWallet ? 'Wallet Credit' : 'Original Method', reason, approved_by: actor.userId },
          userId: actor.userId, ip: actor.ip,
        });
        await sc.finance.recalculatePayments(orderId, actor.userId, actor.ip);
        return { success: true, refund_number: refundNumber, payment_id: paymentId } as Result;
      });
    } catch (e) {
      if (e instanceof IdempotencyConflictError) return { success: false, errors: [e.message], error_code: 'idempotency_conflict' };
      return fail(this.prefixed(e, 'Could not process refund: '));
    }
  }

  // ---------------------------------------------------------------------------------------
  // Laundry (per-weight) order
  // ---------------------------------------------------------------------------------------
  async createLaundryOrder(input: Raw, actor: Actor, canOverrideDiscount: boolean, storeId: number, clientRequestId: string | null = null): Promise<Result> {
    { const lim = await limitError(this.db, 'orders'); if (lim) return { success: false, errors: [lim] }; }
    const errors: string[] = [];
    let warnings: string[] = [];
    const customerId = toInt(input.customer_id);
    const batches = Array.isArray(input.batches) ? asList(input.batches) : [];
    const urgentLevelId = !phpEmpty(input.urgent_level_id) ? toInt(input.urgent_level_id) : null;
    const discountType = phpDiscountType(input.discount_type);
    const discountValue = Math.max(0, toFloat(input.discount_value));
    const homeDelivery = !phpEmpty(input.home_delivery);
    const deliveryCharge = homeDelivery ? Math.max(0, toFloat(input.delivery_charge)) : 0;
    const notes = clean(input.notes);
    const packagingPreference = ['HANGER', 'FOLD'].includes(input.packaging_preference) ? input.packaging_preference : null;
    const paymentLines = asList(input.payments);
    const walletAmount = Math.max(0, toFloat(input.wallet_amount));

    const [customer] = await this.db.query('SELECT * FROM customers WHERE id = ? AND is_active = 1', [customerId]);
    if (!customer) errors.push('Please select a valid, active customer.');
    if (batches.length === 0) errors.push('Add at least one Laundry batch to the order.');
    let urgentLevel: Raw | undefined;
    if (urgentLevelId) {
      [urgentLevel] = await this.db.query<Raw>('SELECT * FROM urgent_levels WHERE id = ? AND is_active = 1', [urgentLevelId]);
      if (!urgentLevel) errors.push('Selected urgent level is invalid or inactive.');
    }
    if (errors.length) return { success: false, errors };

    let priceListId: number;
    try {
      priceListId = await this.pricing.resolvePriceListId(customerId);
    } catch (e) {
      return fail((e as Error).message);
    }

    interface Batch { service_id: number; service_name: string; weight: number; rate: number; subtotal: number; tax_percent: number; garment_count: number; garments: { garment_id: number; garment_name: string }[]; discount?: number; tax?: number; total?: number }
    const priced: Batch[] = [];
    for (let bi = 0; bi < batches.length; bi++) {
      const batch = batches[bi]!;
      const serviceId = toInt(batch.service_id);
      const weight = toFloat(batch.weight);
      const garmentLines = Array.isArray(batch.garments) ? asList(batch.garments) : [];
      const [service] = await this.db.query<{ service_name: string; billing_unit: string }>('SELECT service_name, billing_unit FROM services WHERE id = ? AND is_active = 1', [serviceId]);
      const b = `Batch ${bi + 1}`;
      if (!service) { errors.push(`${b}: service is invalid or inactive.`); continue; }
      if (service.billing_unit !== 'weight') { errors.push(`${b}: ${service.service_name} is not a weight-based service and cannot be used in a Per-Weight order.`); continue; }
      if (weight <= 0) { errors.push(`${b}: weight must be greater than zero.`); continue; }
      // The rate always comes from the price list, resolved server-side - a client-supplied
      // batch.rate is never trusted (mirrors priceLine()'s non-override weight-mode branch,
      // which does the same for piece orders).
      const rateRow = await this.pricing.getUniversalRate(priceListId, serviceId);
      if (rateRow === null || rateRow.weight_rate === null) {
        errors.push(`${b}: no price configured for ${service.service_name}. Please configure a rate before selling this service.`);
        continue;
      }
      const rate = toFloat(rateRow.weight_rate);
      if (garmentLines.length === 0) { errors.push(`${b}: at least one garment must be identified for tagging.`); continue; }

      const expanded: { garment_id: number; garment_name: string }[] = [];
      const declared = toInt(batch.garment_count);
      let bad = false;
      for (const line of garmentLines) {
        const garmentId = toInt(line.garment_id);
        const qty = toInt(line.quantity);
        if (qty <= 0) continue;
        const [g] = await this.db.query<{ garment_name: string; is_active: number }>('SELECT garment_name, is_active FROM garments WHERE id = ?', [garmentId]);
        if (!g || !g.is_active) { errors.push(`${b}: one of the selected garment types is invalid or inactive.`); bad = true; break; }
        for (let k = 0; k < qty; k++) expanded.push({ garment_id: garmentId, garment_name: g.garment_name });
      }
      if (bad) continue;
      if (expanded.length !== declared) {
        errors.push(`${b}: identified garments (${expanded.length}) do not match the declared garment count (${declared}). Please verify garment quantity.`);
        continue;
      }
      priced.push({ service_id: serviceId, service_name: service.service_name, weight, rate, subtotal: round2(weight * rate), tax_percent: 0, garment_count: declared, garments: expanded });
    }
    if (errors.length) return { success: false, errors };
    if (priced.length === 0) return fail('No valid Laundry batch to save.');

    const totals = this.computeTotals(priced, discountType, discountValue, urgentLevel ? toFloat(urgentLevel.surcharge_percent) : 0, deliveryCharge);
    if (totals.subtotal <= 0) return fail('Order subtotal must be greater than zero.');
    const maxDiscount = toFloat(await getSetting(this.db, 'max_counter_discount_percent', '0'));
    if (!canOverrideDiscount && totals.effectiveDiscountPercent > maxDiscount + 0.01) {
      return fail(`This discount (${String(phpRoundTo1(totals.effectiveDiscountPercent))}%) exceeds your authorized limit of ${maxDiscount}%. Ask a manager to apply a higher discount.`);
    }
    const { discountAmount, urgentCharge, taxAmount, grandTotal } = totals.finish();
    const subtotal = totals.subtotal;

    const dayOffset = urgentLevel ? toInt(urgentLevel.day_offset) : toInt(await getSetting(this.db, 'default_due_days', '2'));
    // Server-resolved back date (BackDate.resolve in the endpoint) -- never taken from client JSON directly.
    const backDateTime = !phpEmpty(input.order_date_resolved) ? String(input.order_date_resolved) : null;
    const orderDateTime = backDateTime ?? datetimeIn(this.tz, this.now().getTime());
    const dueDate = !phpEmpty(input.due_date) ? String(input.due_date) : (backDateTime !== null ? addDays(backDateTime.slice(0, 10), dayOffset) : datePlusDays(this.tz, dayOffset, this.now()));
    const dueTime = !phpEmpty(input.due_time) ? String(input.due_time) : null;
    const willRecordPayment = (paymentLines.length > 0 && sum(paymentLines.map((p) => toFloat(p.amount))) > 0) || walletAmount > 0;

    let orderNumber: string, shortOrderCode: string | null, invoiceNumber: string, paymentNumber: string | null;
    try {
      orderNumber = await generateOrderNumber(this.db, yearIn(this.tz, this.now()));
      shortOrderCode = await generateShortOrderCode(this.db, storeId);
      invoiceNumber = await generateInvoiceNumber(this.db);
      paymentNumber = willRecordPayment ? await generateDocumentNumber(this.db, 'payment_prefix', 6) : null;
    } catch {
      return fail('Could not generate an order number. Please try again.');
    }
    const [status] = await this.db.query<{ id: number }>("SELECT id FROM order_statuses WHERE status_key = 'order_created'");
    if (!status) return fail('System configuration error: order_created status is missing.');

    let orderId = 0;
    try {
      await this.db.tx(async (t) => {
        const sc = this.scoped(t);
        const ins = await t.execute(
          `INSERT INTO orders (order_number, short_order_code, invoice_number, customer_id, store_id, price_list_id, order_date,
             due_date, due_time, urgent_level_id, home_delivery, notes, packaging_preference, subtotal, discount_type, discount_value,
             discount_amount, urgent_charge, tax_amount, delivery_charge, grand_total, status_id, order_type, order_mode, created_by, client_request_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'Counter', 'weight', ?, ?)`,
          [orderNumber, shortOrderCode, invoiceNumber, customerId, storeId, priceListId, orderDateTime, dueDate, dueTime, urgentLevelId, homeDelivery ? 1 : 0,
            notes, packagingPreference, subtotal, discountType, discountValue, discountAmount, urgentCharge, taxAmount, deliveryCharge, grandTotal,
            status.id, actor.userId, clientRequestId],
        );
        orderId = ins.insertId;
        let totalGarmentSequence = 0;
        for (const p of priced) {
          const it = await t.execute(
            `INSERT INTO order_items (order_id, garment_id, service_id, quantity, unit, unit_price, weight,
               weight_rate, subtotal, discount, tax_percent, tax, total, remarks)
             VALUES (?, NULL, ?, ?, 'Kg', 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [orderId, p.service_id, p.garment_count, p.weight, p.rate, p.subtotal, p.discount, p.tax_percent, p.tax, p.total, null],
          );
          let seqWithin = 1;
          for (const garment of p.garments) {
            const lg = await t.execute('INSERT INTO laundry_garments (order_item_id, garment_id, sequence) VALUES (?,?,?)', [it.insertId, garment.garment_id, seqWithin]);
            totalGarmentSequence++;
            await sc.tags.generateForLaundryGarment(orderId, orderNumber, lg.insertId, totalGarmentSequence);
            seqWithin++;
          }
        }
        await sc.audit.record({
          action: 'create', module: 'orders', recordId: String(orderId),
          newValue: { order_number: orderNumber, order_mode: 'weight', customer_id: customerId, grand_total: grandTotal, batch_count: priced.length, total_garments: sum(priced.map((p) => p.garment_count)) },
          userId: actor.userId, ip: actor.ip,
        });
        const pay = await this.recordPaymentIn(sc, orderId, customerId, paymentLines, walletAmount, actor, { paymentNumber, clientRequestId: null, requestFingerprint: null, paymentDateTime: backDateTime, strict: true });
        warnings = pay.errors ?? [];
        await sc.finance.recalculatePayments(orderId, actor.userId, actor.ip);
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'ER_DUP_ENTRY' && clientRequestId) return { success: false, errors: ['duplicate_client_request'], error_code: 'duplicate_client_request' };
      return this.wrapSaveError(e, 'Could not save the Laundry order — no changes were made.');
    }

    await this.afterCreate(customerId, orderId, orderNumber, grandTotal, false, shortOrderCode ?? orderNumber, backDateTime === null);
    return { success: true, order_id: orderId, order_number: shortOrderCode ?? orderNumber, grand_total: grandTotal, warnings };
  }

  // ---------------------------------------------------------------------------------------
  // Editing
  // ---------------------------------------------------------------------------------------
  async addItem(orderId: number, raw: Raw, actor: Actor, canManualOverrideRate = false, clientRequestId: string | null = null): Promise<Result> {
    const [order] = await this.db.query<Raw>('SELECT * FROM orders WHERE id = ?', [orderId]);
    if (!order) return fail('Order not found.');
    if (!(await this.isEditable(order as { status_id: number }))) return fail('This order can no longer be edited (processing has begun).');

    const r = await this.priceLine(raw, Number(order.price_list_id), canManualOverrideRate, { create: false, idx: 0 });
    if ('error' in r) return fail(r.error);
    const p = r.line;

    try {
      const itemId = await this.db.tx(async (t) => {
        const sc = this.scoped(t);
        const [locked] = await t.query<Raw>('SELECT * FROM orders WHERE id = ? FOR UPDATE', [orderId]);
        if (!locked || !(await this.isEditable(locked as { status_id: number }, t))) {
          throw new BusinessError('This order can no longer be edited — its status changed a moment ago.');
        }
        const ins = await t.execute(
          `INSERT INTO order_items (order_id, garment_id, service_id, quantity, unit, pieces_per_unit, piece_names, unit_price, weight,
             weight_rate, is_manual_override, subtotal, discount, tax_percent, tax, total, brand_id, color_id, remarks, client_request_id, packaging_style)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0,?,0,?,?,?,?,?,?)`,
          [orderId, p.garment_id, p.service_id, p.quantity, p.unit, p.pieces_per_unit, p.piece_names, p.unit_price, p.weight, p.weight_rate, p.is_manual_override ? 1 : 0,
            p.subtotal, p.tax_percent, p.subtotal, p.brand_id, p.color_id, p.remarks, clientRequestId,
            // a garment added to an existing order carries its packaging choice too (piece lines only)
            p.weight === null ? (p.packaging_style ?? null) : null],
        );
        const id = ins.insertId;
        for (const defectId of p.defect_ids) await t.execute('INSERT INTO order_item_defects (order_item_id, defect_id, recorded_by) VALUES (?,?,?)', [id, defectId, actor.userId]);
        await sc.audit.record({ action: 'edit', module: 'orders', recordId: String(orderId), newValue: { item_added: id, garment_id: p.garment_id }, userId: actor.userId, ip: actor.ip });
        if (p.is_manual_override) {
          await sc.audit.record({
            action: 'manual_rate_override', module: 'order_items', recordId: String(id),
            oldValue: { configured_rate: p.original_configured_rate },
            newValue: { garment: p.garment_name, service: p.service_name, billing_unit: p.weight !== null ? 'weight' : 'piece', override_rate: p.weight !== null ? p.weight_rate : p.unit_price, authorized_by_user_id: actor.userId, order_id: orderId },
            userId: actor.userId, ip: actor.ip,
          });
        }
        // sequence = physical pieces already tagged on every OTHER item + 1 (a Set item may have contributed several)
        const [pre] = await t.query<{ n: string | number }>('SELECT COALESCE(SUM(quantity * pieces_per_unit), 0) AS n FROM order_items WHERE order_id = ? AND id != ?', [orderId, id]);
        // also never below the highest tag number already issued on this order: after an item in the middle was removed, the plain piece count
        // would re-issue a number that is still on a printed tag (the PHP original then fails on the duplicate barcode_value)
        const [top] = await t.query<{ n: string | number | null }>('SELECT MAX(item_sequence) AS n FROM barcodes WHERE order_id = ?', [orderId]);
        const sequence = Math.max(Math.round(Number(pre?.n ?? 0)), Number(top?.n ?? 0)) + 1;
        const pieceCount = Math.max(1, Math.round(p.quantity * p.pieces_per_unit));
        await sc.tags.generateForItem(orderId, String(order.order_number), id, sequence, pieceCount);
        await this.recalculateAggregates(sc, orderId, actor, true);
        return id;
      });
      return { success: true, item_id: itemId, tags_changed: 'added', tags_notice: tagsNotice('added') };
    } catch (e) {
      if (clientRequestId !== null && (e as { code?: string }).code === 'ER_DUP_ENTRY') {
        const [dup] = await this.db.query<{ id: number }>('SELECT id FROM order_items WHERE order_id = ? AND client_request_id = ?', [orderId, clientRequestId]);
        if (dup) return { success: true, item_id: Number(dup.id), idempotent_replay: true };
      }
      return fail(this.prefixed(e, 'Could not add item: '));
    }
  }

  /**
   * Changes an item already on an editable order, re-pricing exactly like addItem(). On a per-piece line the garment, its service
   * and its packaging can change too, and a quantity or garment change brings the line's tags in line (see syncItemTags()); the
   * result carries 'tags_changed' / 'tags_notice' so every screen can tell the user to print tags again.
   *
   * Garment, service and quantity can only change while the line is still 'Pending': once a piece has gone to the workshop its
   * physical tag is out there, and renumbering or replacing it here would make that tag point at the wrong thing. Rate,
   * packaging, brand, colour, defects and remarks stay editable either way.
   */
  async updateItem(orderId: number, itemId: number, raw: Raw, actor: Actor, canManualOverrideRate = false): Promise<Result> {
    const [order] = await this.db.query<Raw>('SELECT * FROM orders WHERE id = ?', [orderId]);
    if (!order) return fail('Order not found.');
    if (!(await this.isEditable(order as { status_id: number }))) return fail('This order can no longer be edited (processing has begun).');
    const [existing] = await this.db.query<Raw>('SELECT * FROM order_items WHERE id = ? AND order_id = ?', [itemId, orderId]);
    if (!existing) return fail('Item not found on this order.');

    const mode: 'weight' | 'piece' = existing.weight !== null ? 'weight' : 'piece';
    const has = (k: string) => Object.prototype.hasOwnProperty.call(raw, k) && raw[k] !== null && raw[k] !== undefined;
    const garmentId = !phpEmpty(raw.garment_id) ? toInt(raw.garment_id) : toInt(existing.garment_id);
    const serviceId = !phpEmpty(raw.service_id) ? toInt(raw.service_id) : toInt(existing.service_id);
    const garmentChanged = garmentId !== toInt(existing.garment_id);
    const serviceChanged = serviceId !== toInt(existing.service_id);
    let quantity = toFloat(has('quantity') ? raw.quantity : existing.quantity);
    const weight = toFloat(has('weight') ? raw.weight : existing.weight);
    const quantityChanged = mode === 'piece' && Math.abs(quantity - toFloat(existing.quantity)) > 0.0001;
    const rateOverrideRaw = raw.rate_override ?? null;
    const hasRateOverride = rateOverrideRaw !== null && rateOverrideRaw !== '';
    // A different garment or service is a different price-list line, so an existing manual override does not carry over to it
    // unless the request claims one again.
    const claimsManualOverride = Object.prototype.hasOwnProperty.call(raw, 'manual_override')
      ? !phpEmpty(raw.manual_override)
      : ((garmentChanged || serviceChanged) ? false : Number(existing.is_manual_override) === 1);

    if ((garmentChanged || serviceChanged) && mode === 'weight') return fail('The garment or service of a Per-Weight (Laundry) line cannot be changed.');
    if (serviceChanged) {
      const [ns] = await this.db.query<{ billing_unit: string }>('SELECT billing_unit FROM services WHERE id = ?', [serviceId]);
      if (!ns) return fail('The selected service does not exist.');
      if (ns.billing_unit === 'weight') return fail('A per-piece line cannot be changed to a Per-Weight (Laundry) service.');
    }
    const itemStatus = String(existing.item_status ?? 'Pending');
    if ((garmentChanged || serviceChanged || quantityChanged) && itemStatus !== 'Pending') {
      return fail(`This garment has already moved on (status: ${itemStatus}), so its garment, service and quantity can no longer be changed. Rate, packaging and remarks can still be edited.`);
    }

    if (mode === 'piece' && quantity <= 0) return fail('Quantity must be greater than zero.');
    if (mode === 'weight' && weight <= 0) return fail('Weight must be greater than zero.');
    if (hasRateOverride && (!isNumeric(rateOverrideRaw) || toFloat(rateOverrideRaw) < 0)) return fail('The entered rate override must be a non-negative number.');

    const [g] = await this.db.query<Raw>('SELECT garment_name, unit, pieces_per_unit, piece_names FROM garments WHERE id = ?', [garmentId]);
    if (garmentChanged && !g) return fail('The selected garment does not exist.');
    const garmentName = g?.garment_name || `Garment #${garmentId}`;
    let piecesPerUnit: number, pieceNames: string | null, unit: string;
    if (garmentChanged) {
      // A different garment brings its own Set size, piece names and unit (same values createOrder()/addItem() would have stored for it).
      piecesPerUnit = Math.max(1, toInt(g?.pieces_per_unit ?? 1));
      pieceNames = g?.piece_names ?? null;
      unit = g?.unit || 'Pcs';
    } else {
      // Same garment: keep what this line stored when it was created, even if the garment's own Set size was edited since --
      // the line's existing tags were built from it.
      piecesPerUnit = Math.max(1, toInt(existing.pieces_per_unit ?? 1));
      pieceNames = existing.piece_names ?? null;
      unit = existing.unit;
    }
    const piecesPerUnitChanged = mode === 'piece' && piecesPerUnit !== Math.max(1, toInt(existing.pieces_per_unit ?? 1));
    const packagingStyle: string | null = mode === 'piece' && Object.prototype.hasOwnProperty.call(raw, 'packaging_style')
      ? normalizePackagingStyle(raw.packaging_style)
      : (existing.packaging_style ?? null);
    const [sv] = await this.db.query<{ service_name: string }>('SELECT service_name FROM services WHERE id = ?', [serviceId]);
    const serviceName = sv?.service_name || `Service #${serviceId}`;

    const rate = await this.pricing.getRate(toInt(order.price_list_id), garmentId, serviceId);
    const weightRateMissing = mode === 'weight' && (rate === null || rate.weight_rate === null);
    const noConfiguredPrice = rate === null || weightRateMissing;
    let originalConfiguredRate: string | null = null;
    let lineSubtotal: number, unitPrice: number, weightSnap: number | null, weightRateSnap: number | null, taxPercent: number, isManual: boolean;
    if (claimsManualOverride) {
      if (!canManualOverrideRate) return fail('You are not authorized to use Manual Rate Override.');
      if (!hasRateOverride) return fail('A manual override rate is required.');
      originalConfiguredRate = rate !== null ? (mode === 'weight' ? rate.weight_rate : (rate.piece_rate ?? null)) : null;
      const r = toFloat(rateOverrideRaw);
      if (mode === 'weight') { lineSubtotal = round2(weight * r); unitPrice = 0; weightSnap = weight; weightRateSnap = r; quantity = 1; }
      else { lineSubtotal = round2(quantity * r); unitPrice = r; weightSnap = null; weightRateSnap = null; }
      taxPercent = rate !== null ? toFloat(rate.tax_percent ?? 0) : 0;
      isManual = true;
    } else if (noConfiguredPrice) {
      return fail(rate === null
        ? `No price configured for ${garmentName} / ${serviceName}. Please configure a rate before selling this item, or use Manual Rate Override if authorized.`
        : `${garmentName} / ${serviceName} is not configured for weight-based pricing. Use Manual Rate Override if authorized.`);
    } else {
      const rt = rate as RateRow;
      taxPercent = toFloat(rt.tax_percent ?? 0);
      if (mode === 'weight') {
        const r = hasRateOverride ? toFloat(rateOverrideRaw) : toFloat(rt.weight_rate);
        lineSubtotal = round2(weight * r);
        if (rt.min_weight_charge !== null && lineSubtotal < toFloat(rt.min_weight_charge)) lineSubtotal = round2(toFloat(rt.min_weight_charge));
        unitPrice = 0; weightSnap = weight; weightRateSnap = r; quantity = 1;
      } else {
        const r = hasRateOverride ? toFloat(rateOverrideRaw) : toFloat(rt.piece_rate);
        lineSubtotal = round2(quantity * r); unitPrice = r; weightSnap = null; weightRateSnap = null;
      }
      isManual = false;
    }

    let tagsChanged: TagsChanged = 'none';
    try {
      await this.db.tx(async (t) => {
        const sc = this.scoped(t);
        const [locked] = await t.query<Raw>('SELECT * FROM orders WHERE id = ? FOR UPDATE', [orderId]);
        if (!locked || !(await this.isEditable(locked as { status_id: number }, t))) throw new BusinessError('This order can no longer be edited — its status changed a moment ago.');
        // Under the same lock, re-read the line's status: it may have been sent to the workshop between the check at the top and now.
        if (garmentChanged || serviceChanged || quantityChanged) {
          const [st] = await t.query<{ item_status: string }>('SELECT item_status FROM order_items WHERE id = ? FOR UPDATE', [itemId]);
          if (String(st?.item_status) !== 'Pending') throw new BusinessError('This garment was sent for processing a moment ago, so its garment, service and quantity can no longer be changed.');
        }
        const newRemarks = Object.prototype.hasOwnProperty.call(raw, 'remarks') ? clean(raw.remarks) : existing.remarks;
        await t.execute(
          `UPDATE order_items SET garment_id=?, service_id=?, unit=?, pieces_per_unit=?, piece_names=?, packaging_style=?,
             quantity=?, unit_price=?, weight=?, weight_rate=?, is_manual_override=?,
             subtotal=?, tax_percent=?, tax=?, total=?, brand_id=?, color_id=?, remarks=? WHERE id=?`,
          [
            // A Per-Weight (Laundry) batch line has no garment of its own (garment_id NULL) -- keep exactly what it had.
            mode === 'weight' ? existing.garment_id : garmentId, serviceId, unit, piecesPerUnit, pieceNames, packagingStyle,
            quantity, unitPrice, weightSnap, weightRateSnap, isManual ? 1 : 0, lineSubtotal, taxPercent, lineSubtotal, lineSubtotal,
            Object.prototype.hasOwnProperty.call(raw, 'brand_id') ? (!phpEmpty(raw.brand_id) ? toInt(raw.brand_id) : null) : existing.brand_id,
            Object.prototype.hasOwnProperty.call(raw, 'color_id') ? (!phpEmpty(raw.color_id) ? toInt(raw.color_id) : null) : existing.color_id,
            newRemarks, itemId],
        );
        let defectsChanged = false;
        if (Object.prototype.hasOwnProperty.call(raw, 'defect_ids')) {
          const oldIds = (await t.query<{ defect_id: number }>('SELECT defect_id FROM order_item_defects WHERE order_item_id = ? ORDER BY defect_id', [itemId])).map((r) => toInt(r.defect_id));
          const newIds = [...new Set((Array.isArray(raw.defect_ids) ? raw.defect_ids : []).map(toInt).filter((n: number) => n !== 0))].sort((x, y) => x - y);
          defectsChanged = JSON.stringify(oldIds) !== JSON.stringify(newIds);
          await t.execute('DELETE FROM order_item_defects WHERE order_item_id = ?', [itemId]);
          for (const d of newIds) await t.execute('INSERT INTO order_item_defects (order_item_id, defect_id, recorded_by) VALUES (?,?,?)', [itemId, d, actor.userId]);
        }
        await sc.audit.record({
          action: 'edit', module: 'order_items', recordId: String(itemId), oldValue: existing,
          newValue: { garment_id: mode === 'weight' ? existing.garment_id : garmentId, service_id: serviceId, packaging_style: packagingStyle, quantity, unit_price: unitPrice, weight: weightSnap, total: lineSubtotal },
          userId: actor.userId, ip: actor.ip,
        });
        if (isManual && Number(existing.is_manual_override) !== 1) {
          await sc.audit.record({
            action: 'manual_rate_override', module: 'order_items', recordId: String(itemId),
            oldValue: { configured_rate: originalConfiguredRate },
            newValue: { garment: garmentName, service: serviceName, billing_unit: weightSnap !== null ? 'weight' : 'piece', override_rate: weightSnap !== null ? weightRateSnap : unitPrice, authorized_by_user_id: actor.userId, order_id: orderId },
            userId: actor.userId, ip: actor.ip,
          });
        }
        // Tags follow the line: a changed quantity or Set size adds, removes or replaces this line's tags in this same transaction.
        // When their numbers did not move but something that is PRINTED on them did (garment name, service, packaging, defects,
        // remarks), that still means a reprint, reported as 'content'.
        if (mode === 'piece') {
          tagsChanged = await this.syncItemTags(t, orderId, String(locked.order_number), itemId, Math.max(1, Math.round(quantity * piecesPerUnit)), piecesPerUnitChanged);
          const printedContentChanged = garmentChanged || serviceChanged || defectsChanged
            || String(packagingStyle ?? '') !== String(existing.packaging_style ?? '')
            || String(newRemarks ?? '') !== String(existing.remarks ?? '');
          if (tagsChanged === 'none' && printedContentChanged) tagsChanged = 'content';
        }
        await this.recalculateAggregates(sc, orderId, actor, true);
      });
    } catch (e) {
      return fail(this.prefixed(e, 'Could not update item: '));
    }
    return { success: true, tags_changed: tagsChanged, tags_notice: tagsNotice(tagsChanged) };
  }

  /**
   * Brings one piece-mode item's tags in line with its (possibly edited) piece count, inside the caller's open transaction. Other
   * garments' tag numbers are left alone whenever that is possible:
   *   same piece count -> nothing changes ('none'); more pieces -> the extra tags get the next free numbers at the END of the order
   *   ('added'); fewer pieces -> this item's highest-numbered tags are deleted and the order is renumbered to a gapless 1..N, exactly
   *   what removeItem() does ('renumbered'); `rebuild` (the garment now has a different pieces-per-unit, so which tag is which piece
   *   of the set no longer holds) -> all of this item's tags are replaced, then the order is renumbered ('renumbered').
   */
  private async syncItemTags(t: Db, orderId: number, orderNumber: string, itemId: number, targetPiecesIn: number, rebuild: boolean): Promise<TagsChanged> {
    const targetPieces = Math.max(1, targetPiecesIn);
    const [c] = await t.query<{ n: number }>('SELECT COUNT(*) AS n FROM barcodes WHERE order_item_id = ?', [itemId]);
    let existing = Number(c?.n ?? 0);
    if (!rebuild && existing === targetPieces) return 'none';
    if (rebuild && existing > 0) {
      await t.execute('DELETE FROM barcodes WHERE order_item_id = ?', [itemId]); // garment_tags rows go with their barcode (ON DELETE CASCADE)
      existing = 0;
    } else if (existing > targetPieces) {
      await t.execute('DELETE FROM barcodes WHERE order_item_id = ? AND piece_index > ?', [itemId, targetPieces]);
      await this.renumberTagSequences(t, orderId);
      return 'renumbered';
    }
    // generateForItem() numbers a missing piece p as startSequence + p - 1, and only creates the pieces that do not exist yet -- so
    // this start makes the first new one max + 1.
    const [m] = await t.query<{ n: number }>('SELECT COALESCE(MAX(item_sequence), 0) AS n FROM barcodes WHERE order_id = ?', [orderId]);
    await new GarmentTagService(t).generateForItem(orderId, orderNumber, itemId, Number(m?.n ?? 0) + 1 - existing, targetPieces);
    if (rebuild) {
      await this.renumberTagSequences(t, orderId);
      return 'renumbered';
    }
    return 'added';
  }

  /**
   * Renumbers every remaining tag/barcode on an order to a clean, gapless 1..N (N = total
   * physical pieces across its order_items), in their existing relative order. Called after
   * removeItem() closes a gap left by a deleted item. Also rebuilds barcode_value/
   * short_qr_payload — they are separate, pre-built strings (e.g. "A0005-18") stored at
   * tag-creation time via GarmentTagService.buildIdentifier(), not a live view of item_sequence,
   * so fixing the sequence column alone leaves the printed tag-id text stale.
   * Deliberately simple: doesn't try to preserve any particular tag's OLD number — the whole
   * point is that the old numbering is no longer trustworthy once an item's gone. Accepted
   * tradeoff: a tag already printed before the removal may no longer match its physical
   * garment's new number (items changed, so tags need reprinting anyway; a clean 1..N beats a
   * confusing 1..N-with-a-hole).
   */
  private async renumberTagSequences(t: Db, orderId: number): Promise<void> {
    const [order] = await t.query<{ short_order_code: string | null; order_number: string }>('SELECT short_order_code, order_number FROM orders WHERE id = ?', [orderId]);
    const code = order?.short_order_code ?? order?.order_number ?? null;
    if (code === null) return;
    const ids = (await t.query<{ id: number }>('SELECT id FROM barcodes WHERE order_id = ? ORDER BY item_sequence ASC, piece_index ASC', [orderId])).map((r) => Number(r.id));
    if (!ids.length) return;
    const tags = new GarmentTagService(t);
    let seq = 1;
    for (const barcodeId of ids) {
      const newIdentifier = await tags.buildIdentifier(code, seq);
      await t.execute('UPDATE barcodes SET item_sequence = ?, barcode_value = ?, short_qr_payload = ? WHERE id = ?', [seq, newIdentifier, newIdentifier, barcodeId]);
      seq++;
    }
  }

  async removeItem(orderId: number, itemId: number, actor: Actor): Promise<Result> {
    const [order] = await this.db.query<Raw>('SELECT * FROM orders WHERE id = ?', [orderId]);
    if (!order) return fail('Order not found.');
    if (!(await this.isEditable(order as { status_id: number }))) return fail('This order can no longer be edited (processing has begun).');
    const [{ n }] = (await this.db.query<{ n: number }>('SELECT COUNT(*) AS n FROM order_items WHERE order_id = ?', [orderId])) as [{ n: number }];
    if (Number(n) <= 1) return fail('Cannot remove the last item on an order — cancel the order instead.');
    const [item] = await this.db.query<Raw>('SELECT * FROM order_items WHERE id = ? AND order_id = ?', [itemId, orderId]);
    if (!item) return fail('Item not found on this order.');
    try {
      await this.db.tx(async (t) => {
        const sc = this.scoped(t);
        const [locked] = await t.query<Raw>('SELECT * FROM orders WHERE id = ? FOR UPDATE', [orderId]);
        if (!locked || !(await this.isEditable(locked as { status_id: number }, t))) throw new BusinessError('This order can no longer be edited — its status changed a moment ago.');
        await t.execute('DELETE FROM order_items WHERE id = ?', [itemId]);
        await sc.audit.record({ action: 'edit', module: 'orders', recordId: String(orderId), oldValue: item, newValue: { item_removed: itemId }, userId: actor.userId, ip: actor.ip });
        await this.renumberTagSequences(t, orderId);
        await this.recalculateAggregates(sc, orderId, actor, true);
      });
    } catch (e) {
      return fail(this.prefixed(e, 'Could not remove item: '));
    }
    return { success: true, tags_changed: 'renumbered', tags_notice: tagsNotice('renumbered') };
  }

  async editOrder(orderId: number, changes: Raw, actor: Actor, reason: string, canOverrideDiscount: boolean): Promise<Result> {
    const [order] = await this.db.query<Raw>('SELECT * FROM orders WHERE id = ?', [orderId]);
    if (!order) return fail('Order not found.');
    if (!(await this.isEditable(order as { status_id: number }))) return fail('This order can no longer be edited (processing has begun).');

    const has = (k: string) => Object.prototype.hasOwnProperty.call(changes, k);
    const financialFieldsChanged =
      (changes.discount_type !== undefined && changes.discount_type !== null && changes.discount_type !== order.discount_type) ||
      (changes.discount_value !== undefined && changes.discount_value !== null && toFloat(changes.discount_value) !== Number(order.discount_value)) ||
      (has('urgent_level_id') && toInt(changes.urgent_level_id ?? 0) !== toInt(order.urgent_level_id ?? 0));
    if (financialFieldsChanged && reason.trim() === '') return fail('A reason is required when changing discount or urgent level on an existing order.');

    const allowed = ['due_date', 'due_time', 'urgent_level_id', 'discount_type', 'discount_value', 'notes', 'workshop_notes', 'home_delivery', 'delivery_charge'];
    const updates: Raw = {};
    for (const f of allowed) if (has(f)) updates[f] = changes[f];
    if (Object.keys(updates).length === 0) return fail('No changes submitted.');

    try {
      await this.db.tx(async (t) => {
        const sc = this.scoped(t);
        const [locked] = await t.query<Raw>('SELECT * FROM orders WHERE id = ? FOR UPDATE', [orderId]);
        if (!locked || !(await this.isEditable(locked as { status_id: number }, t))) throw new BusinessError('This order can no longer be edited — its status changed a moment ago.');
        const cols = Object.keys(updates);
        await t.execute(`UPDATE orders SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_by = ? WHERE id = ?`, [...cols.map((c) => updates[c]), actor.userId, orderId]);
        await sc.audit.record({ action: 'edit', module: 'orders', recordId: String(orderId), oldValue: order, newValue: { ...updates, reason }, userId: actor.userId, ip: actor.ip });
        await this.recalculateAggregates(sc, orderId, actor, canOverrideDiscount);
      });
    } catch (e) {
      return fail(this.prefixed(e, 'Could not update order: '));
    }
    return { success: true };
  }

  /**
   * Hand an order that was made under the WRONG customer to the right (existing) customer. Deliberately narrow: only while the
   * order is still editable (status Order Created); REFUSED if the order has any payment / wallet entry / pickup / delivery row
   * (that money and those jobs belong to the old customer; moving them is a separate, riskier job); a reason is required and the
   * old/new customer are written to the audit log. Prices are NOT recalculated; history that already exists (WhatsApp messages /
   * notifications sent to the old customer) stays as it was.
   */
  async changeOrderCustomer(orderId: number, newCustomerId: number, actor: Actor, reason: string): Promise<Result> {
    if (reason.trim() === '') return fail('A reason is required to change the customer.');
    try {
      await this.db.tx(async (t) => {
        const sc = this.scoped(t);
        const [order] = await t.query<Raw>('SELECT * FROM orders WHERE id = ? FOR UPDATE', [orderId]);
        if (!order) throw new BusinessError('Order not found.');
        if (!(await this.isEditable(order as { status_id: number }, t))) throw new BusinessError('This order can no longer be edited (processing has begun).');
        if (toInt(order.customer_id) === newCustomerId) throw new BusinessError("That is already this order's customer.");
        const [nw] = await t.query<Raw>('SELECT id, full_name, is_active FROM customers WHERE id = ?', [newCustomerId]);
        if (!nw || !toInt(nw.is_active)) throw new BusinessError('Choose an existing, active customer.');
        for (const [table, why] of [
          ['payments', 'a payment or refund has been recorded'],
          ['wallet_transactions', 'wallet money has been used or credited'],
          ['pickup_orders', 'a pickup is linked to it'],
          ['delivery_orders', 'a delivery is linked to it'],
        ] as const) {
          const [c] = await t.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE order_id = ?`, [orderId]);
          if (Number(c?.n ?? 0) > 0) throw new BusinessError(`The customer can't be changed: ${why} on this order. Fix that first.`);
        }
        await t.execute('UPDATE orders SET customer_id = ?, updated_by = ? WHERE id = ?', [newCustomerId, actor.userId, orderId]);
        await t.execute('UPDATE accounts_receivable SET customer_id = ? WHERE order_id = ?', [newCustomerId, orderId]);
        await sc.audit.record({
          action: 'edit', module: 'orders', recordId: String(orderId),
          oldValue: { customer_id: toInt(order.customer_id) },
          newValue: { customer_id: newCustomerId, customer_name: nw.full_name, reason, action: 'change_customer' },
          userId: actor.userId, ip: actor.ip,
        });
      });
    } catch (e) {
      if (e instanceof BusinessError) return fail(e.message);
      this.log(`[order-service] changeOrderCustomer ${(e as Error)?.stack ?? e}`);
      return fail('An unexpected error occurred.');
    }
    return { success: true };
  }

  async cancelOrder(orderId: number, reason: string, actor: Actor): Promise<Result> {
    if (reason.trim() === '') return fail('A cancellation reason is required.');
    const [order] = await this.db.query<Raw>('SELECT * FROM orders WHERE id = ?', [orderId]);
    if (!order) return fail('Order not found.');
    if (!(await this.isEditable(order as { status_id: number }))) return fail('This order cannot be cancelled — processing has already begun.');
    const [cancelled] = await this.db.query<{ id: number }>("SELECT id FROM order_statuses WHERE status_key = 'cancelled'");
    if (!cancelled) return fail('System configuration error: cancelled status is missing.');

    let hasEffectivePayment = false;
    let effectivePaid = 0;
    try {
      await this.db.tx(async (t) => {
        const sc = this.scoped(t);
        const [locked] = await t.query<Raw>('SELECT * FROM orders WHERE id = ? FOR UPDATE', [orderId]);
        if (!locked || !(await this.isEditable(locked as { status_id: number }, t))) throw new BusinessError('This order can no longer be cancelled — its status changed since this page loaded.');
        effectivePaid = await sc.finance.netPaid(orderId);
        hasEffectivePayment = effectivePaid > 0.01;
        await t.execute('UPDATE orders SET status_id = ?, cancelled_at = NOW(), cancelled_by = ?, cancelled_reason = ?, updated_by = ? WHERE id = ?', [cancelled.id, actor.userId, reason, actor.userId, orderId]);
        await sc.finance.markReceivableCancelled(orderId, hasEffectivePayment);
        await sc.audit.record({
          action: 'cancel', module: 'orders', recordId: String(orderId), oldValue: { status: order.status_id },
          newValue: { reason, effective_paid: effectivePaid, receivable_status: hasEffectivePayment ? 'Refund Due' : 'Cancelled' },
          userId: actor.userId, ip: actor.ip,
        });
      });
    } catch (e) {
      return fail(this.prefixed(e, 'Could not cancel order: '));
    }
    const warning = hasEffectivePayment
      ? `This order had a net effective payment of ${await formatCurrency(this.db, effectivePaid)} on file, now due back to the customer as a refund/credit. Payments have NOT been deleted or auto-refunded — process the refund/adjustment manually via the customer wallet or accounts, per your store policy. The receivable has been marked "Refund Due" so it no longer appears as a normal outstanding balance.`
      : null;
    return { success: true, warning };
  }

  /**
   * Sets orders.status_id to the 'delivered' order_status, optionally also calling recordPayment()
   * if payment lines were given. A failed payment attempt does NOT roll back the delivery status
   * change -- the garment has physically left the counter either way; the order simply stays (or
   * becomes) Due, retryable later via the Due List. payment_type_id=0 / amount<=0 means "Due" was
   * chosen -- nothing recorded, same as recordPayment() already does with an empty array.
   */
  async markDelivered(orderId: number, actor: Actor, paymentLines: Raw[] = [], deliveredAt: string | null = null, deliveredByIn: string | null = null, deliveryNotesIn: string | null = null): Promise<Result> {
    const [o] = await this.db.query<Raw>('SELECT id, customer_id, status_id FROM orders WHERE id = ?', [orderId]);
    if (!o) return fail('Order not found.');
    const [delivered] = await this.db.query<{ id: number }>("SELECT id FROM order_statuses WHERE status_key = 'delivered'");
    if (!delivered) return fail('Delivered status is not configured.');
    try {
      await this.db.tx(async (t) => {
        await t.execute('UPDATE orders SET status_id = ? WHERE id = ?', [delivered.id, orderId]);
        await this.audit.using(t).record({ action: 'edit', module: 'orders', recordId: String(orderId), oldValue: { status_id: o.status_id }, newValue: { status_id: delivered.id }, userId: actor.userId, ip: actor.ip });
      });
    } catch (e) {
      return fail(this.prefixed(e, 'Could not mark the order delivered: '));
    }
    // Rahul (30 Nov): delivery boy ka naam (manual) + delivery notes. Best-effort: delivery is already committed.
    const deliveredBy = deliveredByIn !== null ? Array.from(deliveredByIn.replace(/\s+/g, ' ').trim()).slice(0, 100).join('') : '';
    const deliveryNotes = deliveryNotesIn !== null ? Array.from(deliveryNotesIn.trim()).slice(0, 500).join('') : '';
    if (deliveredBy !== '' || deliveryNotes !== '') {
      try {
        await this.db.execute(
          `INSERT INTO order_delivery_info (order_id, delivered_by, notes, created_by) VALUES (?,?,?,?)
           ON DUPLICATE KEY UPDATE delivered_by = VALUES(delivered_by), notes = VALUES(notes), created_by = VALUES(created_by)`,
          [orderId, deliveredBy !== '' ? deliveredBy : null, deliveryNotes !== '' ? deliveryNotes : null, actor.userId]);
      } catch (e) { this.log(`order_delivery_info save failed: ${(e as Error).message}`); }
    }

    let paymentErrors: string[] = [];
    if (paymentLines.length) {
      const payResult = await this.recordPayment(orderId, Number(o.customer_id), paymentLines, 0.0, actor, { paymentDateTime: deliveredAt });
      if (!payResult.success) paymentErrors = payResult.errors ?? [];
    }

    if (deliveredAt !== null) {
      // Dashboard/reports read the delivery date from orders.updated_at; set it last (payment sync above also touches the row).
      await this.db.execute('UPDATE orders SET updated_at = ? WHERE id = ?', [deliveredAt, orderId]);
      await this.audit.record({ action: 'edit', module: 'orders', recordId: String(orderId), newValue: { back_dated_delivery: deliveredAt }, userId: actor.userId, ip: actor.ip });
    }
    return { success: true, payment_errors: paymentErrors };
  }

  /** Re-derives item discount/tax/total, order totals and payments after any edit. Joins the caller's transaction. */
  private async recalculateAggregates(sc: ReturnType<OrderService['scoped']>, orderId: number, actor: Actor, canOverrideDiscount: boolean): Promise<void> {
    const { db } = sc;
    const [order] = await db.query<Raw>('SELECT * FROM orders WHERE id = ? FOR UPDATE', [orderId]);
    if (!order) throw new BusinessError(`Order #${orderId} not found during recalculation.`);
    const items = await db.query<Raw>('SELECT * FROM order_items WHERE order_id = ?', [orderId]);
    if (items.length === 0) throw new BusinessError(`Order #${orderId} has no items to recalculate.`);

    const subtotal = round2(sum(items.map((i) => Number(i.subtotal))));
    const discountType = order.discount_type;
    const discountValue = Number(order.discount_value);
    let discountAmount = discountType === 'Percent' ? round2((subtotal * Math.min(discountValue, 100)) / 100) : round2(Math.min(discountValue, subtotal));
    const maxDiscount = toFloat(await getSetting(db, 'max_counter_discount_percent', '0'));
    const effectivePercent = subtotal > 0 ? (discountAmount / subtotal) * 100 : 0;
    if (!canOverrideDiscount && effectivePercent > maxDiscount + 0.01) discountAmount = round2((subtotal * maxDiscount) / 100);

    let urgentPct = 0;
    if (order.urgent_level_id) {
      const [ul] = await db.query<{ surcharge_percent: string }>('SELECT surcharge_percent FROM urgent_levels WHERE id = ?', [order.urgent_level_id]);
      urgentPct = toFloat(ul?.surcharge_percent ?? 0);
    }
    const urgentCharge = round2(((subtotal - discountAmount) * urgentPct) / 100);
    const taxableBase = round2(subtotal - discountAmount + urgentCharge);

    let runningTax = 0, runningDiscount = 0;
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const share = subtotal > 0 ? Number(item.subtotal) / subtotal : 0;
      const itemDiscount = i === items.length - 1 ? round2(discountAmount - runningDiscount) : round2(discountAmount * share);
      const itemTax = round2((taxableBase * share * Number(item.tax_percent)) / 100);
      const itemTotal = round2(Number(item.subtotal) - itemDiscount + itemTax);
      await db.execute('UPDATE order_items SET discount = ?, tax = ?, total = ? WHERE id = ?', [itemDiscount, itemTax, itemTotal, item.id]);
      runningDiscount += itemDiscount;
      runningTax += itemTax;
    }
    discountAmount = round2(runningDiscount);
    const taxAmount = round2(runningTax);
    const grandTotal = round2(taxableBase + taxAmount + Number(order.delivery_charge));
    await db.execute('UPDATE orders SET subtotal = ?, discount_amount = ?, urgent_charge = ?, tax_amount = ?, grand_total = ?, updated_by = ? WHERE id = ?', [subtotal, discountAmount, urgentCharge, taxAmount, grandTotal, actor.userId, orderId]);
    await sc.audit.record({ action: 'edit', module: 'orders', recordId: String(orderId), newValue: { recalculated: true, grand_total: grandTotal }, userId: actor.userId, ip: actor.ip });
    await sc.finance.recalculatePayments(orderId, actor.userId, actor.ip);
  }
}

const phpRoundTo1 = (n: number) => phpRound(n, 1);
const round2Str1 = (n: number) => String(phpRound(n, 1));
