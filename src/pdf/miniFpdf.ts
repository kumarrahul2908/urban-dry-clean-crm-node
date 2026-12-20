import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { HELVETICA } from './helveticaMetrics.js';

/**
 * Minimal port of the parts of FPDF 1.84 the invoice uses (A4 portrait, mm, core Helvetica family, no auto page
 * break). Page content streams are produced with the same operators/number formatting as FPDF so they can be
 * compared byte-for-byte against the PHP output (test/invoice-pdf.test.ts).
 *
 * Text is a "binary string": one char per cp1252 byte (see cp1252()).
 */
const K = 72 / 25.4;
const f2 = (n: number) => n.toFixed(2);
const f3 = (n: number) => n.toFixed(3);
const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)').replace(/\r/g, '\\r');

/** Same ToUnicode CMap FPDF 1.84 (this app's copy) embeds so text stays searchable/copyable in WinAnsi core fonts. */
const TO_UNICODE = '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo\n<</Registry (Adobe)\n/Ordering (UCS)\n/Supplement 0\n>> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<00> <FF>\nendcodespacerange\n6 beginbfrange\n<00> <7F> <0000>\n<86> <87> <2020>\n<91> <92> <2018>\n<93> <94> <201C>\n<96> <97> <2013>\n<A0> <FF> <00A0>\nendbfrange\n19 beginbfchar\n<80> <20AC>\n<82> <201A>\n<83> <0192>\n<84> <201E>\n<85> <2026>\n<88> <02C6>\n<89> <2030>\n<8A> <0160>\n<8B> <2039>\n<8C> <0152>\n<8E> <017D>\n<95> <2022>\n<98> <02DC>\n<99> <2122>\n<9A> <0161>\n<9B> <203A>\n<9C> <0153>\n<9E> <017E>\n<9F> <0178>\nendbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend';

interface FontRef { key: string; index: number; widths: number[]; baseFont: string }

interface PngInfo { w: number; h: number; cs: 'DeviceGray' | 'DeviceRGB' | 'Indexed'; bpc: number; dp: string; pal: Buffer; trns: number[] | null; data: Buffer }

/** FPDF::_parsepng(): collects IDAT verbatim (no re-compression); alpha PNGs are not needed by this app. */
function parsePng(buf: Buffer, file: string): PngInfo {
  if (buf.subarray(0, 8).toString('latin1') !== '\x89PNG\r\n\x1a\n') throw new Error(`Not a PNG file: ${file}`);
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20), bpc = buf[24]!, ct = buf[25]!;
  if (bpc > 8) throw new Error(`16-bit depth not supported: ${file}`);
  if (ct >= 4) throw new Error(`PNG alpha channel not supported: ${file}`);
  if (buf[28] !== 0) throw new Error(`Interlacing not supported: ${file}`);
  const cs = ct === 0 ? 'DeviceGray' : ct === 2 ? 'DeviceRGB' : 'Indexed';
  const dp = `/Predictor 15 /Colors ${cs === 'DeviceRGB' ? 3 : 1} /BitsPerComponent ${bpc} /Columns ${w}`;
  let pal: Buffer = Buffer.alloc(0), trns: number[] | null = null;
  const idat: Buffer[] = [];
  let pos = 33;
  while (pos + 8 <= buf.length) {
    const n = buf.readUInt32BE(pos); const type = buf.toString('latin1', pos + 4, pos + 8); const body = buf.subarray(pos + 8, pos + 8 + n);
    if (type === 'PLTE') pal = Buffer.from(body);
    else if (type === 'tRNS') {
      if (ct === 0) trns = [body[1]!];
      else if (ct === 2) trns = [body[1]!, body[3]!, body[5]!];
      else { const z = body.indexOf(0); if (z >= 0) trns = [z]; }
    } else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    pos += 12 + n;
  }
  if (cs === 'Indexed' && !pal.length) throw new Error(`Missing palette in ${file}`);
  return { w, h, cs, bpc, dp, pal, trns, data: Buffer.concat(idat) };
}

export class MiniFpdf {
  readonly w: number;
  readonly h: number;
  private readonly mediaBox: string;
  /** orientation 'P' (default, A4 portrait) or 'L' (A4 landscape). */
  constructor(orientation: 'P' | 'L' = 'P') {
    const [pw, ph] = orientation === 'L' ? [841.89, 595.28] : [595.28, 841.89];
    this.w = pw / K; this.h = ph / K;
    this.mediaBox = `[0 0 ${pw} ${ph}]`;
  }
  /** SetAutoPageBreak(): this subset never breaks automatically; callers add pages themselves, so this is a no-op kept for call parity. */
  setAutoPageBreak(_auto: boolean, _margin = 0) { /* no-op */ }
  private lMargin = 15;
  private tMargin = 15;
  private rMargin = 15;
  private readonly cMargin = 28.35 / K / 10;
  private x = 15;
  private y = 15;
  private lineWidth = 0.567 / K;
  private drawColor = '0 G';
  private fillColor = '0 g';
  private textColor = '0 g';
  private colorFlag = false;
  private family = '';
  private style = '';
  private sizePt = 12;
  private fontSize = 12 / K;
  private current: FontRef | null = null;
  private readonly fonts = new Map<string, FontRef>();
  private readonly pages: string[] = [];
  private readonly images = new Map<string, PngInfo & { i: number }>();
  private title = '';
  private author = '';

  /** SetMargins(): left/top/right (FPDF also resets x/y only on the next AddPage, like the original). */
  setMargins(left: number, top: number, right: number | null = null) {
    this.lMargin = left; this.tMargin = top; this.rMargin = right ?? left;
    if (this.pages.length && this.x < left) this.x = left;
  }
  getX() { return this.x; }
  getY() { return this.y; }
  setX(x: number) { this.x = x >= 0 ? x : this.w + x; }
  setTitle(t: string) { this.title = t; }
  /** PageNo(): number of the current (last added) page. */
  pageNo() { return this.pages.length; }
  setAuthor(a: string) { this.author = a; }

  // ---- state ---------------------------------------------------------------------------------
  private out(s: string) {
    if (this.pages.length === 0) throw new Error('No page has been added yet');
    this.pages[this.pages.length - 1] += s + '\n';
  }

  addPage() {
    const [family, style, size, lw, dc, fc, tc, cf] = [this.family, this.style, this.sizePt, this.lineWidth, this.drawColor, this.fillColor, this.textColor, this.colorFlag];
    this.pages.push('');
    this.x = this.lMargin;
    this.y = this.tMargin;
    this.family = '';
    this.out('2 J');
    this.lineWidth = lw;
    this.out(`${f2(lw * K)} w`);
    if (family) this.setFont(family, style, size);
    this.drawColor = dc;
    if (dc !== '0 G') this.out(dc);
    this.fillColor = fc;
    if (fc !== '0 g') this.out(fc);
    this.textColor = tc;
    this.colorFlag = cf;
  }

  private static color(op: 'G' | 'g' | 'RG' | 'rg', r: number, g: number, b: number) {
    return r === 0 && g === 0 && b === 0 ? `${f3(r / 255)} ${op === 'RG' ? 'G' : op === 'rg' ? 'g' : op}` : `${f3(r / 255)} ${f3(g / 255)} ${f3(b / 255)} ${op === 'G' ? 'RG' : op === 'g' ? 'rg' : op}`;
  }
  setDrawColor(r: number, g: number, b: number) { this.drawColor = MiniFpdf.color('G', r, g, b); if (this.pages.length) this.out(this.drawColor); }
  setFillColor(r: number, g: number, b: number) { this.fillColor = MiniFpdf.color('g', r, g, b); this.colorFlag = this.fillColor !== this.textColor; if (this.pages.length) this.out(this.fillColor); }
  setTextColor(r: number, g: number, b: number) { this.textColor = MiniFpdf.color('g', r, g, b); this.colorFlag = this.fillColor !== this.textColor; }
  setLineWidth(w: number) { this.lineWidth = w; if (this.pages.length) this.out(`${f2(w * K)} w`); }

  setFont(family: string, style = '', size = 0) {
    family = family.toLowerCase() === 'arial' ? 'helvetica' : family.toLowerCase();
    if (family !== 'helvetica') throw new Error(`Undefined font: ${family}`);
    style = style.toUpperCase().replace('U', '');
    if (style === 'IB') style = 'BI';
    if (size === 0) size = this.sizePt;
    if (this.family === family && this.style === style && this.sizePt === size) return;
    const key = family + style;
    let font = this.fonts.get(key);
    if (!font) {
      const m = HELVETICA[style === '' ? 'R' : style];
      if (!m) throw new Error(`Undefined font style: ${style}`);
      font = { key, index: this.fonts.size + 1, widths: m.w, baseFont: m.name };
      this.fonts.set(key, font);
    }
    this.family = family;
    this.style = style;
    this.sizePt = size;
    this.fontSize = size / K;
    this.current = font;
    if (this.pages.length) this.out(`BT /F${font.index} ${f2(size)} Tf ET`);
  }

  getStringWidth(s: string): number {
    const cw = this.requireFont().widths;
    let w = 0;
    for (let i = 0; i < s.length; i++) w += cw[s.charCodeAt(i) & 0xff]!;
    return (w * this.fontSize) / 1000;
  }
  private requireFont() { if (!this.current) throw new Error('No font has been set'); return this.current; }

  // ---- drawing -------------------------------------------------------------------------------
  line(x1: number, y1: number, x2: number, y2: number) {
    this.out(`${f2(x1 * K)} ${f2((this.h - y1) * K)} m ${f2(x2 * K)} ${f2((this.h - y2) * K)} l S`);
  }
  rect(x: number, y: number, w: number, h: number, style = '') {
    const op = style === 'F' ? 'f' : style === 'FD' || style === 'DF' ? 'B' : 'S';
    this.out(`${f2(x * K)} ${f2((this.h - y) * K)} ${f2(w * K)} ${f2(-h * K)} re ${op}`);
  }
  setXY(x: number, y: number) { this.x = x; this.y = y; }
  ln(h?: number) { this.x = this.lMargin; this.y += h ?? this.lastH; }
  private lastH = 0;

  /** FPDF Cell() without auto page break (every PDF in this app calls SetAutoPageBreak(false)). Border: 0 | 1 | 'LTRB' subset; fill: draw background. */
  cellB(w: number, h = 0, txt = '', border: number | string = 0, ln = 0, align = '', fill = false) {
    const k = K;
    if (w === 0) w = this.w - this.rMargin - this.x;
    let s = '';
    if (fill || border === 1) {
      const op = fill ? (border === 1 ? 'B' : 'f') : 'S';
      s = `${f2(this.x * k)} ${f2((this.h - this.y) * k)} ${f2(w * k)} ${f2(-h * k)} re ${op} `;
    }
    if (typeof border === 'string') {
      const { x, y } = this;
      if (border.includes('L')) s += `${f2(x * k)} ${f2((this.h - y) * k)} m ${f2(x * k)} ${f2((this.h - (y + h)) * k)} l S `;
      if (border.includes('T')) s += `${f2(x * k)} ${f2((this.h - y) * k)} m ${f2((x + w) * k)} ${f2((this.h - y) * k)} l S `;
      if (border.includes('R')) s += `${f2((x + w) * k)} ${f2((this.h - y) * k)} m ${f2((x + w) * k)} ${f2((this.h - (y + h)) * k)} l S `;
      if (border.includes('B')) s += `${f2(x * k)} ${f2((this.h - (y + h)) * k)} m ${f2((x + w) * k)} ${f2((this.h - (y + h)) * k)} l S `;
    }
    if (txt !== '') {
      this.requireFont();
      const dx = align === 'R' ? w - this.cMargin - this.getStringWidth(txt) : align === 'C' ? (w - this.getStringWidth(txt)) / 2 : this.cMargin;
      if (this.colorFlag) s += `q ${this.textColor} `;
      s += `BT ${f2((this.x + dx) * k)} ${f2((this.h - (this.y + 0.5 * h + 0.3 * this.fontSize)) * k)} Td (${esc(txt)}) Tj ET`;
      if (this.colorFlag) s += ' Q';
    }
    if (s) this.out(s);
    this.lastH = h;
    if (ln > 0) {
      this.y += h;
      if (ln === 1) this.x = this.lMargin;
    } else this.x += w;
  }

  /** Borderless, unfilled Cell(): ln 0 right, 1 next line, 2 below. */
  cell(w: number, h = 0, txt = '', ln = 0, align = '') { this.cellB(w, h, txt, 0, ln, align, false); }

  private ws = 0;

  /** MultiCell() without borders/fill. align 'L' (default here) or 'J' (FPDF's own default: word spacing via Tw on wrapped lines). */
  multiCell(w: number, h: number, txt: string, align: 'L' | 'J' = 'L') {
    const cw = this.requireFont().widths;
    if (w === 0) w = this.w - this.rMargin - this.x;
    const wmax = ((w - 2 * this.cMargin) * 1000) / this.fontSize;
    const s = txt.replace(/\r/g, '');
    let nb = s.length;
    if (nb > 0 && s[nb - 1] === '\n') nb--;
    let sep = -1, i = 0, j = 0, l = 0, ls = 0, ns = 0;
    const resetWs = () => { if (this.ws > 0) { this.ws = 0; this.out('0 Tw'); } };
    while (i < nb) {
      const c = s[i]!;
      if (c === '\n') {
        resetWs();
        this.cell(w, h, s.slice(j, i), 2, align);
        i++; sep = -1; j = i; l = 0; ns = 0;
        continue;
      }
      if (c === ' ') { sep = i; ls = l; ns++; }
      l += cw[c.charCodeAt(0) & 0xff]!;
      if (l > wmax) {
        if (sep === -1) {
          if (i === j) i++;
          resetWs();
          this.cell(w, h, s.slice(j, i), 2, align);
        } else {
          if (align === 'J') {
            this.ws = ns > 1 ? ((wmax - ls) / 1000 * this.fontSize) / (ns - 1) : 0;
            this.out(`${f3(this.ws * K)} Tw`);
          }
          this.cell(w, h, s.slice(j, sep), 2, align);
          i = sep + 1;
        }
        sep = -1; j = i; l = 0; ns = 0;
      } else i++;
    }
    resetWs();
    this.cell(w, h, s.slice(j, i), 2, align);
    this.x = this.lMargin;
  }

  /** Image(): PNG only (gray / RGB / palette, no alpha, 8-bit, non-interlaced) - what FPDF embeds without re-encoding. */
  image(file: string, x: number | null, y: number | null, w = 0, h = 0) {
    let info = this.images.get(file);
    if (!info) {
      info = { ...parsePng(readFileSync(file), file), i: this.images.size + 1 };
      this.images.set(file, info);
    }
    if (w === 0 && h === 0) { w = -96; h = -96; }
    if (w < 0) w = (-info.w * 72) / w / K;
    if (h < 0) h = (-info.h * 72) / h / K;
    if (w === 0) w = (h * info.w) / info.h;
    if (h === 0) h = (w * info.h) / info.w;
    if (y === null) { y = this.y; this.y += h; }
    if (x === null) x = this.x;
    this.out(`q ${f2(w * K)} 0 0 ${f2(h * K)} ${f2(x * K)} ${f2((this.h - (y + h)) * K)} cm /I${info.i} Do Q`);
  }

  /** Page content streams as FPDF writes them (before compression). */
  contentStreams(): string[] { return [...this.pages]; }

  output(): Buffer {
    const parts: Buffer[] = [];
    let len = 0;
    const offsets: number[] = [];
    const put = (b: Buffer | string) => { const buf = typeof b === 'string' ? Buffer.from(b, 'latin1') : b; parts.push(buf); len += buf.length; };
    const newObj = (n: number) => { offsets[n] = len; put(`${n} 0 obj\n`); };
    const fonts = [...this.fonts.values()];
    const nPages = this.pages.length;
    // objects: 1 pages, 2.. (page, content) pairs, then fonts, resources, info, catalog
    const pageObj = (i: number) => 3 + 2 * i;
    const fontObj = (i: number) => 3 + 2 * nPages + i;
    const cmapObj = 3 + 2 * nPages + fonts.length;
    const imgs = [...this.images.values()];
    // each image takes 1 object, +1 for an Indexed palette (written right after it)
    const imgObj: number[] = [];
    let nextObj = cmapObj + 1;
    for (const im of imgs) { imgObj.push(nextObj); nextObj += im.cs === 'Indexed' ? 2 : 1; }
    const resObj = nextObj;
    const infoObj = resObj + 1;
    const catObj = resObj + 2;

    put('%PDF-1.3\n');
    newObj(1);
    put(`<</Type /Pages\n/Kids [${this.pages.map((_, i) => `${pageObj(i)} 0 R`).join(' ')}]\n/Count ${nPages}\n/MediaBox ${this.mediaBox}\n>>\nendobj\n`);
    this.pages.forEach((content, i) => {
      newObj(pageObj(i));
      put(`<</Type /Page\n/Parent 1 0 R\n/Resources ${resObj} 0 R\n/Contents ${pageObj(i) + 1} 0 R>>\nendobj\n`);
      newObj(pageObj(i) + 1);
      const data = deflateSync(Buffer.from(content, 'latin1'));
      put(`<</Filter /FlateDecode /Length ${data.length}>>\nstream\n`);
      put(data);
      put('\nendstream\nendobj\n');
    });
    fonts.forEach((f, i) => {
      newObj(fontObj(i));
      put(`<</Type /Font\n/BaseFont /${f.baseFont}\n/Subtype /Type1\n/Encoding /WinAnsiEncoding\n/ToUnicode ${cmapObj} 0 R\n>>\nendobj\n`);
    });
    newObj(cmapObj);
    const cm = deflateSync(Buffer.from(TO_UNICODE, 'latin1'));
    put(`<</Filter /FlateDecode /Length ${cm.length}>>\nstream\n`);
    put(cm);
    put('\nendstream\nendobj\n');
    imgs.forEach((im, i) => {
      newObj(imgObj[i]!);
      let head = `<</Type /XObject\n/Subtype /Image\n/Width ${im.w}\n/Height ${im.h}\n`;
      head += im.cs === 'Indexed' ? `/ColorSpace [/Indexed /DeviceRGB ${im.pal.length / 3 - 1} ${imgObj[i]! + 1} 0 R]\n` : `/ColorSpace /${im.cs}\n`;
      head += `/BitsPerComponent ${im.bpc}\n/Filter /FlateDecode\n/DecodeParms <<${im.dp}>>\n`;
      if (im.trns) head += `/Mask [${im.trns.map((t) => `${t} ${t} `).join('')}]\n`;
      put(`${head}/Length ${im.data.length}>>\nstream\n`);
      put(im.data);
      put('\nendstream\nendobj\n');
      if (im.cs === 'Indexed') {
        newObj(imgObj[i]! + 1);
        put(`<</Length ${im.pal.length}>>\nstream\n`);
        put(im.pal);
        put('\nendstream\nendobj\n');
      }
    });
    newObj(resObj);
    put(`<</ProcSet [/PDF /Text${imgs.length ? ' /ImageB /ImageC /ImageI' : ''}]\n/Font <<${fonts.map((f, i) => `\n/F${f.index} ${fontObj(i)} 0 R`).join('')}\n>>\n/XObject <<${imgs.map((im, i) => `\n/I${im.i} ${imgObj[i]} 0 R`).join('')}\n>>\n>>\nendobj\n`);
    newObj(infoObj);
    const text = (v: string) => (/^[\x00-\x7f]*$/.test(v) ? `(${esc(v)})` : `(${esc(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(v, 'utf16le').swap16()]).toString('latin1'))})`);
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    put(`<</Producer ${text('FPDF 1.84')}\n/Title ${text(this.title)}\n/Author ${text(this.author)}\n/CreationDate ${text(`D:${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`)}\n>>\nendobj\n`);
    newObj(catObj);
    put(`<</Type /Catalog\n/Pages 1 0 R\n/OpenAction [3 0 R /Fit]\n/PageLayout /OneColumn\n>>\nendobj\n`);
    const xref = len;
    put(`xref\n0 ${catObj + 1}\n0000000000 65535 f \n`);
    for (let n = 1; n <= catObj; n++) put(`${String(offsets[n]).padStart(10, '0')} 00000 n \n`);
    put(`trailer\n<</Size ${catObj + 1}\n/Root ${catObj} 0 R\n/Info ${infoObj} 0 R\n>>\nstartxref\n${xref}\n%%EOF\n`);
    return Buffer.concat(parts);
  }
}
