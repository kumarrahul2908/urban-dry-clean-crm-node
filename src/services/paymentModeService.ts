import type { AuditLog } from '../audit/auditLog.js';
import type { Db } from '../db/pool.js';

type Raw = Record<string, any>;
export type ModeChangeResult = { success: true; from: string; to: string } | { success: false; error: string };

/**
 * Port of includes/PaymentModeService.php: change the mode (Cash/UPI/Own Use/Staff ...) of a past payment line.
 * Only payment_transactions.payment_type_id changes -- amount, the order's due and the customer's wallet are untouched, so the
 * Wallet type is locked on both sides (the wallet ledger is separate). Every change is audited (who, when, old -> new, reason).
 */
export const LOCKED_TYPES = ['Wallet'];

class Abort extends Error {}

export class PaymentModeService {
  constructor(private readonly db: Db, private readonly audit: AuditLog) {}

  async change(lineId: number, newTypeId: number, userId: number, reasonIn: string, ip: string | null = null): Promise<ModeChangeResult> {
    let reason = reasonIn.trim();
    if (lineId <= 0 || newTypeId <= 0) return { success: false, error: 'Payment line aur naya mode chahiye.' };
    if (reason === '') return { success: false, error: 'Wajah (reason) likhna zaroori hai.' };
    if (Array.from(reason).length > 200) reason = Array.from(reason).slice(0, 200).join('');

    let line: Raw | undefined; let to = '';
    try {
      await this.db.tx(async (t) => {
        line = (await t.query<Raw>(
          `SELECT pt.id, pt.payment_id, pt.payment_type_id, pt.amount, old.type_name AS old_name, p.payment_number, p.order_id
           FROM payment_transactions pt
           JOIN payments p ON p.id = pt.payment_id
           JOIN payment_types old ON old.id = pt.payment_type_id
           WHERE pt.id = ? FOR UPDATE`, [lineId]))[0];
        if (!line) throw new Abort('Payment line nahi mili.');
        const nw = (await t.query<Raw>('SELECT id, type_name, is_active FROM payment_types WHERE id = ?', [newTypeId]))[0];
        if (!nw || !Number(nw.is_active)) throw new Abort('Ye payment mode active nahi hai.');
        if (Number(line.payment_type_id) === newTypeId) throw new Abort('Mode pehle se yahi hai.');
        if (LOCKED_TYPES.includes(line.old_name) || LOCKED_TYPES.includes(nw.type_name)) {
          throw new Abort('Wallet wali payment ka mode yahan se nahi badal sakte (wallet ledger alag hai).');
        }
        await t.execute('UPDATE payment_transactions SET payment_type_id = ? WHERE id = ?', [newTypeId, lineId]);
        to = nw.type_name;
      });
    } catch (e) {
      if (e instanceof Abort) return { success: false, error: e.message };
      return { success: false, error: 'Mode change nahi ho paya: ' + (e as Error).message };
    }
    await this.audit.record({
      action: 'payment_mode_changed', module: 'payments', recordId: String(line!.payment_id),
      oldValue: { line_id: lineId, mode: line!.old_name, amount: parseFloat(String(line!.amount)) },
      newValue: { mode: to, reason, payment_number: line!.payment_number }, userId, ip,
    });
    return { success: true, from: line!.old_name, to };
  }
}
