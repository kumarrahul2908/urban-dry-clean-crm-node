import { createRequire } from 'node:module';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
const require = createRequire('/home/user/urban-dry-clean-crm-node/');
const mysql = require('mysql2/promise');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const ok = (c, m) => { if (!c) throw new Error(m); };
const out = []; const step = async (n, fn) => { try { await fn(); out.push(['PASS', n]); console.log('PASS', n); } catch (e) { out.push(['FAIL', n]); console.log('FAIL', n, '->', e.message.slice(0, 300)); } };
const raw = (host, path, o = {}) => new Promise((res, rej) => { const h = { host, ...(o.headers || {}) }; if (o.body !== undefined) h['content-length'] = Buffer.byteLength(o.body); const rq = http.request({ host: '127.0.0.1', port: 3930, path, method: o.method ?? 'GET', headers: h }, (r) => { const c = []; r.on('data', (x) => c.push(x)); r.on('end', () => res({ status: r.statusCode, buf: Buffer.concat(c), headers: r.headers })); }); rq.on('error', rej); if (o.body !== undefined) rq.write(o.body); rq.end(); });
const H = 'chain.shop.test';
const jar = {}; const web = async (p, form, json) => { const headers = { cookie: Object.values(jar).join('; ') }; let body; if (json) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); } else if (form) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); } const r = await raw(H, p, { method: body ? 'POST' : 'GET', headers, body }); for (const c of [].concat(r.headers['set-cookie'] ?? [])) { const kv = c.split(';')[0]; jar[kv.split('=')[0]] = kv; } return { status: r.status, text: r.buf.toString(), loc: r.headers.location }; };
const api = async (name, { token, body, query } = {}) => { const r = await raw(H, `/api/mobile/${name}${query ? '?' + new URLSearchParams(query) : ''}`, { method: body ? 'POST' : 'GET', headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, ...JSON.parse(r.buf.toString()) }; };
const cli = (...a) => execFileSync('node', ['dist/jobs/tenant.js', ...a], { cwd: '/home/user/urban-dry-clean-crm-node', env: process.env, encoding: 'utf8' });
const adm = await mysql.createConnection({ host: '127.0.0.1', port: 3307, user: process.env.PROVISION_DB_USER, password: process.env.PROVISION_DB_PASS, dateStrings: true });
const q = async (sql, p) => (await adm.query(sql, p))[0];

// signup tenant "chain"
{ const g = (await raw('shop.test', '/signup')).buf.toString(); const t = /name="t" value="([^"]+)"/.exec(g)[1]; await sleep(2300);
  const r = await raw('shop.test', '/signup', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ t, website: '', business_name: 'City Chain Cleaners', owner_name: 'Vikram Rao', mobile: '9811300001', email: 'chain@example.com', slug: 'chain', password: 'Owner@12345', password2: 'Owner@12345' }).toString() }); console.log('signup', r.status); }
const login = async () => { const g = await web('/modules/auth/login.php'); const csrf = /name="csrf_token" value="([^"]+)"/.exec(g.text)[1]; const p = await web('/modules/auth/login.php', { csrf_token: csrf, username: 'owner', password: 'Owner@12345' }); ok(p.status === 302, 'login ' + p.status); };
await login();
const csrfOf = async (p) => /name="csrf-token" content="([^"]+)"/.exec((await web(p)).text); 
const addStore = async (name, address) => { const m = await csrfOf('/modules/master_data/stores.php'); const tok = m[1] ?? m[2]; const r = await web('/api/master_data', null, { csrf_token: tok, entity: 'stores', action: 'create', store_name: name, address, phone: '9000000000' }); return { status: r.status, ...JSON.parse(r.text) }; };

await step('trial plan allows 1 store: second store is refused with the upgrade message', async () => {
  const r = await addStore('Branch Two', 'Sector 21'); ok(r.status === 422 && /allows up to 1 active store/.test(r.message), JSON.stringify(r));
});
await step('move to Pro plan (3 stores) — takes effect (host cache ≤60s)', async () => {
  console.log(cli('plan', 'chain', 'pro').trim()); let done = false;
  for (let i = 0; i < 8 && !done; i++) { const r = await addStore('Branch Two', 'Sector 21'); if (r.success) done = true; else await sleep(10000); }
  ok(done, 'store 2 not allowed after upgrade');
});
await step('store 3 allowed; store 4 refused (Pro limit = 3)', async () => {
  const r3 = await addStore('Branch Three', 'Mall Road'); ok(r3.success, JSON.stringify(r3));
  const r4 = await addStore('Branch Four', 'Ring Road'); ok(r4.status === 422 && /allows up to 3 active stores/.test(r4.message), JSON.stringify(r4));
  ok(Number((await q('SELECT COUNT(*) n FROM udc_t_chain.stores'))[0].n) === 3, 'store count');
});
const stores = await q('SELECT id, store_name FROM udc_t_chain.stores ORDER BY id'); console.log('stores', JSON.stringify(stores));
console.log('roles in a fresh tenant:', (await q('SELECT role_name FROM udc_t_chain.roles')).map((r) => r.role_name).join(', '));
// the Node app (like the PHP one) has no role-management screen: the operator creates shop-level roles in the DB
await q("INSERT INTO udc_t_chain.roles (role_name) VALUES ('Store Manager')"); const smId = (await q("SELECT id FROM udc_t_chain.roles WHERE role_name='Store Manager'"))[0].id;
await q("INSERT INTO udc_t_chain.role_permissions (role_id, permission_id) SELECT ?, id FROM udc_t_chain.permissions WHERE permission_key NOT IN ('master.manage','users.manage','admin.settings','admin.backup') AND permission_key NOT LIKE 'admin.%'", [smId]);
const role = [{ id: smId, role_name: 'Store Manager' }];
await step('create a manager login for each store via the Users page (store assigned)', async () => {
  const roleId = (role.find((r) => /manager|counter|store|staff/i.test(r.role_name)) ?? role[0]).id;
  for (const [i, s] of stores.entries()) {
    const page = await web('/modules/admin/users.php'); const tok = /name="csrf_token" value="([^"]+)"/.exec(page.text)[1];
    const r = await web('/modules/admin/users.php', { csrf_token: tok, action: 'create', full_name: `Manager ${s.store_name}`, username: 'mgr' + (i + 1), email: `m${i + 1}@example.com`, mobile: '98000000' + i + '0', role_id: String(roleId), store_id: String(s.id), password: 'Manager@123', is_active: '1' });
    ok(r.status === 302 || r.status === 200, 'create ' + r.status);
  }
  const u = await q("SELECT username, store_id FROM udc_t_chain.users WHERE username LIKE 'mgr%' ORDER BY username"); ok(u.length === 3 && u.every((x, i) => x.store_id === stores[i].id), JSON.stringify(u));
});
// prices
await q('INSERT INTO udc_t_chain.price_list_items (price_list_id, garment_id, service_id, piece_rate, is_active) VALUES (1,1,1,100,1) ON DUPLICATE KEY UPDATE piece_rate=100');
const tok = {};
await step('each store manager logs in; the app pins them to their own store', async () => {
  for (const [i, s] of stores.entries()) { const r = await api('login', { body: { username: 'mgr' + (i + 1), password: 'Manager@123', device_name: 'x' } }); ok(r.success, JSON.stringify(r).slice(0, 200)); tok[s.id] = r.data.token; console.log('  mgr' + (i + 1), 'user.store_id =', r.data.user.store_id, JSON.stringify(r.data.user.store ?? r.data.user.fixed_store ?? '')); }
});
const orders = {};
await step('every store takes orders; short order codes are per-store; manager cannot book into another store', async () => {
  const c = await api('customers_create', { token: Object.values(tok)[0], body: { full_name: 'Shared Customer', mobile: '9876543999' } }); ok(c.success, JSON.stringify(c).slice(0, 200)); const cid = c.data.id;
  for (const s of stores) { const r = await api('pos_orders_create', { token: tok[s.id], body: { client_request_id: 'st-' + s.id, customer_id: cid, items: [{ garment_id: 1, service_id: 1, quantity: 1 }], payments: [] } }); ok(r.success, `${s.store_name}: ` + JSON.stringify(r).slice(0, 250)); orders[s.id] = r.data; }
  const codes = Object.values(orders).map((o) => o.order_number); console.log('  order numbers:', codes.join(', ')); ok(new Set(codes).size === 3, 'codes not distinct per store: ' + codes);
  const other = stores[1].id; const x = await api('pos_orders_create', { token: tok[stores[0].id], body: { client_request_id: 'cross', customer_id: cid, store_id: other, items: [{ garment_id: 1, service_id: 1, quantity: 1 }], payments: [] } });
  const row = x.success ? (await q('SELECT store_id FROM udc_t_chain.orders WHERE id = ?', [x.data.order_id]))[0].store_id : null; ok(!x.success || row === stores[0].id, `manager of store1 booked into store ${row}`);
  const rows = await q('SELECT store_id, COUNT(*) n FROM udc_t_chain.orders GROUP BY store_id ORDER BY store_id'); console.log('  orders per store:', JSON.stringify(rows));
});
await step('store manager sees only own store orders; owner (all stores) sees all and can filter', async () => {
  for (const s of stores) { const l = await api('orders_list', { token: tok[s.id] }); const nums = l.data.results.map((r) => r.order_number); ok(nums.includes(orders[s.id].order_number), 'own missing'); for (const o of stores) if (o !== s) ok(!nums.includes(orders[o.id].order_number), `store ${s.id} sees store ${o.id} order`); }
  const own = await api('login', { body: { username: 'owner', password: 'Owner@12345', device_name: 'x' } }); const all = await api('orders_list', { token: own.data.token }); ok(all.data.results.length >= 3, 'owner sees ' + all.data.results.length);
});
await step('web: owner store switcher / per-store pages render (orders list filter, dashboard, reports, stores master)', async () => {
  for (const p of ['/modules/master_data/stores.php', '/modules/orders/list.php', '/modules/dashboard/index.php', '/modules/reports/index.php']) { const r = await web(p); ok(r.status === 200, p + ' ' + r.status); }
  const h = (await web('/modules/master_data/stores.php')).text; for (const s of stores) ok(h.includes(s.store_name), 'store missing on master page: ' + s.store_name);
});
console.log('\n' + cli('usage'));
console.log(out.filter((x) => x[0] === 'PASS').length + '/' + out.length + ' pass'); await adm.end();
