import type { FastifyInstance } from 'fastify';
import { leadService } from '../../services/leadService.js';
import { WebRedirect, WebText, webPage } from '../context.js';
import { html } from '../html.js';
import { layout } from '../layout.js';

type Row = Record<string, any>;
const LABELS: Record<string, string> = {
  call: 'Call', missed_call: 'Missed call', whatsapp_call: 'WhatsApp call', whatsapp_missed_call: 'WhatsApp missed call', whatsapp_message: 'WhatsApp message',
};
const STATUS_CLS: Record<string, string> = { new: 'warning text-dark', contacted: 'primary', converted: 'success', dismissed: 'secondary' };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Port of modules/leads/index.php: numbers that called / WhatsApped us but are not a customer. */
export function registerLeadPages(app: FastifyInstance) {
  const { db } = app.services;

  webPage(app, '/modules/leads/index', { auth: 'customers.view' }, async (ctx, req) => {
    if (req.method === 'POST') {
      if (!ctx.csrfValid()) return new WebText('Invalid or expired security token (CSRF). Please refresh the page and try again.', 419);
      const b = (req.body ?? {}) as Row;
      const id = parseInt(String(b.lead_id ?? '0'), 10) || 0;
      const map: Record<string, string> = { contacted: 'contacted', dismiss: 'dismissed', reopen: 'new' };
      const act = String(b.action ?? '');
      if (id && Object.hasOwn(map, act)) {
        await leadService.setStatus(db, id, map[act]!);
        ctx.flashSet('success', 'Lead update ho gayi.');
      }
      return new WebRedirect('modules/leads/index.php?tab=' + encodeURIComponent(String(b.tab ?? 'open')));
    }
    let tab = String((req.query as Row).tab ?? 'open');
    if (!['open', 'converted', 'dismissed', 'all'].includes(tab)) tab = 'open';
    const leads = await leadService.listLeads(db, tab);
    const canCreate = ctx.can('customers.create');
    const u = (p: string) => ctx.baseUrl(p);
    const tabs: [string, string][] = [['open', 'Open'], ['converted', 'Customer bane'], ['dismissed', 'Dismissed'], ['all', 'All']];
    return layout(ctx, { title: 'Leads' }, html`
<div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-3">
  <h4 class="mb-0">Leads <small class="text-muted fs-6">— jo number customer nahi hai par call / message aaya</small></h4>
  <div class="btn-group btn-group-sm">
    ${tabs.map(([k, lab]) => html`<a class="btn btn-outline-primary ${tab === k ? 'active' : ''}" href="?tab=${k}">${lab}</a>`)}
  </div>
</div>
<div class="card"><div class="card-body p-0"><div class="table-responsive">
<table class="table table-sm table-hover mb-0 align-middle">
  <thead class="table-light"><tr><th>Number</th><th>Naam</th><th>Kya hua</th><th>Last</th><th>Status</th><th class="text-end">Action</th></tr></thead>
  <tbody>
  ${!leads.length ? html`<tr><td colspan="6" class="text-center text-muted py-4">Koi lead nahi.</td></tr>` : ''}
  ${leads.map((l) => html`
    <tr>
      <td class="fw-semibold">${l.phone}</td>
      <td>${l.name ?? ''}</td>
      <td class="small">
        ${l.call_count ? html`<span class="badge bg-success">${Number(l.call_count)} call</span> ` : ''}
        ${l.missed_count ? html`<span class="badge bg-danger">${Number(l.missed_count)} missed</span> ` : ''}
        ${l.message_count ? html`<span class="badge bg-info text-dark">${Number(l.message_count)} message</span> ` : ''}
        <div class="text-muted">${LABELS[l.last_event] ?? ''}</div>
      </td>
      <td class="small">${l.last_seen_at}</td>
      <td><span class="badge bg-${STATUS_CLS[l.status] ?? 'secondary'}">${cap(String(l.status))}</span></td>
      <td class="text-end text-nowrap">
        <a class="btn btn-sm btn-outline-success" href="tel:+91${l.phone10}" title="Call"><i class="fa-solid fa-phone"></i> Call</a>
        <a class="btn btn-sm btn-outline-success" href="${u('modules/whatsapp/messages_thread.php?phone=91' + l.phone10)}" title="WhatsApp message"><i class="fa-brands fa-whatsapp"></i> Message</a>
        ${l.status === 'converted' && l.customer_id
          ? html`<a class="btn btn-sm btn-outline-primary" href="${u('modules/customers/view.php?id=' + Number(l.customer_id))}">Customer</a>`
          : html`${canCreate ? html`<a class="btn btn-sm btn-primary" href="${u('modules/customers/add.php?mobile=' + l.phone10 + '&name=' + encodeURIComponent(String(l.name ?? '')))}"><i class="fa-solid fa-user-plus"></i> Customer banao</a>` : ''}
          <form method="post" class="d-inline">
            ${ctx.csrfField()}<input type="hidden" name="lead_id" value="${Number(l.id)}"><input type="hidden" name="tab" value="${tab}">
            ${l.status === 'dismissed'
              ? html`<button class="btn btn-sm btn-outline-secondary" name="action" value="reopen">Reopen</button>`
              : html`${l.status === 'new' ? html`<button class="btn btn-sm btn-outline-primary" name="action" value="contacted">Contacted</button>` : ''}
              <button class="btn btn-sm btn-outline-secondary" name="action" value="dismiss" onclick="return confirm('Is lead ko hata dein?')">Dismiss</button>`}
          </form>`}
      </td>
    </tr>`)}
  </tbody>
</table></div></div></div>`);
  });
}
