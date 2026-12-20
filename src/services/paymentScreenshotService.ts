import type { Db } from '../db/pool.js';

type Raw = Record<string, any>;

/**
 * Port of includes/PaymentScreenshotService.php: customer WhatsApp images (payment screenshots) for MANUAL review. Nothing is recorded
 * automatically: staff look at the image, open the order and record the payment themselves, then mark it "recorded".
 */
export const paymentScreenshots = {
  async listItems(db: Db, tab = 'new', onlyDue = false): Promise<Raw[]> {
    let where = "wm.direction = 'inbound' AND wm.message_type IN ('image','document') AND wm.created_at >= (NOW() - INTERVAL 45 DAY)";
    const params: unknown[] = [];
    if (tab === 'new') where += " AND (ps.status IS NULL OR ps.status = 'new')";
    else if (tab === 'recorded' || tab === 'dismissed') { where += ' AND ps.status = ?'; params.push(tab); }
    const rows = await db.query<Raw>(
      `SELECT wm.id AS message_id, wm.phone_number, wm.message_type, wm.message_text AS caption, wm.created_at,
              c.id AS customer_id, c.full_name AS customer_name,
              COALESCE(ps.status, 'new') AS status, ps.amount, ps.note, ps.handled_at, u.full_name AS handled_by_name
       FROM whatsapp_messages wm
       LEFT JOIN customers c ON c.id = wm.customer_id
       LEFT JOIN payment_screenshots ps ON ps.message_id = wm.id
       LEFT JOIN users u ON u.id = ps.handled_by
       WHERE ${where}
       ORDER BY wm.created_at DESC LIMIT 200`, params);
    const out: Raw[] = [];
    for (const r of rows) {
      r.message_id = Number(r.message_id);
      r.customer_id = r.customer_id !== null && r.customer_id !== undefined ? Number(r.customer_id) : null;
      let dues: Raw[] = [];
      if (r.customer_id) {
        dues = await db.query<Raw>(
          `SELECT ar.order_id, ar.due_amount, COALESCE(o.short_order_code, o.order_number) AS order_number
           FROM accounts_receivable ar JOIN orders o ON o.id = ar.order_id
           WHERE ar.customer_id = ? AND ar.status = 'Open' AND ar.due_amount >= 1 ORDER BY ar.due_date ASC, ar.order_id ASC LIMIT 8`, [r.customer_id]);
      }
      r.dues = dues.map((d) => ({ order_id: Number(d.order_id), order_number: d.order_number, due_amount: parseFloat(String(d.due_amount)) }));
      r.total_due = r.dues.reduce((a: number, d: Raw) => a + d.due_amount, 0);
      if (onlyDue && !r.dues.length) continue;
      out.push(r);
    }
    return out;
  },

  async newCount(db: Db): Promise<number> {
    const [r] = await db.query<Raw>(
      `SELECT COUNT(*) AS n FROM whatsapp_messages wm LEFT JOIN payment_screenshots ps ON ps.message_id = wm.id
       WHERE wm.direction = 'inbound' AND wm.message_type IN ('image','document') AND wm.created_at >= (NOW() - INTERVAL 45 DAY)
         AND (ps.status IS NULL OR ps.status = 'new')`);
    return Number(r?.n ?? 0);
  },

  async setStatus(db: Db, messageId: number, status: string, userId: number | null, amount: number | null = null, note: string | null = null): Promise<boolean> {
    if (!['new', 'recorded', 'dismissed'].includes(status)) return false;
    const [ok] = await db.query<Raw>("SELECT COUNT(*) AS n FROM whatsapp_messages WHERE id = ? AND direction = 'inbound'", [messageId]);
    if (!Number(ok?.n)) return false;
    await db.execute(
      `INSERT INTO payment_screenshots (message_id, status, amount, note, handled_by, handled_at) VALUES (?, ?, ?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE status = VALUES(status), amount = VALUES(amount), note = VALUES(note), handled_by = VALUES(handled_by), handled_at = VALUES(handled_at)`,
      [messageId, status, status === 'recorded' ? amount : null, note !== null ? Array.from(note.trim()).slice(0, 255).join('') : null, userId]);
    return true;
  },
};
