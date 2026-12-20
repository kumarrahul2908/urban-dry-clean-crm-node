import type { FastifyInstance } from 'fastify';
import { paymentScreenshots } from '../../services/paymentScreenshotService.js';
import { WebRedirect, WebText, webPage } from '../context.js';
import { wallDate } from '../format.js';
import { html } from '../html.js';
import { layout } from '../layout.js';

type Row = Record<string, any>;
const dt = (v: unknown) => wallDate('d M, h:i A', v);

/** Port of modules/payment_screenshots/index.php. */
export function registerPaymentScreenshotPages(app: FastifyInstance) {
  const { db } = app.services;

  webPage(app, '/modules/payment_screenshots/index', { auth: 'billing.view' }, async (ctx, req) => {
    if (req.method === 'POST') {
      if (!ctx.csrfValid()) return new WebText('Invalid or expired security token (CSRF). Please refresh the page and try again.', 419);
      const b = (req.body ?? {}) as Row;
      const id = parseInt(String(b.message_id ?? '0'), 10) || 0;
      const act = String(b.action ?? '');
      const map: Record<string, string> = { recorded: 'recorded', dismiss: 'dismissed', reopen: 'new' };
      if (id && Object.hasOwn(map, act)) {
        const raw = String(b.amount ?? '');
        const amt = raw !== '' && /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/.test(raw) ? parseFloat(raw) : null;
        await paymentScreenshots.setStatus(db, id, map[act]!, ctx.data.user_id ? Number(ctx.data.user_id) : null, amt, String(b.note ?? ''));
        ctx.flashSet('success', 'Update ho gaya.');
      }
      const due = b.due ? '&due=1' : '';
      return new WebRedirect('modules/payment_screenshots/index.php?tab=' + encodeURIComponent(String(b.tab ?? 'new')) + due);
    }
    const q = req.query as Row;
    let tab = String(q.tab ?? 'new');
    if (!['new', 'recorded', 'dismissed', 'all'].includes(tab)) tab = 'new';
    const onlyDue = !!q.due && q.due !== '0';
    const items = await paymentScreenshots.listItems(db, tab, onlyDue);
    const money = await ctx.loadMoney();
    const u = (p: string) => ctx.baseUrl(p);
    const tabs: [string, string][] = [['new', 'Naye'], ['recorded', 'Payment record hui'], ['dismissed', 'Payment nahi'], ['all', 'Sab']];
    return layout(ctx, { title: 'Payment Screenshots' }, html`
<div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-3">
  <h4 class="mb-0">Payment Screenshots <small class="text-muted fs-6">— customer ne WhatsApp par jo image bheji (payment record aap khud karte ho)</small></h4>
  <div class="d-flex gap-2 flex-wrap">
    <div class="btn-group btn-group-sm">
      ${tabs.map(([k, lab]) => html`<a class="btn btn-outline-primary ${tab === k ? 'active' : ''}" href="?tab=${k}${onlyDue ? '&due=1' : ''}">${lab}</a>`)}
    </div>
    <a class="btn btn-sm ${onlyDue ? 'btn-danger' : 'btn-outline-danger'}" href="?tab=${tab}${onlyDue ? '' : '&due=1'}">Sirf due wale</a>
  </div>
</div>
${!items.length ? html`<div class="alert alert-light border">Is tab me koi image nahi hai.</div>` : ''}
<div class="row g-3">
${items.map((it) => html`
  <div class="col-md-6 col-xl-4"><div class="card h-100"><div class="card-body">
    <div class="d-flex justify-content-between">
      <div>
        <div class="fw-semibold">${it.customer_name ? html`${it.customer_name}` : html`<span class="text-muted">Unknown number</span>`}</div>
        <div class="small text-muted">${it.phone_number} &middot; ${dt(it.created_at)}</div>
      </div>
      ${it.status === 'recorded' ? html`<span class="badge bg-success align-self-start">Record hui</span>`
        : it.status === 'dismissed' ? html`<span class="badge bg-secondary align-self-start">Payment nahi</span>`
        : it.total_due > 0 ? html`<span class="badge bg-danger align-self-start">Due ${money(it.total_due)}</span>` : ''}
    </div>
    ${it.message_type === 'image'
      ? html`<a href="${u('modules/whatsapp/media.php?id=' + it.message_id)}" target="_blank"><img src="${u('modules/whatsapp/media.php?id=' + it.message_id)}" alt="screenshot" loading="lazy" style="width:100%;max-height:320px;object-fit:contain;background:#f1f3f5;border-radius:8px;margin-top:8px;"></a>`
      : html`<a class="btn btn-sm btn-outline-secondary mt-2" target="_blank" href="${u('modules/whatsapp/media.php?id=' + it.message_id)}">Document kholo</a>`}
    ${it.caption ? html`<div class="small mt-2">${it.caption}</div>` : ''}
    ${it.dues.length ? html`
      <div class="small mt-2"><strong>Due orders:</strong>
        ${it.dues.map((d: Row) => html`<a class="badge bg-light text-dark border text-decoration-none" href="${u('modules/orders/view.php?id=' + d.order_id)}">${d.order_number} &middot; ${money(d.due_amount)}</a>`)}
      </div>` : ''}
    ${it.status === 'recorded' ? html`
      <div class="small text-success mt-2">${it.handled_by_name ?? ''} ne ${dt(it.handled_at)} par record kiya${it.amount !== null ? html` — ${money(it.amount)}` : ''}${it.note ? html` (${it.note})` : ''}</div>` : ''}
    <form method="post" class="d-flex gap-2 flex-wrap mt-3">
      ${ctx.csrfField()}
      <input type="hidden" name="message_id" value="${it.message_id}"><input type="hidden" name="tab" value="${tab}">${onlyDue ? html`<input type="hidden" name="due" value="1">` : ''}
      ${it.status === 'new' ? html`
        <input type="number" step="1" min="0" name="amount" class="form-control form-control-sm" style="width:110px" placeholder="Amount ₹">
        <button class="btn btn-sm btn-success" name="action" value="recorded">Payment record ho gayi</button>
        <button class="btn btn-sm btn-outline-secondary" name="action" value="dismiss">Payment nahi hai</button>`
        : html`<button class="btn btn-sm btn-outline-primary" name="action" value="reopen">Wapas naye me</button>`}
    </form>
  </div></div></div>`)}
</div>`);
  });
}
