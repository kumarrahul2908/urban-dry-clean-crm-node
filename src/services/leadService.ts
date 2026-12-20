import type { Db } from '../db/pool.js';
import { datetimeIn } from '../lib/tzFormat.js';

type Raw = Record<string, any>;

/**
 * Port of includes/LeadService.php. Leads: any number that calls, misses a call, or WhatsApps us and is not a customer in the CRM.
 * "Not a customer" is the whole rule -- orders hang off customers, so no customer = no order.
 * Event types: call, missed_call, whatsapp_call, whatsapp_missed_call, whatsapp_message.
 */
export const LEAD_EVENTS = ['call', 'missed_call', 'whatsapp_call', 'whatsapp_missed_call', 'whatsapp_message'] as const;
const MISSED = ['missed_call', 'whatsapp_missed_call'];
const MESSAGES = ['whatsapp_message'];

export const last10 = (raw: string): string => String(raw ?? '').replace(/\D+/g, '').slice(-10);

export const leadService = {
  last10,

  async customerIdForPhone(db: Db, p10: string): Promise<number | null> {
    const [r] = await db.query<Raw>(
      `SELECT id FROM customers
       WHERE RIGHT(REGEXP_REPLACE(mobile, '[^0-9]', ''), 10) = ?
          OR RIGHT(REGEXP_REPLACE(COALESCE(alt_mobile, ''), '[^0-9]', ''), 10) = ?
       ORDER BY id DESC LIMIT 1`, [p10, p10]);
    return r ? Number(r.id) : null;
  },

  /** Records one event. Returns the lead id, or null when the number is a customer / not a real number. Never throws. */
  async record(db: Db, rawPhone: string, event: string, tz: string, name: string | null = null, at: string | null = null): Promise<number | null> {
    try {
      if (!(LEAD_EVENTS as readonly string[]).includes(event)) return null;
      const p10 = last10(rawPhone);
      if (p10.length < 10) return null;
      if ((await this.customerIdForPhone(db, p10)) !== null) return null;
      const when = at || datetimeIn(tz, Date.now());
      let nm = name !== null ? name.trim() : null;
      if (nm !== null && (nm === '' || last10(nm) === p10)) nm = null;

      let id = Number((await db.query<Raw>('SELECT id FROM leads WHERE phone10 = ?', [p10]))[0]?.id ?? 0);
      if (!id) {
        const r = await db.execute('INSERT INTO leads (phone10, phone, name, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)', [p10, '+91' + p10, nm, when, when]);
        id = Number(r.insertId);
      }
      // Same event twice within 2 minutes (the phone and Meta can both report one call) counts once.
      const dup = await db.query('SELECT 1 FROM lead_events WHERE lead_id = ? AND event_type = ? AND event_at >= DATE_SUB(?, INTERVAL 2 MINUTE) LIMIT 1', [id, event, when]);
      if (dup.length) return id;

      await db.execute('INSERT INTO lead_events (lead_id, event_type, event_at) VALUES (?, ?, ?)', [id, event, when]);
      const missed = MISSED.includes(event) ? 1 : 0;
      const msg = MESSAGES.includes(event) ? 1 : 0;
      const call = !missed && !msg ? 1 : 0;
      // A new contact from a dismissed lead re-opens it; a name is kept once learned.
      await db.execute(
        `UPDATE leads SET call_count = call_count + ?, missed_count = missed_count + ?, message_count = message_count + ?,
                last_event = ?, last_seen_at = ?, name = COALESCE(name, ?),
                status = IF(status = 'dismissed', 'new', status)
         WHERE id = ?`, [call, missed, msg, event, when, nm, id]);
      return id;
    } catch (e) {
      console.error('LeadService::record failed: ' + (e as Error).message);
      return null;
    }
  },

  /** Leads whose number now belongs to a customer (created from the lead or any other way) become 'converted'. */
  async syncConverted(db: Db): Promise<void> {
    await db.execute(
      `UPDATE leads l JOIN customers c
         ON RIGHT(REGEXP_REPLACE(c.mobile, '[^0-9]', ''), 10) = l.phone10
         OR RIGHT(REGEXP_REPLACE(COALESCE(c.alt_mobile, ''), '[^0-9]', ''), 10) = l.phone10
       SET l.status = 'converted', l.customer_id = c.id
       WHERE l.status <> 'converted'`);
  },

  async listLeads(db: Db, status = 'open', limit = 300): Promise<Raw[]> {
    await this.syncConverted(db);
    const where = status === 'all' ? '1=1' : status === 'converted' ? "status = 'converted'" : status === 'dismissed' ? "status = 'dismissed'" : "status IN ('new','contacted')";
    const rows = await db.query<Raw>(
      `SELECT id, phone10, phone, name, status, customer_id, call_count, missed_count, message_count, last_event, notes, first_seen_at, last_seen_at
       FROM leads WHERE ${where} ORDER BY last_seen_at DESC LIMIT ${Math.trunc(limit)}`);
    return rows.map((r) => {
      for (const k of ['id', 'customer_id', 'call_count', 'missed_count', 'message_count']) if (r[k] !== null && r[k] !== undefined) r[k] = Number(r[k]);
      return r;
    });
  },

  async setStatus(db: Db, id: number, status: string, notes: string | null = null): Promise<boolean> {
    if (!['new', 'contacted', 'dismissed'].includes(status)) return false;
    const r = await db.execute("UPDATE leads SET status = ?, notes = COALESCE(?, notes) WHERE id = ? AND status <> 'converted'", [status, notes, id]);
    return r.affectedRows > 0;
  },

  async openCount(db: Db): Promise<number> {
    await this.syncConverted(db);
    return Number((await db.query<Raw>("SELECT COUNT(*) AS n FROM leads WHERE status IN ('new','contacted')"))[0]?.n ?? 0);
  },
};
