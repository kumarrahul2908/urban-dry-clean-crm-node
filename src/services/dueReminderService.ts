import type { Db } from '../db/pool.js';
import { todayIn } from '../lib/dates.js';
import { moneyRound } from '../lib/php.js';
import type { WhatsAppService } from './whatsappService.js';

type Row = Record<string, any>;

export interface DueReminderResult {
  success: boolean; error: string | null; duplicate: boolean; code: string; order_number: string | null; amount: string | null; mode?: 'qr' | 'text';
}

/**
 * Manual "payment due" WhatsApp reminder, shared by the web API and the mobile API. Port of includes/DueReminderService.php.
 * Two modes: order mode (orderId given) reminds about THAT order's open due; customer mode (orderId null) about the customer's
 * largest single open due. Idempotency: one reminder per order (or per customer) per day, so a double tap never queues two.
 */
export class DueReminderService {
  constructor(private readonly db: Db, private readonly whatsapp: WhatsAppService, private readonly tz: string) {}

  /** Reminders actually sent: count + last time, per order or per customer (from notification_logs). */
  async stats(customerId: number | null, orderId: number | null = null): Promise<{ count: number; last_at: string | null }> {
    const col = orderId ? 'order_id' : 'customer_id';
    const id = orderId || customerId || 0;
    if (!id) return { count: 0, last_at: null };
    const [r] = await this.db.query<Row>(`SELECT COUNT(*) AS n, MAX(created_at) AS last_at FROM notification_logs WHERE ${col} = ? AND template_key IN ('payment_reminder','payment_reminder_qr') AND status = 'Sent'`, [id]);
    return { count: Number(r?.n ?? 0), last_at: r?.last_at ? String(r.last_at) : null };
  }

  async send(customerIdIn: number | null, orderIdIn: number | null = null): Promise<DueReminderResult> {
    const fail = (code: string, error: string): DueReminderResult => ({ success: false, error, duplicate: false, code, order_number: null, amount: null });
    let customerId = customerIdIn;
    let orderId = orderIdIn;
    let mobile: unknown, dueAmt: unknown, orderNumber: string, eventRef: string;
    const today = todayIn(this.tz);
    if (orderId) {
      const row = (await this.db.query<Row>("SELECT o.id, o.customer_id, COALESCE(o.short_order_code, o.order_number) AS order_number, c.mobile FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = ?", [orderId]))[0];
      if (!row) return fail('not_found', 'Order not found.');
      customerId = Number(row.customer_id);
      mobile = row.mobile;
      const ar = (await this.db.query<Row>("SELECT due_amount FROM accounts_receivable WHERE order_id = ? AND status = 'Open' AND due_amount >= 1 LIMIT 1", [orderId]))[0];
      if (!ar) return fail('no_due', 'This order has no open due to remind about.');
      dueAmt = ar.due_amount;
      orderNumber = String(row.order_number);
      eventRef = `due_reminder_manual:o${orderId}:${today}`;
    } else {
      if (!customerId) return fail('invalid_request', 'Missing customer_id.');
      const c = (await this.db.query<Row>('SELECT id, mobile FROM customers WHERE id = ?', [customerId]))[0];
      if (!c) return fail('not_found', 'Customer not found.');
      mobile = c.mobile;
      const due = (await this.db.query<Row>(
        `SELECT ar.order_id, ar.due_amount, COALESCE(o.short_order_code, o.order_number) AS order_number
         FROM accounts_receivable ar JOIN orders o ON o.id = ar.order_id
         WHERE ar.customer_id = ? AND ar.status = 'Open' AND ar.due_amount >= 1
         ORDER BY ar.due_amount DESC LIMIT 1`, [customerId]))[0];
      if (!due) return fail('no_due', 'This customer has no open due to remind about.');
      dueAmt = due.due_amount;
      orderNumber = String(due.order_number);
      orderId = Number(due.order_id); // the order the reminder is about -> so the per-order count includes it
      eventRef = `due_reminder_manual:${customerId}:${today}`;
    }
    if (mobile === null || mobile === undefined || String(mobile) === '' || String(mobile) === '0') return fail('no_mobile', 'This customer has no mobile number on file.');

    const amount = moneyRound(dueAmt);
    // Preferred: image-header template (UPI QR + "payment ho gaya ho to screenshot bhejein"). Falls back to the plain queued text reminder
    // while Meta has not approved that template yet (or if sending it fails).
    const nm = (await this.db.query<Row>('SELECT full_name FROM customers WHERE id = ?', [customerId]))[0];
    const qr = await this.whatsapp.sendDueReminderWithQr(Number(customerId), orderId || null, String(mobile), String(nm?.full_name ?? ''), orderNumber, amount, eventRef);
    if (qr.tried && qr.success) return { success: true, error: null, duplicate: qr.duplicate, code: 'ok', order_number: orderNumber, amount, mode: 'qr' };
    const result = await this.whatsapp.enqueue(Number(customerId), orderId || null, String(mobile), 'payment_reminder', { due_amount: amount, order_number: orderNumber }, eventRef);
    return { success: result.success, error: result.error ?? null, duplicate: result.duplicate, code: result.success ? 'ok' : 'send_failed', order_number: orderNumber, amount, mode: 'text' };
  }
}
