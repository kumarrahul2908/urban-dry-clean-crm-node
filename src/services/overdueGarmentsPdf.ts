import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Db } from '../db/pool.js';
import { phpEmpty } from '../lib/php.js';
import { cp1252 } from '../pdf/cp1252.js';
import { MiniFpdf } from '../pdf/miniFpdf.js';
import { dashboardDrill } from './dashboardDrill.js';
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
const flt = (v: unknown) => { const n = parseFloat(str(v)); return Number.isFinite(n) ? n : 0; };
/** rtrim(rtrim(number_format($f, 2), '0'), '.') */
const num = (v: number) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).replace(/0+$/, '').replace(/\.$/, '');
const fill = (p: MiniFpdf, c: RGB) => p.setFillColor(c[0], c[1], c[2]);
const draw = (p: MiniFpdf, c: RGB) => p.setDrawColor(c[0], c[1], c[2]);
const text = (p: MiniFpdf, c: RGB) => p.setTextColor(c[0], c[1], c[2]);
const ascii = (t: string) => cp1252(t);

function dateLabel(v: unknown, short = false): string {
  if (phpEmpty(v)) return '-';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(str(v));
  if (!m) return str(v);
  return short ? `${m[3]} ${MON[Number(m[2]) - 1]}` : `${m[3]} ${MON[Number(m[2]) - 1]} ${m[1]}`;
}
/** date('d M Y, h:i A') in the app time zone. */
function nowLabel(tz: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.day} ${p.month} ${p.year}, ${p.hour}:${p.minute} ${String(p.dayPeriod).toUpperCase()}`;
}
function clip(pdf: MiniFpdf, t: string, width: number): string {
  let s = ascii(t);
  if (pdf.getStringWidth(s) <= width) return s;
  while (s !== '' && pdf.getStringWidth(s + '...') > width) s = s.slice(0, -1);
  return s + '...';
}

interface Business { name: string; address: string; phone: string }
export interface OverduePdfResult { success: boolean; file_path: string | null; error: string | null }

/**
 * Port of includes/OverdueGarmentsPdfService.php: 'summary' (totals, by garment/lateness/status/customer) or 'details' (one row per
 * garment line, landscape). Uses dashboardDrill.overdueDetailRows(), the SAME overdue definition as the dashboard tile.
 */
export async function generateOverduePdf(db: Db, mode: string, allowed: number[] | null, today: string, appName: string, tz: string): Promise<OverduePdfResult> {
  if (mode !== 'summary' && mode !== 'details') return { success: false, file_path: null, error: 'Unknown mode.' };
  try {
    const rows = await dashboardDrill.overdueDetailRows(db, allowed, today);
    const b: Business = { name: str(await getSetting(db, 'business_name', appName || 'Urban Dry Clean')), address: str(await getSetting(db, 'address', '')), phone: str(await getSetting(db, 'phone', '')) };
    const path = join(tmpdir(), `overdue_${mode}_${randomBytes(6).toString('hex')}.pdf`);
    const pdf = mode === 'summary' ? summary(rows, b, today, tz) : details(rows, b, today, tz);
    await writeFile(path, pdf.output());
    return { success: true, file_path: path, error: null };
  } catch (e) {
    console.error('OverdueGarmentsPdfService: ' + (e as Error).message);
    return { success: false, file_path: null, error: 'Could not build the PDF.' };
  }
}

function band(pdf: MiniFpdf, w: number, b: Business, title: string, sub: string) {
  fill(pdf, NAVY); pdf.rect(0, 0, w, 30, 'F');
  fill(pdf, AQUA); pdf.rect(0, 30, w, 1.4, 'F');
  pdf.setTextColor(255, 255, 255);
  pdf.setXY(15, 7); pdf.setFont('Helvetica', 'B', 16); pdf.cell(110, 8, ascii(b.name), 2);
  pdf.setFont('Helvetica', '', 8.5);
  if (b.address !== '') pdf.cell(110, 4.3, ascii(b.address), 2);
  if (b.phone !== '') pdf.cell(110, 4.3, ascii('Phone: ' + b.phone), 2);
  pdf.setXY(w - 105, 8); pdf.setFont('Helvetica', 'B', 17); pdf.cell(90, 8, title, 2, 'R');
  pdf.setFont('Helvetica', '', 9); pdf.cell(90, 5, ascii(sub), 2, 'R');
}

function footer(pdf: MiniFpdf, kind: string, tz: string, w = 210, h = 290, count: number | null = null) {
  text(pdf, MUTED); pdf.setFont('Helvetica', '', 7.5);
  pdf.setXY(15, h - 8);
  pdf.cell(w - 30, 4, `Overdue Garments - ${kind}${count !== null ? ` - ${count} garment line(s)` : ''} - generated ${nowLabel(tz)}`, 0, 'L');
}

/** Draws a titled table; returns the y below it. Handles page breaks. */
function table(pdf: MiniFpdf, yIn: number, title: string, heads: string[], widths: number[], align: string[], rows: string[][]): number {
  let y = yIn;
  if (y > 250) { pdf.addPage(); y = 15; }
  text(pdf, NAVY); pdf.setFont('Helvetica', 'B', 10.5); pdf.setXY(15, y); pdf.cell(180, 6, ascii(title)); y += 7;
  const head = () => {
    fill(pdf, NAVY); text(pdf, [255, 255, 255]); pdf.setFont('Helvetica', 'B', 8.5);
    let x = 15; heads.forEach((h, i) => { pdf.setXY(x, y); pdf.cellB(widths[i]!, 6.5, ' ' + h, 0, 0, align[i]!, true); x += widths[i]!; });
    y += 6.5;
  };
  head();
  if (!rows.length) { text(pdf, MUTED); pdf.setFont('Helvetica', 'I', 9); pdf.setXY(15, y + 1); pdf.cell(180, 6, 'None'); return y + 10; }
  let n = 0;
  const total = widths.reduce((a, c) => a + c, 0);
  for (const r of rows) {
    if (y > 275) { pdf.addPage(); y = 15; head(); }
    if (n++ % 2) { fill(pdf, SOFT); pdf.rect(15, y, total, 6, 'F'); }
    text(pdf, INK); pdf.setFont('Helvetica', '', 8.5);
    let x = 15; r.forEach((cell, i) => { pdf.setXY(x, y); pdf.cell(widths[i]!, 6, ' ' + clip(pdf, cell, widths[i]! - 3) + ' ', 0, align[i]!); x += widths[i]!; });
    y += 6;
  }
  return y + 7;
}

function summary(rows: Row[], b: Business, today: string, tz: string): MiniFpdf {
  const pdf = new MiniFpdf('P');
  pdf.setAutoPageBreak(true, 15);
  pdf.setTitle('Overdue Garments - Summary');
  pdf.addPage();
  band(pdf, 210, b, 'OVERDUE GARMENTS', 'Summary - as of ' + dateLabel(today));

  const orders = new Set(rows.map((r) => String(r.order_id))).size;
  const customers = new Set(rows.map((r) => String(r.customer_id))).size;
  let pieces = 0, maxLate = 0;
  for (const r of rows) { pieces += flt(r.quantity); maxLate = Math.max(maxLate, Math.trunc(flt(r.days_overdue))); }

  let y = 42; const boxW = 43.5; let x = 15;
  for (const [l, v] of [['Garment lines', String(rows.length)], ['Pieces', num(pieces)], ['Orders', String(orders)], ['Customers', String(customers)]] as [string, string][]) {
    fill(pdf, SOFT); draw(pdf, LINE);
    pdf.rect(x, y, boxW, 18, 'DF');
    text(pdf, MUTED); pdf.setFont('Helvetica', '', 8); pdf.setXY(x + 3, y + 3); pdf.cell(boxW - 6, 4, l);
    text(pdf, INK); pdf.setFont('Helvetica', 'B', 15); pdf.setXY(x + 3, y + 8); pdf.cell(boxW - 6, 8, v);
    x += boxW + 2.5;
  }
  y += 24;
  text(pdf, RED); pdf.setFont('Helvetica', 'B', 9); pdf.setXY(15, y);
  pdf.cell(180, 5, rows.length ? `Most overdue: ${maxLate} day(s) late` : 'Nothing is overdue.');
  y += 9;

  // by garment type
  const by = new Map<string, { lines: number; pieces: number; orders: Set<string>; max: number }>();
  for (const r of rows) {
    const k = str(r.garment_name);
    const d = by.get(k) ?? { lines: 0, pieces: 0, orders: new Set<string>(), max: 0 };
    by.set(k, d);
    d.lines++; d.pieces += flt(r.quantity); d.orders.add(String(r.order_id)); d.max = Math.max(d.max, Math.trunc(flt(r.days_overdue)));
  }
  let tbl = [...by.entries()].sort((a, c) => c[1].pieces - a[1].pieces).map(([name, d]) => [name, num(d.pieces), String(d.orders.size), d.max + ' d']);
  y = table(pdf, y, 'By garment type', ['Garment', 'Pieces', 'Orders', 'Max late'], [95, 25, 25, 35], ['L', 'R', 'R', 'R'], tbl);

  // by lateness
  const buckets: [string, number, number][] = [['1-3 days', 1, 3], ['4-7 days', 4, 7], ['8-15 days', 8, 15], ['16+ days', 16, 99999]];
  tbl = buckets.map(([lab, lo, hi]) => {
    let lines = 0, pc = 0; const ord = new Set<string>();
    for (const r of rows) { const d = Math.trunc(flt(r.days_overdue)); if (d >= lo && d <= hi) { lines++; pc += flt(r.quantity); ord.add(String(r.order_id)); } }
    return [lab, String(lines), num(pc), String(ord.size)];
  });
  y = table(pdf, y, 'By how late', ['Late by', 'Garment lines', 'Pieces', 'Orders'], [95, 30, 25, 30], ['L', 'R', 'R', 'R'], tbl);

  // by status (arsort on [lines, pieces])
  const st = new Map<string, [number, number]>();
  for (const r of rows) { const k = str(r.item_status); const v = st.get(k) ?? [0, 0]; st.set(k, v); v[0]++; v[1] += flt(r.quantity); }
  tbl = [...st.entries()].sort((a, c) => c[1][0] - a[1][0] || c[1][1] - a[1][1]).map(([name, [n, p]]) => [name, String(n), num(p)]);
  y = table(pdf, y, 'Where they are stuck (garment status)', ['Status', 'Garment lines', 'Pieces'], [95, 40, 45], ['L', 'R', 'R'], tbl);

  // top customers
  const cu = new Map<string, { name: string; mobile: string; lines: number; max: number }>();
  for (const r of rows) {
    const k = String(r.customer_id);
    const d = cu.get(k) ?? { name: str(r.customer_name), mobile: str(r.mobile), lines: 0, max: 0 };
    cu.set(k, d);
    d.lines++; d.max = Math.max(d.max, Math.trunc(flt(r.days_overdue)));
  }
  tbl = [...cu.values()].sort((a, c) => c.lines - a.lines || c.max - a.max).slice(0, 15).map((d) => [d.name, d.mobile, String(d.lines), d.max + ' d']);
  table(pdf, y, 'Customers with the most overdue garments (top 15)', ['Customer', 'Mobile', 'Lines', 'Max late'], [70, 40, 30, 40], ['L', 'L', 'R', 'R'], tbl);

  pdf.setAutoPageBreak(false);
  footer(pdf, 'Summary', tz);
  return pdf;
}

function details(rows: Row[], b: Business, today: string, tz: string): MiniFpdf {
  const pdf = new MiniFpdf('L');
  pdf.setAutoPageBreak(false);
  pdf.setTitle('Overdue Garments - Details');
  const cols: [string, number, string][] = [['Order', 17, 'L'], ['Customer', 30, 'L'], ['Mobile', 22, 'L'], ['Garment', 38, 'L'], ['Service', 24, 'L'], ['Qty', 10, 'R'],
    ['Brand / Colour', 26, 'L'], ['Remarks / Notes', 30, 'L'], ['Tag', 30, 'L'], ['Status', 16, 'L'], ['Due', 16, 'L'], ['Late', 8, 'R']];
  const pageStart = (): number => {
    pdf.addPage();
    band(pdf, 297, b, 'OVERDUE GARMENTS', 'Details - as of ' + dateLabel(today));
    const y = 40;
    fill(pdf, NAVY); text(pdf, [255, 255, 255]); pdf.setFont('Helvetica', 'B', 7.5);
    let x = 15; for (const [h, w, a] of cols) { pdf.setXY(x, y); pdf.cellB(w, 6.5, ' ' + h, 0, 0, a, true); x += w; }
    return y + 6.5;
  };
  let y = pageStart();
  if (!rows.length) { text(pdf, MUTED); pdf.setFont('Helvetica', 'I', 10); pdf.setXY(15, y + 4); pdf.cell(200, 6, 'Nothing is overdue.'); }
  let n = 0;
  const truthy = (xs: string[]) => xs.filter((x) => x !== '' && x !== '0');
  for (const r of rows) {
    const remarks = truthy([str(r.remarks), str(r.inspection_notes)]).join(' | ').trim();
    const cells = [
      str(r.order_number), str(r.customer_name), str(r.mobile), str(r.garment_name), str(r.service_name), num(flt(r.quantity)),
      truthy([str(r.brand_name), str(r.color_name)]).join(' / ').trim(),
      remarks, str(r.tags), str(r.item_status), dateLabel(r.due_date, true), str(r.days_overdue),
    ];
    if (y > 192) { y = pageStart(); n = 0; }
    if (n++ % 2) { fill(pdf, SOFT); pdf.rect(15, y, 267, 6, 'F'); }
    pdf.setFont('Helvetica', '', 7.5);
    let x = 15;
    cols.forEach(([, w, a], i) => {
      text(pdf, i === 11 ? RED : INK);
      if (i === 11) pdf.setFont('Helvetica', 'B', 7.5);
      pdf.setXY(x, y); pdf.cell(w, 6, ' ' + clip(pdf, cells[i]!, w - 2.5), 0, a); x += w;
    });
    y += 6;
  }
  footer(pdf, 'Details', tz, 297, 205, rows.length);
  return pdf;
}
