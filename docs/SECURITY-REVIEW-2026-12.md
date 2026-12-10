# Security review — Dec 2026

Five parallel reviews (auth/session, authorization/IDOR, injection/XSS/uploads, config/deps/secrets/transport, SaaS tenancy) of `main` @ 886f912,
partly black-box against a test deployment, partly code review. **No Critical issue was found outside the two privilege/IDOR items below, no committed secrets, and no SQL injection**
(1,189 query sites enumerated, the 244 templated ones reviewed one by one). A sixth reviewer (end-to-end functional test) was cut short by an API usage limit — see "Not done".

## Fixed in this change
| # | Severity | Finding | Fix |
|---|---|---|---|
| 1 | Critical | Any `users.manage` holder could create a Super Admin, promote themselves, or reset a Super Admin's password (`adminUsers.ts`) | Only a Super Admin may assign the Super Admin role or edit/deactivate a Super Admin account; the role is not even offered to others |
| 2 | Critical | A store-bound login could change/cancel/add items to **another store's order** (web `edit`, `add_item`, `remove_item`, `cancel`, order photo upload); mobile API was already correct | Same store check as payment/refund and the mobile API (`otherStoreOrder`) |
| 3 | High | Store-bound logins could read other stores' orders/photos/accounts pages | With `orders_scope_to_store=1` (new SaaS businesses; off = PHP behaviour): order view, photo list, mobile `orders_detail`, outstanding + daily collection are scoped. The exact-order-number search no longer crosses stores (use an owner login) |
| 4 | High | Deactivating a user / changing their role or store did not end their open web session | Session is re-validated against `users` on every request |
| 5 | High | Password change/reset/admin reset did not revoke other web sessions or mobile tokens | All other sessions + tokens are revoked (the session that changed the password stays) |
| 6 | High | Multipart bodies (up to 200 × `UPLOAD_MAX_MB`) were buffered **before** the auth check, for anonymous requests too | Parsed only after login + permission check; never for public pages |
| 7 | High (SaaS) | `provisionTenant` cut the DB user name to 32 chars: two long slugs sharing a 28-char prefix shared one DB user (second signup reset the first's password, granting access to its DB) | Long names get a hash suffix (`dbUserFor`) |
| 8 | High (SaaS) | Backups are written to `uploads/<slug>-backups`; anyone registering the slug `<victim>-backups` could fetch the victim's dumps | Slugs ending in `backups` are rejected |
| 9 | Medium | Stored XSS in the WhatsApp templates page (JSON inside a single-quoted `onclick`) | `JSON_HEX_*` escaping |
| 10 | Medium | CSV/formula injection in every CSV export | Text cells starting with `= + - @ tab CR` are prefixed with `'` (plain numbers untouched) |
| 11 | Medium | Account lock lasted 345 min instead of 15: `locked_until` is written in the DB session time zone (IST) but was parsed as UTC (web login + mobile token check) | Compared in SQL (`TIMESTAMPDIFF`) |
| 12 | Medium | Username enumeration: bcrypt only ran for existing users; "deactivated" revealed to anyone | Dummy bcrypt for unknown users; "deactivated" only after the correct password |
| 13 | Medium | Anonymous GETs of the login pages left permanent `web_sessions` rows | Opportunistic purge (idle sessions, and anonymous rows after 1 h) |
| 14 | Medium (SaaS) | `/%63onsole/login`, `/%73ignup` reached the console/signup routes on a business host | Path matched after decoding |
| 15 | Medium (SaaS) | nginx: client-supplied `X-Forwarded-Host` could pick the tenant; uploads alias used a clobbered `$1` | `deploy/nginx-saas.conf` overwrites the header and uses a `map` |
| 16 | Low | `currency_symbol` rendered unescaped; `orders/list?page=huge` → 500; `.gitignore` lacked backups/keys | Symbol stripped of HTML characters, page clamped, ignores added |

Regression tests: `test/security-hardening.test.ts` (8 tests; 6 of the 7 behaviour tests fail on the previous code). Full suite 377/377 against the PHP code pinned at the ported commit.

## Still open (decisions / larger work)
* **Fastify 4 is end-of-life** (`npm audit`: 8 findings, 1 critical = cross-spawn on Windows only; none reachable today). Plan the move to Fastify 5.
* **CSP is disabled** and CDN scripts have no SRI → amplifies any XSS. Needs an inline-script audit before enabling.
* `TRUST_PROXY=true` takes the left-most `X-Forwarded-For`; check what the host's edge sends before relying on the IP limiter/audit IPs. In SaaS, `TRUST_PROXY` must be on behind nginx (document + default).
* Anyone can lock the `admin` account with 5 bad passwords (15 min). Known trade-off of per-account lockout; consider per-IP+account throttling instead.
* Logout is a GET without CSRF (Low). CSRF token is also accepted from the query string (Low). Logout/CSRF changes touch every page template.
* `xlsx.ts` has no cap on decompressed size (zip bomb, needs `customer.import`) and a column loop driven by a cell reference.
* `/api/master_data` passes JSON objects/arrays into `mysql2 query()` params (needs `master.manage`; confined to that table's columns).
* Uploads (logo/garment images) are validated by header only; WhatsApp `meta.url` is fetched with the bearer token on any https host; webhook has no replay de-duplication.
* SaaS: plan limits are only enforced on create (re-activating users/stores, import and concurrent creates bypass them), expired tenants still run WhatsApp/backup jobs, no storage quota; auto-approve signup has no email/phone verification; unknown-host cache is never evicted; `SERVE_UPLOADS=true` serves every tenant's folder on every host; tenant context missing → falls back to the default DB; cron WhatsApp jobs share one media folder; console has no MFA/IP allow-list.
* Docker image runs as root and docker-compose publishes the DB port with `root/root` (dev only — never use for production).
* Role-permission edits do not end sessions (they take effect at next login; a role/store change does).

## Not done
* The full functional/E2E run (POS billing, tax arithmetic, laundry→delivery workflow, challans/PDF, returns, reports, mobile API, edge cases) was interrupted by an API usage limit before it produced a report. It still has to be run.
* Black-box rate-limit/lockout/XFF tests were intentionally not run against the shared test site.
