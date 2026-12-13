# Online-only deployment assessment: Laso for a Ghana pharmacy pilot

**Date:** 2026-12-13  
**Release verdict:** NOT SIGNED OFF  
**Investigation status:** DONE_WITH_CONCERNS  
**Scope:** One pilot pharmacy in Ghana, single branch, internal staff POS, browser-only access, no Tauri desktop install, no offline mode.

## 1. Verdict

- Do **not** deploy the current build as an online-only browser app.
- The React web adaptation is viable, but five P0 issues must be fixed first:
  1. Browser checkout is blocked by the Tauri-only local database.
  2. The browser sync engine is unsafe and must be disabled.
  3. `/admin/sync-recovery/fix-issue` can mutate another tenant's sale.
  4. `/auth/register` can create users in another organization.
  5. The login lockout never triggers after the attempt window.
- Recommended pilot target: **Azure South Africa North App Service + PostgreSQL Flexible Server**, with **Cloudflare Pages** for the static frontend and encrypted offsite dumps to **Cloudflare R2**.
- If measured latency from the pharmacy ISP shows a material advantage, **AWS Cape Town EC2 + RDS** is the latency-optimized alternative.
- The pilot must exclude patient-facing online ordering and controlled substances until Ghana legal/regulatory confirmations are in writing.

## 2. Scope, assumptions, and evidence limits

- Internal staff POS at a physical pharmacy, not a patient-facing ePharmacy, not a delivery or mail-order site, no patient login.
- No production access, no real client data, no migrations, no deployments, and no hosting resources created during the investigation.
- Findings are from static code review, official pricing and legal sources, and existing build artifacts.
- Latency evidence is Pingcloud November 2026 Ghana data: one city, one ASN, 39 samples. It is directional, not a substitute for a measurement from the pharmacy's actual ISP.
- Browser end-to-end checkout was not executed because the current browser path is statically blocked and no disposable PostgreSQL instance was available.

## 3. Online-only behavior: blockers and exact fixes

- **Browser database is a mock.** `ui.laso/src/lib/localDb.ts:12` sets `IS_TAURI` from `window.__TAURI_INTERNALS__`; in a browser, `getDb()` returns `MockDb`. `MockDb.execute` returns `{rowsAffected:0}`, `select` returns `[]`, and `executeTransaction` throws `"Durable offline checkout is available in the desktop app only."`
- **POS checkout is hard-blocked.** `ui.laso/src/pages/POSPage.tsx` always calls `localRead.getSellableQuantity` before checkout. `localRead.ts:1231` returns `notStocked: true` when `branch_inventory` has no row, and the browser has no local inventory. The cashier sees "not stocked at the active branch" and cannot complete a sale.
- **Prescription preflight is also local.** `PrescriptionSelector.tsx:144` queries local prescriptions and returns empty in the browser.
- **Offline fallback is a trap.** POS selects the offline sale path when `price_contract_id` is absent. In browser mode that path reaches `MockDb.executeTransaction` and fails. `isOfflineError` treats 5xx as offline, but explicitly excludes `ECONNABORTED` and cancel.
- **Exact fix:** add a runtime flag such as `isDesktop`/`isWeb`. In web mode:
  - Skip local stock preflight and rely on server-side stock validation in `POST /api/v1/sales`, or display server inventory and let the server reject insufficient stock.
  - Use the server prescription API only, with no local fallback.
  - Never call `offlineSalesManager` or `executeTransaction`.
  - Disable `syncEngine` entirely.
- **Other pages are not hard-blocked.** Inventory, sales history, prescriptions, customers, drugs, setup, and onboarding use API-first calls with local fallback only when offline. They need browser UAT but not architectural changes.
- **Bundle size:** production build is 1.48 MB raw / 392 KB gzip JS plus 9.3 KB gzip CSS. Acceptable for pilot, but route-level code splitting is advisable for Ghanaian mobile data.

## 4. P0 security and tenant-isolation blockers

- **Cross-tenant sale mutation in sync recovery.** `backend.laso/app/services/sync/sync_integrity.py:284` does `sale = await db.get(Sale, issue.record_id)` with no organization filter. The endpoint `POST /admin/sync-recovery/fix-issue/{issue_type}/{record_id}` accepts an arbitrary sale UUID and issue type. A user with `manage_inventory` can clear another tenant's customer, contract, or pharmacist references, or mark another tenant's sale as synced.
  - **Fix:** query with `Sale.id == issue.record_id` and `Sale.organization_id == organization_id`; return 404 on mismatch; enforce branch access; validate `issue_type` against an allowlist; add a two-organization regression test.
- **Recovery endpoints ignore branch access.** `get_sync_health`, `check_integrity`, `report`, and `bulk_fix_issues` accept `branch_id` without checking `current_user.has_branch_access(branch_id)`. A manager can read or bulk-fix another branch in the same organization.
  - **Fix:** restrict `branch_id` to assigned branches, restrict no-branch scans to assigned branches, and add tests for manager, cashier, and super-admin.
- **Cross-org user creation.** `/auth/register` passes the request body's `organization_id` directly to `AuthService.create_user`. A user with `manage_users` can create a user in another organization. Roles are then selected from the caller's organization, producing an org/role mismatch.
  - **Fix:** force `organization_id=current_user.organization_id`; validate role and branch IDs against that organization; or remove the route because the frontend does not use it.
- **Login lockout is ineffective after the window.** `auth_service.py:142-180` resets `failed_login_attempts` when `user.last_login` is older than `LOGIN_ATTEMPT_WINDOW_MINUTES`. `last_login` only changes on successful login, so after the window every failure resets to 0 and increments to 1. Five failures never lock. A naive/aware datetime mismatch can also raise `TypeError` on SQLite.
  - **Fix:** add `failed_login_window_started_at` or use the last failed-attempt timestamp; reset only when the window has elapsed since the last failure; add PostgreSQL tests for "5 failures inside window locks" and "failures outside window do not reset to 1 forever."
- **Verified safe:** `sales_endpoints.py` list/get/refund/cancel enforce organization and branch access; `insurance_provider_endpoints.py` and its service are organization-scoped; `UpdateManager.tsx` runs only in production Tauri builds.

## 5. P1 hardening and operational gaps

- **Docs exposed:** `/docs`, `/redoc`, `/openapi.json`, and root documentation links are public. Disable docs in production or protect them; remove docs paths from the root response.
- **CORS:** production must add the Cloudflare Pages origin to `CORS_ORIGINS`. Keep `allow_credentials=True` with explicit origins, not wildcards.
- **Headers:** current middleware sets `X-Frame-Options: DENY`, `nosniff`, and HSTS on HTTPS. It lacks CSP, `Referrer-Policy`, and `Permissions-Policy`. Add them at the API and Cloudflare Pages layer.
- **Rate limiting:** production needs Redis; the in-memory fallback is per-worker. Configure `REDIS_URL`, `TRUST_PROXY_HEADERS`, and `TRUSTED_PROXY_IPS` for the chosen host.
- **Stats branch leak:** `GET /stats/reports/summary` accepts any `branch_id` without checking assigned branches. Add the same branch filter used by `reports_endpoints.py`.
- **Exports:** sales and inventory exports are org-wide, ignore branch/contract filters, and `ExcelExportService` is a headers-only stub. Either implement and scope them or disable the routes for the pilot.
- **Schema and backups:** startup requires Alembic at head for PostgreSQL. Deploy with `alembic upgrade head`, take a pre-deploy backup, and test restore. `docker-compose.yml` has PostgreSQL/Redis, but the live host must add TLS, backups, and monitoring.
- **Auth storage:** browser tokens use `sessionStorage`; a tab close logs out. Add a strict CSP to reduce XSS exposure. Tauri's credential vault remains the stronger option for desktop.
- **Test safety:** backend tests refuse production-like PostgreSQL database names, but the suite needs a real disposable PostgreSQL run for lockout, migrations, and tenant tests.

## 6. Ghana legal and regulatory position

- **Act 843 registration:** the pharmacy is the data controller and must register with the Data Protection Commission under s.27(1), ss.46-47. Registration is biennial. The software vendor is a processor and needs a data-processing agreement.
- **DPC fees:** the official fees page was published 2026-12-11 but is marked status not verified. The portal shows GHS 156 / 1,170 / 2,340 for small/medium/large; health appears classified Large. An older schedule showed 1,800/900/120. Budget GHS 2,340 and confirm directly with the DPC.
- **Cross-border processing:** research did not find an explicit adequacy-based transfer prohibition in Act 843. s.47(1)(g) requires the destination country in the registration. s.18(2) covers inbound processing. This is not a legal opinion; confirm with Ghana counsel. All shortlisted hosts are outside Ghana.
- **Act 857 retention:** s.96 requires a valid prescription to be retained for two years on the premises where dispensed, readily available for inspection. s.98(1) requires the Restricted Medicines Record Book on premises. s.98(3) exempts electronic transactions from the record book only, not from s.96. Cloud-only storage may not satisfy the on-premises prescription rule.
  - **Required process:** print or store a local copy of each prescription and the controlled-drug register at the pharmacy; keep the cloud as the working copy, not the only copy.
- **ePharmacy Policy 2021:** applies to online/mail-order ePharmacies and requires NEPP plus local storage/processing in Ghana. An internal staff POS at a physical pharmacy is likely outside the ePharmacy definition. Any patient-facing online ordering, refill portal, or delivery workflow triggers the local-hosting requirement.
  - **Required action:** obtain written Pharmacy Council confirmation that the internal browser POS is out of scope.
- **Controlled drugs:** FDA guidance requires the Controlled Drugs Register at the premises, available for inspection, in an FDA-approved/acceptable auditable system or bound book. The code supports `drug_type='controlled'` and `controlled_substance_schedule` with DEA Schedule I-V, which is not a Ghana-specific schedule model.
  - **Pilot decision:** exclude controlled substances until the FDA/Pharmacy Council confirms the electronic register, or run a paper register alongside the system. Do not treat software support as approval.

Sources:

- `https://dpc.gov.gh/registration/`
- `https://dpc.gov.gh/regulation/instruments/fees-and-charges/`
- `https://pcghana.org/wp-content/uploads/2024/08/EPHARMACY-POLICY.pdf`
- `https://ces-assets.s3.amazonaws.com/public/documents/1-Health-Professions-Regulatory-Bodies-Act-Part-One-AHPC.pdf`

## 7. Hosting options

| Option | Region | Configuration | Estimated monthly cost | Median latency from Ghana | Backups | Verdict |
|---|---|---|---:|---:|---|---|
| **Azure South Africa North** | Johannesburg | App Service Linux B1 + PostgreSQL Flexible B1ms | ~$37 plus storage/tax | 85.6 ms | Managed automated backups, PITR, free up to 100% provisioned storage | **Recommended pilot** |
| **AWS Cape Town** | `af-south-1` | EC2 t4g.small + RDS PostgreSQL db.t4g.micro, single-AZ | ~$40-60 | 62.7 ms | RDS automated backups, PITR, free up to provisioned storage | **Latency alternative** |
| **Render Frankfurt** | Frankfurt | Pro workspace + 1 GB web service + 1 GB Postgres | ~$69-80 plus storage | ~105-109 ms | PITR, managed snapshots | **Simplest ops, higher latency/cost** |
| **Hetzner Germany** | Falkenstein/Helsinki | CPX22 2 vCPU/4 GB + BX11 1 TB Storage Box | ~EUR 20 plus backups/VAT | ~105-109 ms | Self-managed snapshots and offsite Storage Box | **Cheapest, highest ops burden** |
| **Cloudflare Pages** | Global, Accra `ACC` PoP | Static React frontend | $0 | Edge-local | Not applicable | **Recommended frontend** |
| **Google Cloud `africa-south1`** | Johannesburg | Cloud Run + Cloud SQL | ~$40-70, unverified | 82.5 ms (label caution) | Managed if Cloud SQL confirmed | **Optional fifth option** |

- **AWS Cape Town details:** Lightsail is **not available** in `af-south-1`; official Lightsail docs list 19 regions and exclude Cape Town. Use EC2 + RDS. RDS `db.t4g.micro` is $0.021/hr (~$15.33/mo), `db.t4g.small` $0.041/hr; gp3 storage is $0.151/GB-month single-AZ, so 20 GB is ~$3.02. Multi-AZ doubles DB cost. EC2/EBS/IPv4 push the estimate to ~$40-60; exact EC2 prices were not captured.
- **Azure details:** App Service B1 is $0.0243/hr (~$17.74/mo), B2 ~$35.55/mo. PostgreSQL Flexible B1ms is $0.0215/hr (~$15.70/mo) plus storage. B1/B1ms is enough for one pharmacy; B2/B2s is the safer production starting point.
- **Render details:** Hobby $0 + compute, Pro $25/mo, Scale $499/mo. Postgres $6/256 MB, $19/1 GB, $40/2 GB; PITR included; storage $0.30/GB; 5 GB bandwidth on Hobby, 25 GB on Pro. Free Postgres is not suitable for production.
- **Hetzner details:** CX23 2 vCPU/4 GB/40 GB is EUR 5.99/mo excl VAT but showed "currently not available" at capture. CPX22 is EUR 16.99/mo. BX11 1 TB is EUR 3.20/mo with 10 snapshots. Self-managed PostgreSQL, Redis, backups, patching, and monitoring.
- **Cloudflare details:** Pages free plan includes unlimited bandwidth/requests, 500 builds/month, 100 custom domains. `ACC` is live in Accra. R2 Standard is $0.0185/GB-month for new subscriptions from 2027-01-01, egress free; suitable for encrypted offsite dumps.
- **Excluded:** Fly.io JNB is closing; Managed Postgres moves to Frankfurt from 2027-01-15, other workloads 2027-02-01. Aiven and Supabase have no Africa region.

Sources:

- `https://docs.aws.amazon.com/lightsail/latest/userguide/understanding-regions-and-availability-zones-in-amazon-lightsail.html`
- `https://aws.amazon.com/rds/postgresql/pricing/`
- `https://azure.microsoft.com/en-us/pricing/details/postgresql/flexible-server/`
- `https://render.com/pricing`
- `https://www.hetzner.com/cloud/cost-optimized/`
- `https://fly.io/changelog/2027-region-consolidation/`
- `https://pingcloud.io/best-region-by-country/ghana/`
- `https://cloudflare.manfredi.io/en/pops/acc/`

## 8. Recommended architecture

- **API and database:** Azure South Africa North, App Service Linux B1 for pilot, PostgreSQL Flexible B1ms, private networking where available, TLS enforced, daily backups with PITR, 7-day minimum retention.
- **Frontend:** Cloudflare Pages, static Vite build, custom domain, strict CSP, HSTS, `Referrer-Policy`, `Permissions-Policy`. No patient data is stored in the static layer.
- **API origin:** direct HTTPS to Azure or through Cloudflare proxy with WAF. If using Cloudflare proxy, keep the API origin locked to Cloudflare and preserve client IP handling.
- **Backups:** Azure automated backups plus nightly encrypted logical dumps to R2. Test a restore before go-live. Keep a local encrypted export at the pharmacy for Act 857 retention.
- **Why Azure:** managed app and database, backups included, least ops, ~$37/month, 85.6 ms median from Ghana. AWS Cape Town is 23 ms faster but adds VPC, EC2, RDS, and patching work for a single pharmacy. Render is simpler but costs more and adds ~20 ms. Hetzner is cheapest but makes the operator the DBA.
- **Scaling trigger:** move to B2/B2s or AWS Cape Town if p95 API latency exceeds 500 ms, CPU exceeds 60% sustained, or the pilot adds branches.

## 9. Pilot rollout and release gates

1. Fix P0 code issues: browser checkout, browser sync shutdown, sync-recovery tenant/branch scoping, `/auth/register`, lockout.
2. Add tests: two-org sync-recovery denial, two-org registration denial, PostgreSQL lockout inside/outside window, browser sale end-to-end, browser prescription flow.
3. Harden production config: CORS origin, Redis rate limiting, docs disabled, CSP/headers, proxy trust, Alembic head, backup restore drill.
4. Provision Azure and Cloudflare Pages in a staging environment, seed a disposable pharmacy, run migrations from empty, and run UAT with one cashier.
5. Obtain written positions: DPC registration and cross-border disclosure, Pharmacy Council ePharmacy scope confirmation, Act 857 local retention process, FDA controlled-drug position.
6. Measure latency and error rate from the pharmacy ISP for 7 days. Gate: p95 API response under 500 ms, sale POST under 1 second, no 5xx spike.
7. Go/no-go review. Rollback: keep the previous database backup and a tested restore command; no production cutover without a restore rehearsal.

## 10. Decision and next action

**Approve Azure South Africa North + Cloudflare Pages as the pilot target and authorize the P0 fix branch.** The first code change should be the browser-only checkout path, followed immediately by the two tenant-isolation fixes, because those are release-blocking regardless of hosting provider.

If the exact 10 section headings were fixed in the original brief, this document's sections map to them one-to-one and can be relabeled without changing findings.
