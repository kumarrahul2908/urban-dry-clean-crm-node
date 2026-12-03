# SaaS design (dry-clean / laundry businesses only)

Status: **S1–S6 built (billing gateway deferred until pricing is decided) (tenant resolver, control DB, per-business pool/secret/uploads/cron, provisioning from a template DB, migrate-all) — off by default; all phases done except the payment gateway (waits for pricing).** Details in §6. Scope is fixed to one industry, so the product itself (orders, garments, QC, workshop,
pickup/delivery, WhatsApp, reports) stays exactly as migrated; SaaS adds *tenancy, signup and billing around it*.

## 1. Tenancy model — recommendation: one database per tenant (shared app)
| | DB per tenant (**chosen**) | `org_id` column in every table |
|---|---|---|
| Code change | Small: resolve tenant → pick its connection pool. All 65 tables / every query stay as parity-tested. | Huge: every query in every page/API gets a filter; one miss = cross-tenant data leak. |
| Isolation | Strong (a bug cannot reach another DB) | Weak (depends on each query) |
| Per-tenant backup / export / delete | Trivial (dump/drop one DB) | Hard |
| Cost | More DBs to migrate/monitor (fine for tens–low hundreds of tenants) | One DB |

The existing `organizations` table (one row today) becomes the **control-plane** `tenants` table in a separate `udc_control` DB.
If tenants ever reach thousands, the same app can move to schema-per-tenant on bigger servers; the code path (tenant → pool) stays.

## 2. Components
1. **Control DB** `udc_control`: `tenants` (id, slug, name, db_name, status trial/active/suspended/cancelled, plan_id, trial_ends_at),
   `domains` (hostname → tenant), `plans` (limits: stores, users, orders/month, WhatsApp), `subscriptions`/`invoices` (gateway ids), `super_admins`, `tenant_audit`.
2. **Tenant resolver** (Fastify hook, first thing per request): `acme.udcrm.in` or custom domain → tenant → `Db` pool from an LRU pool manager
   (`services` are built per tenant lazily and cached). Unknown/suspended host → 404 / "suspended" page. API tokens already carry their user; they resolve through the host too.
3. **Per-tenant isolation of everything outside the DB**
   * Uploads: `UPLOAD_DIR/<tenant_id>/…`; `/uploads/` served by nginx per tenant path; retention job iterates tenants.
   * Secrets: `APP_SECRET_KEY` = HKDF(master key, tenant id) so WhatsApp tokens stay decryptable only per tenant (existing live tenant keeps its current key as an override).
   * Sessions: `web_sessions` live in the tenant DB (cookie scoped to the host) — no cross-tenant session reuse possible.
   * Cron jobs (WhatsApp worker/marketing/photo cleanup): loop over active tenants with a per-tenant lock.
   * WhatsApp webhook: `/api/whatsapp_webhook` routes by host/verify-token to the right tenant.
4. **Provisioning (signup → ready in <1 min):** form (business name, owner, mobile, email, subdomain) → create DB from a **template DB**
   (schema + seed: order statuses, roles/permissions, payment types, taxes, urgent levels, default services/categories/garments, price list)
   → create first Super Admin → send WhatsApp/email welcome with login. Trial starts.
5. **Migrations:** `db/migrations` runner applies to the control DB and then to every tenant DB (idempotent, recorded per tenant, canary tenant first, abort on failure).
6. **Billing:** plans (e.g. Starter 1 store / Pro 3 stores / Chain), monthly/yearly via Razorpay (India) subscriptions + webhook;
   limits enforced in the app (store/user/order caps, WhatsApp quota); dunning → read-only → suspended; GST invoices for our own charges.
7. **Super-admin console** (separate login, separate host): tenants list, impersonate (audited), suspend/resume, plan change, usage, DB size, errors,
   run-migration status, export/delete tenant (DPDP-style data requests).
8. **Branding per tenant:** already per-DB (`settings`: name, logo, GSTIN, prefixes, print settings) — just exposed in the signup/onboarding checklist.
9. **Security/ops:** per-tenant rate limits, login lockout already per DB, nightly per-tenant dumps with retention, uptime/error monitoring,
   a cross-tenant test suite (tenant A user/token/session/upload URL must never reach tenant B).

## 3. Phases (each independently shippable)
| Phase | What | Notes |
|---|---|---|
| S0 | Finish PHP→Node cutover for the existing business | Prerequisite; unchanged behaviour |
| S1 | Tenant resolver + pool manager + control DB; existing business = tenant #1 | No visible change |
| S2 | Per-tenant uploads/secrets/cron/webhook routing | Needed before a 2nd tenant |
| S3 | Template DB + provisioning + migration runner | Manual tenant creation via CLI first |
| S4 | Public signup + onboarding wizard + trial | |
| S5 | Plans, limits, Razorpay billing, dunning | |
| S6 | Super-admin console, backups/monitoring, tenant export/delete | |

## 4. What the parity suite gives us
Every tenant runs the same, PHP-verified code; tenancy tests are added on top (two seeded tenants, assert no leakage on every route family:
web pages, `api/*.php`, `api/mobile/*`, uploads, WhatsApp webhook, cron).

## 5. Decisions
Answered by the owner: **~20–30 businesses** (database per business is right), **pricing later**, **one domain, one subdomain per business** (`<slug>.<TENANT_BASE_DOMAIN>`).
Still open: is Urban Dry Clean tenant #1 on its own domain (assumed yes), and the support model.

### Original questions
1. Expected size: tens or thousands of businesses? (decides DB-per-tenant vs schema-per-tenant hosting.)
2. Pricing/plans and whether a free trial is wanted; payment gateway (Razorpay assumed).
3. Domain: `*.something.in` subdomains and/or customers' own domains.
4. Is the existing Urban Dry Clean data tenant #1 (recommended) and does it keep its own domain?
5. Support model: self-serve only, or onboarding help (affects the super-admin console scope).

## 6. S1 as built
* **Off unless `CONTROL_DB_NAME` is set** → the app behaves exactly as before (single business, all 231 tests unchanged). Set `CONTROL_DB_NAME`, `CONTROL_MASTER_KEY` (encrypts per-business DB password/app secret) and optionally `CONTROL_DB_HOST/PORT/USER/PASS`.
* `npm run tenant -- init | add | list | suspend | resume | cancel | host-add` (control tables in `db/control/schema.sql`: `tenants`, `tenant_domains`, `tenant_events`).
  `add` needs the business's database to exist already (S3 will create + seed it).
* Request → business by hostname (`onRequest` hook + AsyncLocalStorage). Unknown host 404, `suspended` 402, `cancelled` 404. Host lookups cached 60 s; up to 50 live pools (LRU).
* `src/tenancy/aware.ts`: every object reachable from `app.services` (db, audit, orders, `web.sessions`, `env`, crypto, storage …) is a forwarding proxy resolved per call against the current business, so none of the ~100 pages/APIs changed.
  (First version only proxied top-level members; the isolation test caught `svc.web.sessions` captured at registration time still pointing at the base DB — fixed by proxying the whole object path.)
* Per business: database, `APP_URL`, `APP_SECRET_KEY` (WhatsApp tokens), `UPLOAD_DIR`, timezone, sessions (table lives in its DB), API tokens, WhatsApp webhook (by host).
* Cron jobs (`whatsappWorker`, `whatsappMarketing`, `photoCleanup`) run once per active business via `forEachBusiness()`.
* `test/tenancy.test.ts` (needs `TEST_DB2_NAME` + `TEST_CONTROL_DB_NAME`): two businesses behind one app — own data per host, users don't exist across businesses, a session cookie from A is rejected by B, unknown/suspended hosts, 24 concurrent mixed requests never mix, db/uploads/secret/URL per business.
* Still open for S2+: tenant-aware `APP_NAME` captured at construction in a few services (falls back to the `business_name` setting everywhere it matters), nginx uploads path per business, provisioning, signup, billing, super-admin.

## 7. S3 as built — `npm run tenant -- create`
`create --slug acme --name "Acme Dry Clean" --host acme.udcrm.in --template-db <db> --admin-user owner --admin-pass '…' [--admin-name --admin-mobile --admin-email --no-catalog --trial-days 14]`
needs an admin MariaDB account (`PROVISION_DB_USER/PASS[/HOST/PORT]`: CREATE DATABASE, CREATE USER, GRANT) and a **template database** (any business DB whose reference data you want to hand out — typically a cleaned copy of the live one).
1. `udc_t_<slug>` database + its own DB user (granted on that database only) with a random password; both encrypted into the control DB.
2. Schema cloned table-by-table from the template (`SHOW CREATE TABLE`); reference data copied: roles, permissions, role_permissions, order_statuses, payment_types, urgent_levels, taxes, notification_templates, and (unless `--no-catalog`) categories, services, garments, brands, colors, defects, discounts, expense_categories, price lists + rates. **No customers/orders/users/payments are copied.**
3. Settings copied from the template; document counters reset to 0, logo cleared, `business_name` = the new name.
4. Organisation + default store "Main" + first Super Admin (bcrypt) created through the new business's own DB account.
5. Registered in the control DB (own random `APP_SECRET_KEY`, upload folder `TENANT_UPLOAD_ROOT/<slug>`), trial end if `--trial-days`.
Any failure drops the new database and user. `npm run tenant -- migrate-all [--dry]` applies `db/migrations` to every business (stops at the first failure).
`test/provision.test.ts` covers clone contents, per-business DB-user isolation, a real login on the new host, duplicates and rollback.

## 8. S4 as built — public signup + trial
* Host `CONTROL_ROOT_HOST` (e.g. `apps.example.com`) serves only `GET/POST /signup` and `/health`; any other path there → 404. Businesses live at `<slug>.<TENANT_BASE_DOMAIN>` (one wildcard nginx vhost + wildcard TLS: `deploy/nginx-saas.conf`).
* Form: business name, owner, mobile, email, web address (slug), password. Slug rules + reserved words (www, admin, api, …), duplicates (existing or pending) rejected.
* Bot protection without sessions: honeypot field, HMAC-signed form token (valid 2 h, rejected if submitted in <2 s), 5 attempts / hour / IP.
* Stored in `signup_requests` with a bcrypt hash only (never the plain password).
* `SIGNUP_AUTO_APPROVE=false` (default): request waits; operator runs `npm run tenant -- requests | approve <id> | reject <id>`. `true`: provisioned instantly (from `SIGNUP_TEMPLATE_DB`) and the browser is redirected to the new business's login. Trial length `SIGNUP_TRIAL_DAYS` (default 14; `0` = no trial → status active). Login: username `owner` + the chosen password.
* Trial expiry is stored (`tenants.trial_ends_at`) but **not enforced yet** — that comes with plans/billing (S5), together with the "suspend on non-payment" flow.
* `test/signup.test.ts`: validation, root-host routing, bot protections, manual approval → real owner login, auto-approve redirect.
* Security note: auto-approve means the web process holds the `PROVISION_DB_*` admin account (CREATE DATABASE / CREATE USER). With manual approval only the operator's CLI needs it — prefer that until abuse controls (email/WhatsApp OTP) are added.

## 9. S5 as built — plans, limits, trial / subscription enforcement
* Control DB: `plans` (code, name, optional `price_monthly/yearly` — **unset until pricing is decided**, `max_stores`, `max_users`, `max_orders_month`; `0` = unlimited) seeded with `trial`, `starter`, `pro`, `chain`; `tenants.plan_id`, `plan_ends_at` (paid-through date), `grace_days` (default 5).
  Edit limits/prices with plain SQL on `plans` for now (`npm run tenant -- plans` lists them).
* **Limits** (`src/tenancy/limits.ts`, no effect in single-business mode): orders per calendar month (dry-clean + laundry order creation, web and mobile API — enforced in `OrderService`), active users (Users & Roles → create), active stores (Master Data → stores). Message tells the owner to upgrade.
* **Read-only mode** when a trial has ended, or a paid plan is past `plan_ends_at` + grace: every non-GET request answers `402` ("subscription expired") — HTML message for pages, `{success:false,error:{code:"subscription_expired"}}` for `/api/*` — while viewing, exporting, signing in/out, password reset and Meta's inbound WhatsApp webhook keep working. State is recomputed per request, so changing dates takes effect within a minute (host cache).
* Operator CLI: `plan <slug> <code> [--until YYYY-MM-DD]` (moves trial/suspended → active), `extend <slug> <days>`, `usage` (stores/users/orders-this-month vs limits + dates), `suspend/resume/cancel`. New signups get plan `trial` (or `starter` when `SIGNUP_TRIAL_DAYS=0`).
* **Not built (waiting for pricing):** payment gateway (Razorpay subscriptions + webhook that calls the same "set plan / paid-through" update), invoices, dunning e-mails/WhatsApp reminders before expiry. The enforcement above is gateway-agnostic: a webhook only has to set `plan_id` + `plan_ends_at`.
* `test/plans.test.ts`: date logic, limits for users/stores/orders in a running app, expired → 402 (pages + API) with login still allowed, renew → writable again.

## 10. S6 as built — operator console (`CONTROL_ADMIN_HOST`)
* Own host (e.g. `admin.apps.example.com`) serving only `/console/*`; own login (`super_admins` in the control DB, bcrypt, 8-hour server-side sessions stored hashed, per-session CSRF token, 10 attempts / 15 min / IP, failed logins logged to `tenant_events`). Create / reset an operator: `npm run tenant -- admin-add <user> <password≥12>`.
* **Businesses** page: status (trial / active / read-only / suspended), plan, stores / users / orders-this-month vs the plan limits, customers, trial / paid-through dates; banner when signup requests wait.
* **Business detail:** suspend / resume / cancel, set plan + paid-through date, extend days, **open as owner** (single-use 60-second link; creates a normal session for that business's Super Admin; audited in the business's own `audit_logs` *and* in `tenant_events`), **database backup** (`mysqldump | gzip`, streamed; needs `mysqldump` on the server), last 15 events.
* **Signup requests:** approve (provisions) / reject. **Plans:** edit limits and prices.
* Host isolation: `/console` and `/signup` return 404 on every business host; the console host serves nothing else; the signup host serves only `/signup`. (A leak found while building this: `/signup` was previously reachable on business hosts — fixed.)
* `test/console.test.ts`: login / bad login, host separation, CSRF, suspend ↔ resume effect on the business host, plan + extend + plan edit, impersonation (single use, audited both sides), gzip SQL backup, logout.
* Deliberately not included: deleting a business's data (cancel keeps it; drop the database by hand after a retention period), billing screens (no gateway yet), in-console user management (use the business's own Users page via "open as owner").

## 11. Nov 2026 features and tenancy
The 21 Nov port (Challans, Customer Returns, WhatsApp two-way log / bulk / templates, Firebase push) is tenant-safe by construction (all state lives in the business's own DB; services are rebuilt per business from its own `Env`). Two leaks were closed while checking:
* **Provisioning no longer inherits per-business secrets** from the template: `firebase_service_account_encrypted`, `whatsapp_webhook_verify_token`, `challan_whatsapp_numbers` are skipped; bulk-campaign templates (`notification_templates.category IS NOT NULL`, tied to the template's own Meta account) are not copied; `return_reasons` are (reference data).
* **WhatsApp media** (copies of sent files + customers' media cache) lives in `<dirname(UPLOAD_DIR)>/whatsapp_media/<basename(UPLOAD_DIR)>` — one folder per business (it used to be shared by all businesses), and never under the public `/uploads` root.
Operational notes: new tables (`whatsapp_messages`, `fcm_tokens`, `challans`…) reach every business through `npm run tenant -- migrate-all`; a template database must be migrated before it is used for `create`/signup. `src/jobs/hostingerBoot.ts` is a single-business trial launcher and is not used in SaaS mode. Still open: the payment gateway (pricing undecided), see §9.

## 12. Multiple stores per business
* A business can run several stores. The number is capped by its plan (`trial` 1, `starter` 1, `pro` 3, `chain` unlimited) and enforced when a store is added in Master Data → Stores (`limitError(db, 'stores')`). Plan/status changes made with the operator CLI reach a running server within ~10 s (hostname cache `HOST_TTL_MS`).
* Users are bound to a store (`users.store_id`) or float across all (`NULL`, e.g. the owner). A store-bound user's POS and reports are pinned/scoped to that store. New businesses also get `orders_scope_to_store = 1`: a store-bound login's order **list** (web + mobile) shows only its own store's orders, while an exact order/invoice number still finds any store's order (cross-store returns/pickups); the owner sees all. The setting is off (PHP behaviour) for single-business deployments.
* Short order codes use one running counter per business; each store can have its own prefix letter (Admin → Settings).
* Each business is provisioned with its organisation at id 1 and counters starting from 1; Master Data → Stores attaches new stores to the existing organisation (previously a 2nd store failed with an FK error).
* **Roles:** `template-init` / `template-migrate` add six starter roles — Store Manager, Counter Staff, QC & Packing, Delivery Manager, Workshop Staff, Accountant (`STARTER_ROLES` in `src/tenancy/template.ts`) — and Admin → **Manage Roles** (Super Admin only, SaaS businesses only) creates / edits / deletes roles and their permissions (Super Admin is locked). Run `npm run tenant -- template-migrate --db <template>` once to add the starter roles to an existing template.
* Provisioning is retry-safe: `CREATE USER IF NOT EXISTS` + `ALTER USER`, so a DB user left by an earlier half-finished signup of the same slug does not block the retry.
* Not done on purpose: starter *prices* — rates are business-specific, so a new business sets its own under Price Lists before it can sell.
