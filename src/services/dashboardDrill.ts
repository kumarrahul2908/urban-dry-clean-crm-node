import type { Db } from '../db/pool.js';
import { addDays } from '../lib/dates.js';
import { round2, toFloat } from '../lib/php.js';

type Raw = Record<string, any>;

/**
 * Port of includes/DashboardDrill.php: the list of orders behind each dashboard number. Every metric uses the exact WHERE of the
 * dashboard count, so the list has as many rows as the tile shows. Store scoping is the caller's allowed stores (null = all).
 */
export const DRILL_METRICS: Record<string, string> = {
  todays_orders: "Today's Orders",
  pending: 'Pending Orders',
  processing: 'Processing',
  qc_pending: 'QC Pending',
  rework: 'Rework',
  ready: 'Ready',
  packed: 'Packed',
  out_for_delivery: 'Out for Delivery',
  delivered_today: 'Delivered Today',
  todays_sales: "Today's Sales",
  todays_collection: "Today's Collection",
  outstanding: 'Outstanding (Total)',
  outstanding_delivered: 'Outstanding (Delivered, Payment Baaki)',
  pickup_pending: 'Pickup Pending',
  delivery_pending: 'Delivery Pending',
  overdue_garments: 'Overdue Garments',
  due_today: 'Due Today (Delivery Date Aaj)',
  due_tomorrow: 'Due Tomorrow (Delivery Date Kal)',
};

/** A garment is overdue when its order's due date has passed and it has not been delivered (order not cancelled / delivered either). */
const OVERDUE_WHERE = "o.due_date < ? AND oi.item_status NOT IN ('Delivered','Damaged','Missing') AND s.status_key NOT IN ('cancelled','delivered')";

const storeSql = (allowed: number[] | null): [string, number[]] =>
  allowed === null ? ['', []] : [` AND o.store_id IN (${allowed.map(() => '?').join(',')})`, [...allowed]];

export const dashboardDrill = {
  /** Sum of accounts_receivable.due_amount; deliveredOnly = only orders already delivered (goods gone, money not in). */
  async outstandingAmount(db: Db, allowed: number[] | null, deliveredOnly: boolean): Promise<number> {
    const [sf, p] = storeSql(allowed);
    const deliv = deliveredOnly ? " AND s.status_key = 'delivered'" : '';
    const [r] = await db.query<Raw>(`SELECT COALESCE(SUM(ar.due_amount),0) AS v FROM accounts_receivable ar JOIN orders o ON o.id = ar.order_id JOIN order_statuses s ON s.id = o.status_id WHERE ar.due_amount >= 1${deliv}${sf}`, p);
    return toFloat(r?.v);
  },

  /** Every overdue garment line with full detail (for the PDF export); same definition as the tile. Capped at 3000 lines. */
  async overdueDetailRows(db: Db, allowed: number[] | null, today: string): Promise<Raw[]> {
    const [sf, sp] = storeSql(allowed);
    return db.query<Raw>(
      `SELECT oi.id AS item_id, o.id AS order_id, COALESCE(o.short_order_code, o.order_number) AS order_number, o.due_date, o.customer_id,
              c.full_name AS customer_name, c.mobile, g.garment_name, sv.service_name, oi.quantity, oi.item_status,
              br.brand_name, co.color_name, oi.remarks, oi.inspection_notes,
              (SELECT GROUP_CONCAT(b.barcode_value ORDER BY b.id SEPARATOR ', ') FROM barcodes b WHERE b.order_item_id = oi.id) AS tags,
              DATEDIFF(?, o.due_date) AS days_overdue
       FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN order_statuses s ON s.id = o.status_id
       JOIN customers c ON c.id = o.customer_id JOIN garments g ON g.id = oi.garment_id
       LEFT JOIN services sv ON sv.id = oi.service_id LEFT JOIN brands br ON br.id = oi.brand_id LEFT JOIN colors co ON co.id = oi.color_id
       WHERE ${OVERDUE_WHERE}${sf} ORDER BY o.due_date ASC, o.id ASC, oi.id ASC LIMIT 3000`, [today, today, ...sp]);
  },

  async overdueGarmentCount(db: Db, allowed: number[] | null, today: string): Promise<number> {
    const [sf, sp] = storeSql(allowed);
    const [r] = await db.query<Raw>(`SELECT COUNT(*) AS n FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN order_statuses s ON s.id = o.status_id WHERE ${OVERDUE_WHERE}${sf}`, [today, ...sp]);
    return Number(r?.n ?? 0);
  },

  /** Orders whose delivery (due) date is `date` and are not yet delivered / cancelled. */
  async dueOrderCount(db: Db, allowed: number[] | null, date: string): Promise<number> {
    const [sf, sp] = storeSql(allowed);
    const [r] = await db.query<Raw>(`SELECT COUNT(*) AS n FROM orders o JOIN order_statuses s ON s.id = o.status_id WHERE o.due_date = ? AND s.status_key NOT IN ('cancelled','delivered')${sf}`, [date, ...sp]);
    return Number(r?.n ?? 0);
  },

  async fetch(db: Db, metric: string, allowed: number[] | null, today: string): Promise<{ title: string; rows: Raw[]; total_due: number }> {
    if (!(metric in DRILL_METRICS)) throw new Error('Unknown metric');
    const [sf, sfp] = storeSql(allowed);
    const ph = allowed ? allowed.map(() => '?').join(',') : '';
    const sfNull = allowed ? ` AND (o.store_id IS NULL OR o.store_id IN (${ph}))` : '';
    const base = `SELECT o.id AS order_id, COALESCE(o.short_order_code, o.order_number) AS order_number, c.full_name AS customer_name,
                        c.mobile, s.status_label, s.color AS status_color, o.grand_total, o.current_due,
                        DATE(o.order_date) AS date, o.due_date, NULL AS garment, NULL AS days_overdue
                 FROM orders o JOIN customers c ON c.id = o.customer_id JOIN order_statuses s ON s.id = o.status_id`;
    const status = (where: string): [string, unknown[]] => [`${base} WHERE ${where}${sf} ORDER BY o.id DESC LIMIT 500`, sfp];
    let sql = ''; let params: unknown[] = [];
    switch (metric) {
      case 'todays_orders': case 'todays_sales':
        sql = `${base} WHERE DATE(o.order_date) = ?${sf} ORDER BY o.id DESC LIMIT 500`; params = [today, ...sfp]; break;
      case 'pending': [sql, params] = status("s.status_key = 'received'"); break;
      case 'processing': [sql, params] = status("s.status_key IN ('workshop','processing')"); break;
      case 'qc_pending': [sql, params] = status("s.status_key = 'qc'"); break;
      case 'rework': [sql, params] = status("s.status_key = 'rework'"); break;
      case 'ready': [sql, params] = status("s.status_key = 'ready'"); break;
      case 'packed': [sql, params] = status("s.status_key = 'packed'"); break;
      case 'out_for_delivery': [sql, params] = status("s.status_key = 'out_for_delivery'"); break;
      case 'delivered_today':
        sql = `${base} WHERE s.status_key = 'delivered' AND DATE(o.updated_at) = ?${sf} ORDER BY o.updated_at DESC LIMIT 500`; params = [today, ...sfp]; break;
      case 'todays_collection':
        sql = `${base} WHERE o.id IN (SELECT p.order_id FROM payments p WHERE DATE(p.payment_date) = ?)${sf} ORDER BY o.id DESC LIMIT 500`; params = [today, ...sfp]; break;
      case 'outstanding': case 'outstanding_delivered': {
        // Amounts come from accounts_receivable.due_amount -- the same figure the dashboard card sums.
        const arBase = base.replace('o.current_due', 'ar.due_amount AS current_due') + ' JOIN accounts_receivable ar ON ar.order_id = o.id';
        const deliv = metric === 'outstanding_delivered' ? " AND s.status_key = 'delivered'" : '';
        sql = `${arBase} WHERE ar.due_amount >= 1${deliv}${sf} ORDER BY ar.due_amount DESC LIMIT 500`; params = sfp; break;
      }
      case 'delivery_pending':
        sql = `${base} WHERE o.id IN (SELECT d.order_id FROM delivery_orders d WHERE d.status IN ('Pending','Assigned','Out for Delivery'))${sf} ORDER BY o.id DESC LIMIT 500`; params = sfp; break;
      case 'overdue_garments':
        sql = `SELECT o.id AS order_id, COALESCE(o.short_order_code, o.order_number) AS order_number, c.full_name AS customer_name,
                      c.mobile, oi.item_status AS status_label, '#dc3545' AS status_color, 0 AS grand_total, 0 AS current_due,
                      DATE(o.order_date) AS date, o.due_date,
                      CONCAT(g.garment_name, IF(oi.quantity > 1, CONCAT(' x', TRIM(TRAILING '.' FROM TRIM(TRAILING '0' FROM oi.quantity))), '')) AS garment,
                      DATEDIFF(?, o.due_date) AS days_overdue
               FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN order_statuses s ON s.id = o.status_id
               JOIN customers c ON c.id = o.customer_id JOIN garments g ON g.id = oi.garment_id
               WHERE ${OVERDUE_WHERE}${sf} ORDER BY o.due_date ASC, o.id ASC, oi.id ASC LIMIT 500`;
        params = [today, today, ...sfp]; break;
      case 'due_today': case 'due_tomorrow': {
        const d = metric === 'due_today' ? today : addDays(today, 1);
        sql = `${base} WHERE o.due_date = ? AND s.status_key NOT IN ('cancelled','delivered')${sf} ORDER BY o.due_time IS NULL, o.due_time, o.id DESC LIMIT 500`;
        params = [d, ...sfp]; break;
      }
      case 'pickup_pending':
        sql = `SELECT po.order_id AS order_id, po.pickup_number AS order_number, c.full_name AS customer_name, c.mobile,
                      po.status AS status_label, '#6f42c1' AS status_color, 0 AS grand_total, 0 AS current_due,
                      po.pickup_date AS date, NULL AS due_date, NULL AS garment, NULL AS days_overdue
               FROM pickup_orders po JOIN customers c ON c.id = po.customer_id LEFT JOIN orders o ON o.id = po.order_id
               WHERE po.status IN ('Requested','Scheduled','Assigned')${sfNull} ORDER BY po.id DESC LIMIT 500`;
        params = sfp; break;
      default: throw new Error('Unknown metric');
    }
    const rows = (await db.query<Raw>(sql, params)).map((r) => ({
      ...r,
      order_id: r.order_id !== null && r.order_id !== undefined ? Number(r.order_id) : null,
      grand_total: toFloat(r.grand_total),
      current_due: toFloat(r.current_due),
      days_overdue: r.days_overdue !== null && r.days_overdue !== undefined ? Number(r.days_overdue) : null,
    }));
    // Aaj ki collection: har order me aaj kis mode se kitna mila (Cash / UPI / Own Use ...), taaki "kaise hue" pata chale.
    if (metric === 'todays_collection' && rows.length) {
      const ids = rows.map((r) => r.order_id).filter((x) => x);
      const modes: Record<number, string[]> = {};
      if (ids.length) {
        const ms = await db.query<Raw>(
          `SELECT p.order_id, pt.type_name, SUM(IF(p.payment_kind = 'Refund', -ptx.amount, ptx.amount)) AS amt
           FROM payments p JOIN payment_transactions ptx ON ptx.payment_id = p.id JOIN payment_types pt ON pt.id = ptx.payment_type_id
           WHERE DATE(p.payment_date) = ? AND p.order_id IN (${ids.map(() => '?').join(',')}) GROUP BY p.order_id, pt.id ORDER BY pt.sort_order`, [today, ...ids]);
        for (const m of ms) (modes[Number(m.order_id)] ??= []).push(`${m.type_name} Rs ${toFloat(m.amt).toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}`);
      }
      for (const r of rows) (r as Raw).pay_modes = modes[r.order_id as number] ? modes[r.order_id as number]!.join(' + ') : null;
    }
    return { title: DRILL_METRICS[metric]!, rows, total_due: round2(rows.reduce((a, r) => a + r.current_due, 0)) };
  },
};
