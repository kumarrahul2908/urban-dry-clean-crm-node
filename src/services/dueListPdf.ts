import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Db } from '../db/pool.js';
import { cp1252 } from '../pdf/cp1252.js';
import { MiniFpdf } from '../pdf/miniFpdf.js';
import { dueSearchClause } from './dueSearch.js';
import { getSetting } from './settings.js';

type Row = Record<string, any>;
type RGB = [number, number, number];
const NAVY: RGB = [10, 42, 102];
const AQUA: RGB = [11, 159, 179];
const INK: RGB = [17, 24, 39];
const MUTED: RGB = [100, 116, 139];
const LINE: RGB = [226, 232, 240];
const SOFT: RGB = [243, 246, 251];
const RED: RGB = [185, 28, 28];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));
const nf2 = (v: number) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fill = (p: MiniFpdf, c: RGB) => p.setFillColor(c[0], c[1], c[2]);
const draw = (p: MiniFpdf, c: RGB) => p.setDrawColor(c[0], c[1], c[2]);
const text = (p: MiniFpdf, c: RGB) => p.setTextColor(c[0], c[1], c[2]);
const clip = (pdf: MiniFpdf, t: string, width: number) => {
  let s = t;
  if (pdf.getStringWidth(s) <= width) return s;
  while (s !== '' && pdf.getStringWidth(s + '...') > width) s = s.slice(0, -1);
  return s + '...';
};
const dShort = (v: unknown) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(str(v)); return m ? `${m[3]} ${MON[Number(m[2]) - 1]}` : str(v); };
const nowParts = (tz: string) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { date: `${p.day} ${p.month} ${p.year}`, dateTime: `${p.day} ${p.month} ${p.year}, ${p.hour}:${p.minute} ${String(p.dayPeriod).toUpperCase()}` };
};

const AGEING_CASE = `CASE
  WHEN DATEDIFF(CURDATE(), ar.due_date) <= 0 THEN 'Current'
  WHEN DATEDIFF(CURDATE(), ar.due_date) BETWEEN 1 AND 7 THEN '1-7 days'
  WHEN DATEDIFF(CURDATE(), ar.due_date) BETWEEN 8 AND 30 THEN '8-30 days'
  WHEN DATEDIFF(CURDATE(), ar.due_date) BETWEEN 31 AND 60 THEN '31-60 days'
  WHEN DATEDIFF(CURDATE(), ar.due_date) BETWEEN 61 AND 90 THEN '61-90 days'
  ELSE '90+ days' END`;

/**
 * Due List PDF: every order with an open balance, landscape A4. Same rows as the web Due List / Outstanding and the app's Outstanding
 * screen: the search (DueSearch) and optional ageing bucket are applied exactly as those screens do. Port of includes/DueListPdfService.php.
 */
export class DueListPdfService {
  constructor(private readonly db: Db, private readonly appName: string, private readonly tz: string) {}

  async fetchRows(q = '', ageing = ''): Promise<Row[]> {
    const [qSql, params] = dueSearchClause(q);
    let where = "ar.status = 'Open' AND ar.due_amount >= 1" + qSql;
    if (ageing !== '') { where += ` AND (${AGEING_CASE}) = ?`; params.push(ageing); }
    return this.db.query<Row>(
      `SELECT ar.order_id, ar.total_amount, ar.paid_amount, ar.due_amount, ar.due_date,
              DATEDIFF(CURDATE(), ar.due_date) AS days_late,
              c.full_name AS customer_name, c.mobile, c.area, o.short_order_code, o.order_number, os.status_label
       FROM accounts_receivable ar
       JOIN orders o ON o.id = ar.order_id
       JOIN order_statuses os ON os.id = o.status_id
       JOIN customers c ON c.id = ar.customer_id
       WHERE ${where}
       ORDER BY c.full_name, ar.due_date`, params);
  }

  async generate(qIn = '', ageingIn = ''): Promise<{ success: boolean; file_path: string | null; error: string | null }> {
    try {
      const q = qIn.trim(), ageing = ageingIn.trim();
      const rows = await this.fetchRows(q, ageing);
      const b = { name: str(await getSetting(this.db, 'business_name', this.appName || 'Urban Dry Clean')), address: str(await getSetting(this.db, 'address', '')), phone: str(await getSetting(this.db, 'phone', '')) };
      const filter = `${q !== '' ? 'Search: ' + q : ''}${ageing !== '' ? (q !== '' ? '  |  ' : '') + 'Ageing: ' + ageing : ''}`.trim();
      const path = join(tmpdir(), `duelist_${randomBytes(6).toString('hex')}.pdf`);
      await writeFile(path, DueListPdfService.render(rows, b, filter, this.tz).output());
      return { success: true, file_path: path, error: null };
    } catch (e) {
      console.error('DueListPdfService: ' + (e as Error).message);
      return { success: false, file_path: null, error: 'Could not build the PDF.' };
    }
  }

  static render(rows: Row[], b: { name: string; address: string; phone: string }, filter: string, tz: string): MiniFpdf {
    const pdf = new MiniFpdf('L');
    pdf.setAutoPageBreak(false);
    pdf.setTitle('Due List');
    const total = rows.reduce((s, r) => s + (parseFloat(str(r.due_amount)) || 0), 0);
    const customers = new Set(rows.map((r) => `${str(r.customer_name)}|${str(r.mobile)}`)).size;
    // 267mm: #, Order, Customer, Mobile, Area, Status, Total, Paid, Due, Due date, Late
    const cols: [string, number, string][] = [['#', 8, 'R'], ['Order', 20, 'L'], ['Customer', 52, 'L'], ['Mobile', 26, 'L'], ['Area', 34, 'L'], ['Status', 26, 'L'],
      ['Total', 24, 'R'], ['Paid', 24, 'R'], ['Due', 25, 'R'], ['Due date', 16, 'L'], ['Late', 12, 'R']];
    const now = nowParts(tz);
    const sub = `${now.date} - ${rows.length}${rows.length === 1 ? ' order, ' : ' orders, '}${customers}${customers === 1 ? ' customer' : ' customers'}`;
    const footer = () => {
      draw(pdf, LINE); pdf.setLineWidth(0.3); pdf.line(15, 200, 282, 200);
      text(pdf, MUTED); pdf.setFont('Helvetica', '', 7.5);
      pdf.setXY(15, 201.5); pdf.cell(267, 4, `Generated ${now.dateTime}  |  Page ${pdf.pageNo()}`, 0, 'C');
    };
    const pageStart = (): number => {
      pdf.addPage();
      fill(pdf, NAVY); pdf.rect(0, 0, 297, 30, 'F');
      fill(pdf, AQUA); pdf.rect(0, 30, 297, 1.4, 'F');
      pdf.setTextColor(255, 255, 255);
      pdf.setXY(15, 7); pdf.setFont('Helvetica', 'B', 16); pdf.cell(110, 8, cp1252(b.name), 2);
      pdf.setFont('Helvetica', '', 8.5);
      if (b.address !== '') pdf.cell(110, 4.3, cp1252(b.address), 2);
      if (b.phone !== '') pdf.cell(110, 4.3, cp1252('Phone: ' + b.phone), 2);
      pdf.setXY(192, 8); pdf.setFont('Helvetica', 'B', 17); pdf.cell(90, 8, 'DUE LIST', 2, 'R');
      pdf.setFont('Helvetica', '', 9); pdf.cell(90, 5, cp1252(sub), 2, 'R');
      pdf.setFont('Helvetica', 'B', 10); pdf.cell(90, 5, 'Total due: Rs. ' + nf2(total), 2, 'R');
      let y = 36;
      if (filter !== '') { text(pdf, MUTED); pdf.setFont('Helvetica', 'I', 8); pdf.setXY(15, y); pdf.cell(200, 4, cp1252(filter)); y += 5; }
      fill(pdf, NAVY); text(pdf, [255, 255, 255]); pdf.setFont('Helvetica', 'B', 7.5);
      let x = 15;
      for (const [h, w, a] of cols) { pdf.setXY(x, y); pdf.cellB(w, 6.5, ` ${h} `, 0, 0, a, true); x += w; }
      return y + 6.5;
    };
    let y = pageStart();
    if (rows.length === 0) { text(pdf, MUTED); pdf.setFont('Helvetica', 'I', 10); pdf.setXY(15, y + 4); pdf.cell(200, 6, 'No pending dues.'); }
    let n = 0;
    rows.forEach((r, i) => {
      if (y > 192) { footer(); y = pageStart(); n = 0; }
      if (n++ % 2) { fill(pdf, SOFT); pdf.rect(15, y, 267, 6, 'F'); }
      const late = Math.trunc(Number(r.days_late)) || 0;
      const cells = [String(i + 1), str(r.short_order_code) !== '' ? str(r.short_order_code) : str(r.order_number), str(r.customer_name), str(r.mobile), str(r.area), str(r.status_label),
        nf2(parseFloat(str(r.total_amount)) || 0), nf2(parseFloat(str(r.paid_amount)) || 0), nf2(parseFloat(str(r.due_amount)) || 0),
        dShort(r.due_date), late > 0 ? String(late) : '-'];
      let x = 15;
      cols.forEach(([, w, a], k) => {
        const bold = k === 8 || (k === 10 && late > 0);
        pdf.setFont('Helvetica', bold ? 'B' : '', 7.5);
        text(pdf, bold ? RED : INK);
        pdf.setXY(x, y); pdf.cell(w, 6, ` ${clip(pdf, cp1252(cells[k]!), w - 2.5)} `, 0, a); x += w;
      });
      y += 6;
    });
    if (rows.length) {
      if (y > 190) { footer(); y = pageStart(); }
      draw(pdf, NAVY); pdf.setLineWidth(0.4); pdf.line(15, y + 1, 282, y + 1);
      text(pdf, INK); pdf.setFont('Helvetica', 'B', 9);
      pdf.setXY(15, y + 2); pdf.cell(167, 7, `TOTAL DUE (${rows.length} orders)`, 0, 'R');
      text(pdf, RED); pdf.setXY(182, y + 2); pdf.cell(98, 7, 'Rs. ' + nf2(total), 0, 'L');
    }
    footer();
    return pdf;
  }
}
