# CAP 360 — Development TODO

> Track every task across all 4 phases. Check off items as they are completed.
> Spec source of truth: `PRD.md`, `ARCHITECTURE.md`, `API-SPEC.md`, `DATABASE-SCHEMA.md`, `modules/M*.md`
> Reconciled against the actual codebase 2026-08-30 — most of this file predated real
> implementation and had drifted badly (wrong package names, "missing" endpoints that have long
> existed, a mobile app scaffold that was never created). See `REVIEW.md` for the full audit.
> Updated again 2026-08-31: Keycloak was removed and replaced with self-hosted auth.

---

## Legend
- `[x]` Done
- `[ ]` To do
- `[~]` Partially done / stubbed

---

## Scaffold & Infrastructure

- [x] Turborepo monorepo (`turbo.json`, `pnpm-workspace.yaml`)
- [x] Shared packages: `@cap/config`, `@cap/types`, `@cap/database` (renamed from `@cms/*` in the CAP rebrand)
- [x] Root `.env.example` with all required variables
- [x] `packages/database` — Prisma schema, seed, client export
- [x] Docker Compose dev stack (postgres:16 on 5434, redis:7 — no `keycloak` service since 2026-08-31)
- [x] `infra/docker/api.Dockerfile` + `web.Dockerfile`
- [x] GitHub Actions CI/CD pipeline (`.github/workflows/ci.yml`)
- [x] ~~Keycloak realm import file~~ — moot; `infra/keycloak/` deleted along with Keycloak itself
- [ ] Kubernetes manifests (`infra/k8s/`) — not started; no production deployment target yet
- [ ] `docker-compose.prod.yml` — not started
- [x] Pre-commit hooks — `husky` + `lint-staged`, per-package `lint`+`typecheck` gated on staged-file globs
- [x] `CONTRIBUTING.md` — exists, root of repo

---

## Performance Observability (cross-cutting)

- [x] `AsyncLocalStorage` request context, `PerformanceInterceptor` (`[PERF]`/`[SLOW]` logging + `X-Request-*` headers)
- [x] Prisma slow-query logging (>100ms)
- [x] `usePerfStore` + `PerfPanel` dev overlay on the frontend
- [x] `WebVitals` component, `@next/bundle-analyzer`, Turbopack dev server
- [x] BFF endpoints: `GET /bff/patient-screen/:id`, `GET /bff/billing-summary`, `GET /bff/staff`
- [x] N+1 fixes: appointment reschedule's reminder-cancellation loop, patient create's phone+NIF checks (both `Promise.all`)

See `PERFORMANCE_UPGRADES.md` for the full list.

---

## Phase 1 — Foundation

### M1 — Smart Appointment Engine

**Backend**
- [x] `GET /appointments/availability`, `GET /appointments`, `GET /appointments/:id`, `POST /appointments`
- [x] `PATCH /appointments/:id/status`, `PATCH /appointments/:id/reschedule`
- [x] `GET|POST /appointments/waitlist`
- [x] BullMQ `reminders` queue (48h/24h/2h), Socket.io `appointment:created`/`appointment:updated`
- [x] Staff + Services modules with full CRUD (`GET /staff`, `GET /services`, etc.)
- [x] Redis-backed conflict locking — every 30-min grid bucket an appointment spans, per staff member **and per room** when one is assigned
- [x] `getAvailability`/`create()` honor clinic business hours, `PublicHoliday` (recurring + one-off), and approved `LeaveRequest` — previously only `create()` checked hours at all, and leave/holidays weren't checked anywhere
- [x] Room/equipment double-booking conflict detection (own conflict query + own Redis lock buckets, mirroring the staff-conflict pattern)
- [x] Recurring appointments (`POST /appointments/series`) — `AppointmentSeries` model, daily/weekly/monthly with configurable interval, ends on a fixed count or a date, pre-generated best-effort occurrences, idempotency-key protected
- [x] Idempotency keys end-to-end for booking (client-generated, replay-safe)
- [x] Extensive unit test suite (`appointments.service.spec.ts`, `appointments.repository.spec.ts` — availability, conflicts, holidays/leave, rooms, series)
- [x] ~~Leave request submission/approval endpoints — nothing can create or approve one via the API~~ — corrected: `POST /staff/me/leave-requests`, `GET /staff/leave-requests`, `PATCH /staff/leave-requests/:id` all exist and work; this line was stale
- [x] Reminders now actually send (2026-09-25): the `reminders` queue consumer was a log-only stub; jobs now go to the `notifications` queue's `handleReminder` (consent-checked, skips cancelled). Still plain text → only delivers inside Meta's 24h window until templates are approved
- [ ] Reminder channel is hardcoded to WhatsApp regardless of the `ReminderChannel` enum having SMS/email options — needs real SMS-sending infrastructure (none exists) before this can be fixed

**Frontend**
- [x] Appointments calendar page (FullCalendar week/day/month view) with staff/service dropdowns (not raw UUID inputs)
- [x] New appointment form, incl. a "make recurring" toggle (frequency/interval/end-condition)
- [x] Drag-and-drop reschedule (move only; resize disabled — the API has no concept of changing duration via reschedule)
- [x] Appointment detail modal with status-transition buttons
- [x] Dedicated waitlist view page — "Lista de Espera" tab on `/appointments`, backed by `PATCH /appointments/waitlist/:id` (waiting → notified → booked/expired); the list endpoint was already scoped to `status: "waiting"` only, widened to also include `"notified"` so a contacted patient doesn't silently vanish from the view before they're actually booked
- [x] Formal check-in workflow UI for reception — "Hoje" quick-filter + inline one-click Check-in action in the list view, instead of opening the detail modal for the common case

---

### M2 — Patient CRM

**Backend**
- [x] Full CRUD, search (name/phone/NIF), pagination, soft delete, timeline, notes
- [x] `nif` and `dateOfBirth` encrypted at rest (AES-256-GCM); `nif` has a blind-index hash for exact-match search
- [x] Phone normalization validates the +238 country code (previously just stripped characters); the rule now lives in a shared `normalizeCaboVerdePhone` helper (`@cap/types`) that both the service and the forms' Zod schema use
- [x] Form validation (REVIEW.md §5.1) — shared `dateOfBirthSchema` (no future dates, year ≥ 1900), `nifSchema` (exactly 9 digits), `caboVerdePhoneSchema` in `@cap/types`; used by `Create/UpdatePatientSchema` + `PublicBookingSchema`; `max={today}` + format hints on the 3 patient forms
- [x] NIF/phone uniqueness races (create and update) surface as `409 Conflict`, not a raw `500`
- [x] `findOrCreateByPhone` (public booking path) no longer hardcodes `consentGiven: true` — requires the real value from the caller
- [x] Right to erasure: soft-delete nulls every direct-PII field, not just `deletedAt`
- [x] ~~`POST /patients/:id/documents` (upload) — only a download-URL endpoint exists~~ — corrected: `POST`/`GET /patients/:id/documents` both exist (`patients.controller.ts`), wired to `DocumentsService.upload()`/`listByPatient()`; this line was stale. Frontend panel still didn't exist — added this pass.
- [x] `GET /patients/:id/notes` (list) — added, with `staffAuthor` included; frontend panel added (see below)
- [ ] Patient-initiated consent management (view/download own consent record) — consent is currently staff-managed only
- [x] Tagging system — `Patient.tags` (`String[]`, Postgres native array, `@default([])`), storing
  codes from a new "TAG_PACIENTE" Parametrizacao group (VIP/Crónico/Novo seeded), not free text —
  reuses the existing Parametrizações admin UI for managing the catalogue, no new admin screen. Not
  cleared on right-to-erasure (like `gender`, not identifying on its own).

**Frontend**
- [x] Patient list page, profile page (via BFF), new patient form, **edit patient form** (`/patients/[id]/edit`)
- [x] Document upload panel on patient profile — `PatientRecordsPanel.tsx`, type-select + upload + download-URL round-trip, live-verified
- [x] Notes panel with add-note form on the patient profile page — same component, live-verified with real author attribution
- [x] Patient tag editor + display — `TagPicker`/`TagBadges` (`components/ui/tag-picker.tsx`), a
  chip-toggle multi-select against the "TAG_PACIENTE" Parametrizacao group. Wired into all 3 patient
  create/edit forms (`/patients/new`, the list page's "Novo Paciente" modal, `/patients/[id]/edit`)
  and displayed as pills on the patient list row and the profile header. Live-verified end-to-end
  against the running API: PATCHed a real patient's tags, confirmed the round trip, reverted.
- [x] Patient search as autocomplete in the booking form — the "Nova Marcação" modal's patient
  `<select>` only ever loaded the first 100 patients (`/api/patients?limit=100`, no query), so any
  patient outside that page was silently unbookable from this, the primary booking entry point
  with no `patientId` prefill. Replaced with a debounced (`useDebouncedValue`, 300ms) search-as-you-
  type combobox against the existing `/api/patients?q=` endpoint, mirroring the pattern already
  proven in `HealthPlanDetailBody.tsx`'s "Adicionar Membro" search. No backend change.

---

### M6 — Billing & Invoicing / Financeiro

**Backend**
- [x] Invoice CRUD, sequential numbering, line items, payment recording with a draft→issued→partially_paid→paid state machine
- [x] PDF receipt generation (`generateReceiptPdf`, `pdfkit`) + R2 upload, with a placeholder-URL fallback when R2 isn't configured
- [x] Auto-create draft invoice when an appointment's status → `completed`
- [x] `recordPayment` runs insert+resum+status-update in one transaction, with a guard against `amountPaid` exceeding the invoice total
- [x] `POST /invoices/:id/cancel` — rejects an already-paid invoice, idempotent on already-cancelled, voids or reverses the invoice's fiscal documents at DNRE (FDC event / credit note) in the same transaction
- [x] Overdue-invoice detection — a pre-existing weekly job already emailed a digest of overdue invoices, but nothing ever set that status; it now marks `issued`/`partially_paid` invoices past `dueDate` as `overdue` first
- [~] E-Fatura direct integration with DNRE (`modules/M6a-efatura-direct-integration.md`): signed XML (XAdES-BES), OAuth2 + PKCE, FTE/FRE/TVE + RCE per payment, FDC/NCE voids, gap-free numbering, sweeper — validated against the official XSD and sample documents; **not yet exercised on Homologação**, offline/contingency mode not implemented, IVA/exemption treatment to confirm with the accountant — **may be replaced by the Techplace transport below**
- [~] **E-Fatura through Techplace** (`modules/M6b-efatura-techplace.md`; api.techplace.cv, a CV invoicing vendor that reports to
  DNRE for us) — phase 1 built 2026-10-06 behind `EFATURA_PROVIDER=techplace` (default `dnre`, so nothing changes until it is set);
  replaces DNRE-direct only after Gate B. **Probed live 2026-12-01: no sale accepted yet** (HTTP 500). Its public API has no credit note, void,
  DNRE status/IUD, QR or webhook, and `/fatura/sincronizador` records one full payment only.
  - [x] Phase 1: Fatura-Recibo / Talão de Venda issue path, customer + product registration, unpaid Faturas / receipts / credit
    notes / voids parked as `TECHPLACE_UNSUPPORTED`, total read back from `GET /venda/id`, a lost answer is never auto-resent
    (`TECHPLACE_UNCERTAIN`), settings card + "Testar ligação", tests (mapper, client, service)
  - [x] Live probe (2026-12-01) and the fixes it forced: `tipoFatura` is the type's record id, a sale without a NIF goes to a
    "Consumidor Final" customer, the login is optional (`TECHPLACE_TOTAL_UNCHECKED` when the total cannot be read back)
  - [ ] **Techplace: `/fatura/sincronizador` answers HTTP 500** — send the drafted message (500, API login, unauthenticated
    write routes, DNRE setup)
  - [x] Rehearsal from the CAP360 screens (2026-12-01): works up to Techplace's 500
  - [x] A retry on a later day no longer treats a paid invoice as unpaid
  - [ ] Run one real invoice from the CAP360 screens once the 500 is solved
  - [ ] A late send is dated the day it is sent: ask Techplace for a sale-date field, confirm with the accountant
  - [ ] **Send the 14 questions to Techplace** — Gmail draft to techplace.cv@gmail.com saved 2026-10-07, not sent when this was
    written. 1–8 block the first live sale, 11 blocks Gate B
  - [ ] Get a Techplace test entity + credentials (API key and/or login, entity id, user id, `FR`/`TV` codes, payment-method and
    condition ids, IVA/unit ids); issue one Fatura-Recibo and one Talão on it, and confirm the four assumptions the code makes:
    `preco_unid` tax-inclusive, `desconto_financeiro` an amount, `cliente_externo` = the patient's NIF, one payment method per sale
  - [x] **Create the e-Fatura series for CAPCV on the clinic's PE account (efatura.cv) and enter it in Ilhapay
    (`Nº de Série`)** — until then Ilhapay refuses to create any document ("definir uma série … conta no portal PE"). Checked
    2026-10-08 (`ilhapay.techplace.cv`, login `atendimento.psi`, read-only; see M6b): the PE account is still needed, so
    Techplace does **not** remove that step. Series 2026 exists since 2026-12-01; LED code and access credentials are still
    empty, so nothing reaches DNRE. Still open (Q1): does the clinic also need its own ICP-CV certificate?
  - [ ] Get the API side of CAPCV from Techplace: an api-key or CAIXA operator user + the entity/user uuids (the Ilhapay login
    is rejected by `api.techplace.cv/auth`), and confirm a sale posted to the API shows up in Ilhapay (credit notes, receipts
    and debit notes exist in the Ilhapay UI but not in the public API — Q11)
  - [ ] Phase 2: bring the DNRE outcome back (IUD, QR, PDF) by polling or a signed webhook (Q3); until then a sale reads
    "Emitida", not "Autorizada"
  - [ ] Phase 2: unpaid Fatura + one receipt per later payment without an open cash-register session (Q10)
  - [ ] **Gate B:** credit note + void against Techplace (Q11); until then voiding a sale already reported is done by hand in
    Techplace (the void parks as `TECHPLACE_UNSUPPORTED`)
  - [ ] After Gate B: delete DNRE-direct (`dfe/`, `efatura-auth|client.service.ts`, `test/fixtures/efatura-xsd`, the DNRE config
    fields and settings UI, `efatura_counters`, the signed-XML columns, the `EFATURA_PROVIDER` switch), check prod holds no
    fiscal data first, and rewrite `M6a` into the Techplace module doc
  - [ ] Data protection: a data-processing agreement with Techplace (Q14) — it becomes a processor of patient name, NIF and
    service names; reflect it in `SECURITY.md` §7 (patient data privacy) and its "e-Fatura credentials" section
  - [ ] Known limit: if product registration answers "already exists" the product id cannot be read back — set
    `services.techplaceProductId` by hand, and add a lookup once Techplace documents one
  - [ ] Before enabling anywhere: set `EFATURA_PROVIDER=techplace` (+ optional `TECHPLACE_BASE_URL`) in the API env — the
    `20261007000000_efatura_techplace` migration is already on dev and staging (see M7 note below)
- [x] Price-override visibility (logged when an admin bills at a price other than the catalogue) + admin-only RBAC gate on who can override
- [x] Financeiro module (not in the original design): Despesas (expenses, approval workflow, receipt upload), Entradas (manual income), Overview (`GET /financeiro/summary`)
- [x] Financeiro Overview niche additions: receivables (outstanding/overdue invoices, a current snapshot), revenue by payer type (private vs. health-plan/company), revenue by service, no-show financial impact — all read from existing `Invoice`/`InvoiceItem`/`Appointment` data, no new tables
- [x] ~~Server-side price floor (a hard minimum below catalogue price, independent of the admin-override gate)~~ — corrected, this line was stale: `create()` requires `priceOverrideReason` whenever an admin bills below catalogue (`billing.service.ts`); REVIEW.md §1.3 already documents this as fully fixed
- [x] ~~Invoice-to-health-plan linkage (`health_plan_id` on invoices was never implemented)~~ — corrected: `Invoice.healthPlanId` exists and is now actually read (the new payer-type breakdown above), this line was stale
- [x] Payment-to-staff attribution — `Payment.recordedById` (FK to `Staff`), set from the authenticated caller in `POST /invoices/:id/payments`; previously no field existed at all
- [x] Invoice cancellation now requires a `reason` (`CancelInvoiceSchema`, min 3 chars) and writes a semantic before/after audit diff (status + reason), not just the generic "POST" row the interceptor already logged
- [x] Faturas Pagas listed as Entrada — `GET /financeiro/entradas/faturas` projects paid-invoice
  `Payment` rows into an Entrada-shaped row (description, billed-service category, amount, date,
  payer type), derived on read rather than duplicated into the `Income` table. `getSummary()`'s
  totals/monthly-chart already counted these payments before this addition — only the Entradas
  *list* was missing them.
- [x] Outstanding balances by patient — `GET /financeiro/saldos` (all patients with a balance,
  sorted by amount owed) and `GET /financeiro/saldos/:patientId` (one patient's balance + the
  invoices behind it), grouping the same issued/partially_paid/overdue invoices `receivables`
  above already summed clinic-wide, just per patient instead.
- [x] **Fixed (2026-09-27).** Receptionist got a `403` completing the exact invoice Nova Fatura
  invites them to create: billing an uncatalogued service auto-creates a `Service` and links a
  `TIPO_SERVICO` Parametrizacao entry to it, but both `POST /services` and `PATCH
  /parametrizacao/:id` are admin-only — a receptionist (who has full `Create invoice` permission
  per `ROLES-PERMISSIONS.md` §3.4) hit a dead end with no way to self-recover. Rather than
  loosening the general admin-only catalog/parametrização endpoints (too broad a grant — a
  receptionist shouldn't get blanket rights to edit any Parametrizacao group), added a narrow,
  billing-scoped `POST /invoices/draft-service` (`BillingService.createDraftService`, gated by the
  controller's own `@Roles("admin", "receptionist")`) that does both steps as one atomic action.
  TDD: 2 new tests. Live-verified against the running API: created a real Parametrizacao entry
  with no linked service, called the new endpoint, confirmed the Service was created *and* the
  entry's `codigo` was linked back — cleaned up after.

**Frontend**
- [x] Invoice list with status filters + KPI cards, invoice detail with payment recording
- [x] Financeiro tabs (Overview / Entradas / Despesas / Faturas) — Entradas now has a "Faturas
  Pagas" sub-tab (read-only, paginated) alongside the pre-existing manual-entries table
- [x] Financeiro Overview date-range selector (this month / last 3 months / this year / custom) — previously hardcoded to Jan 1 of the current year with no way to change it
- [x] ~~New invoice form (`/billing/new`) — invoices are currently only created automatically (appointment completion), not manually from a form~~ — corrected, this line was stale: `billing/new/page.tsx` is a real form posting to `POST /invoices`
- [x] Cancel-invoice UI — the backend endpoint existed but nothing in the frontend called it; added a "Cancelar Fatura" button on the invoice detail page with the app's standard two-step inline confirmation + required reason textarea, plus a cancelled-invoice banner showing the reason/timestamp
- [x] Payment history now shows who recorded each payment ("registado por …") when `recordedBy` is present
- [x] "Saldos em Aberto" tab (per-patient outstanding balance, sorted by amount owed) + a matching
  panel on the patient profile page (that patient's own balance, linking to each unpaid invoice)
- [x] **Fixed (2026-09-27).** Patient picker in both invoice-creation flows (Nova Fatura's modal
  and `/billing/new`) was a `<select>` fed by `/api/patients?limit=100` — the same silently-capped
  pattern already fixed for appointment booking (M2 above). Extracted that fix's `PatientPicker`
  into a shared `components/ui/patient-picker.tsx` (debounced search-as-you-type,
  `/api/patients?q=`) and reused it in both places, and in the appointments booking modal it
  originated from — one component instead of three near-identical copies.
- [x] **Fixed (2026-09-27).** Payment-amount field on the invoice detail page went blank after
  recording a partial payment instead of re-filling with the new (reduced) balance — its
  `defaultValue` only ever applied on first mount. Now a `useEffect` re-syncs the field to the
  invoice's current balance whenever it changes, so the next payment's amount is always pre-filled
  correctly instead of risking a mistyped figure on money.
- [x] **Fixed (2026-09-27).** A doctor completing a consulta from **Records** (their normal
  workflow, not Appointments) whose auto-draft-invoice step failed had no way to retry — the
  warning was a transient toast, and the appointment left the "Check-in Feito" list the moment it
  was completed either way, making the missing invoice invisible. Added a persistent banner
  (visible across both Records tabs) listing any invoice that failed this session, each with a
  "Gerar Fatura" retry button hitting the same `/api/appointments/:id/invoice` endpoint the
  Appointments page's own retry button already used.
- [x] **Fixed.** `/billing/new` (multi-line-item manual invoice form) was real and working but
  unreachable — no `<Link>` anywhere pointed at it, only an e2e spec did. Functionally distinct
  from Nova Fatura's modal (multiple catalogue line items vs. one parametrização-driven item), so
  kept as a second, explicit option rather than replacing the modal: a "Fatura com Vários Itens"
  link next to the "Nova Fatura" button on the Faturas tab. Its 100-patient cap and a `pt-PT` vs.
  the rest of the app's `pt-CV` locale mismatch were also fixed.

---

### Cross-cutting — Phase 1

- [x] `@cap/types` — `Staff`, `Service`, `Room`/appointment types and Zod schemas all exist
- [x] API rate limiting (`@nestjs/throttler`) — global default 300 req/min, public routes overridden to 60 req/min
- [x] Request/performance logging (`PerformanceInterceptor`)
- [x] Unit test suite (Jest) — 427 tests across guards, interceptors, services, repositories (27 spec files)
- [x] **Self-hosted auth (2026-08-31, replaces Keycloak)**: argon2id password hashing, Redis-backed
  sessions (httpOnly/Secure/SameSite=Lax cookie), per-IP + per-account login rate-limiting/lockout,
  forgot/reset/change-password flows — `AUTH_BYPASS=true` dev bypass preserved, fails safe (requires
  the literal value, not just "unset")
- [x] Auth flow in Next.js (`middleware.ts`, checks the session cookie directly — no more
  Authorization-header translation, since the API now reads the cookie itself)
- [x] API client in Next.js (`/api/*` rewrite proxy to the NestJS API)
- [x] Integration test suite against a real dev DB (`supertest`, `apps/api/test/integration/`) — 4 specs / 9 tests covering booking conflict, patient erasure, invoice payment, staff admin-set password→login→"Alterar senha" (sessions ended); see `Docs/TESTING.md` §4
- [x] Sentry integration — wired in both `apps/api/src/main.ts` and `apps/web`'s `instrumentation(-client).ts`, no-op until `SENTRY_DSN`/`NEXT_PUBLIC_SENTRY_DSN` are set (no real DSN configured yet)

---

## Phase 2 — Communication

### M3 — WhatsApp Integration — 🟢 Phase 1 inbox built (2026-09-19), bot FSM not started
Working checklist: [WHATSAPP_CHECKLIST.md](WHATSAPP_CHECKLIST.md).
- [x] Signed webhook (`GET` verify handshake, `POST` with `X-Hub-Signature-256` HMAC check), inbound dedupe on Meta message id, delivery-status callbacks
- [x] `whatsapp_conversations` / `whatsapp_messages` (bodies AES-256-GCM encrypted), patient linked by normalized phone
- [x] Inbox API + real `/whatsapp` page: list, thread, reply (24h-window enforced, idempotent), assign, resolve, manual patient link, live updates
- [x] "1"/"SIM" reminder reply auto-confirms the single pending appointment; everything else goes to a human
- [x] Patient erasure deletes their WhatsApp conversations
- [ ] Meta prerequisites (verified WABA, approved templates, public webhook URL) — not code
- [ ] Reminders as approved templates (plain text only delivers inside the 24h window)
- [ ] Bot FSM (booking, exam results, plan query), SLA timers, quick replies, closure message on Resolve
- [ ] Playwright e2e for the inbox

### M4 — Health Plan Management

**Backend**
- [x] Plan products, company linkage, patient subscription — all implemented (`health-plans.controller.ts`)
- [x] ~~Utilisation counter — `usageCount` column exists, nothing increments it~~ — corrected: `AppointmentsService.updateStatus()`'s completed branch calls `healthPlansService.incrementUsage()`, unit-tested; this line was stale
- [x] ~~Expiry notification job (30/15/7 days)~~ — corrected: `NotificationsProcessor.handleHealthPlanExpiring()` exists, scheduled daily at 08:00 (`notifications.service.ts`), 4 tests; this line was stale
- [x] Co-pay/coverage discount — `HealthPlansService.getActiveCoverage()` (active plan+product,
  unexpired, `coverageRules.coverage` > 0, **and now also `sessionsRemaining` not exhausted** — see
  the membership/sessions item below) + `BillingService.applyHealthPlanDiscount()` apply the
  patient's coverage % as a negative line item on invoice creation and on the appointment-completion
  auto-draft alike; invoice gets linked to that `healthPlanId` when the caller didn't already supply
  one. 14 new unit tests (`billing.service.spec.ts`, `health-plans.service.spec.ts`).
- [x] Renewal — `POST /health-plans/:id/renew` (admin, receptionist), manually staff-triggered (no
  scheduled auto-renew job — see decision note below). Extends `endDate` by the product's own new
  `durationMonths` field (1/3/6/12 months, `@default(1)` for every pre-existing product), from
  whichever is later, the plan's current `endDate` or today, and reactivates a lapsed (`active:
  false`) plan. Rejects (`400`) renewing a plan whose product has been deactivated. Writes a
  before/after audit diff, same mechanism as `BillingService.cancel`. 5 new unit tests
  (`health-plans.service.spec.ts`) + a dedicated integration spec
  (`health-plan-renewal.integration-spec.ts`, 3 tests) against the real dev DB.
  > **Scope decision:** a scheduled daily auto-renew job (mirroring the expiry-notification cron)
  > was considered and explicitly rejected in favor of a manual endpoint — renewal has billing
  > consequences (a fresh plan-period, implicitly a fresh charge), so staff confirm it rather than
  > it happening silently overnight. "Auto-renew logic" in this file's title now means "the logic
  > that computes a renewal," not "an automatic scheduler."
- [x] ~~`HealthPlan`/`HealthPlan` list responses now include `holderPatientName`...~~ — superseded
  (2026-09-13): `holderPatientId`/`holderPatientName` are gone entirely, replaced by a real
  `members[]` array (see membership item directly below); every plan response now flattens
  `members[].patient.fullName` into `patientName` per member, still zero extra queries.
- [x] **Real membership model** (2026-09-13) — new `HealthPlanMember` join table
  (`healthPlanId`, `patientId`, `addedAt`, `removedAt`) replaces the old `HealthPlan
  .holderPatientId`/`Patient.healthPlanId` pair entirely (both dropped in a destructive `db push`
  once every call site was migrated). `POST /health-plans/:id/members` and `DELETE
  .../members/:patientId` (admin, receptionist); a patient may hold only one active membership at a
  time (409 otherwise), `HealthPlanProduct.maxMembers` is now actually enforced (400 if exceeded),
  and removal is soft (`removedAt`) and idempotent. `POST /health-plans` now takes an optional
  `memberPatientIds[]` instead of `holderPatientId`, creating the plan and its members in one
  transaction. Also new: `HealthPlanProduct.sessionsPerCycle` / `HealthPlan.sessionsRemaining` — a
  shared session pool per plan (not per member), decremented once per completed appointment for any
  member (`HealthPlansService.recordSessionUsage`, replacing the old unconditional
  `incrementUsage`) and refilled to the product's current `sessionsPerCycle` on renewal. The
  frontend's "a expirar" threshold now also reacts to ≤5 sessions remaining, not just a 5-day
  (previously 30-day) date window — separate from the unchanged 30/15/7-day notification cadence.
  Full rewrite of `health-plans.service.spec.ts`/`.repository.ts`, plus updated
  `appointments.service.spec.ts`, `notifications.processor.spec.ts`, `analytics.service.spec.ts`,
  `patients.service.spec.ts`; new `health-plan-members.integration-spec.ts` and
  `health-plan-members.spec.ts` (e2e); `health-plan-renewal.integration-spec.ts` extended with a
  full session-lifecycle test.
- [x] **Seguradora field on products** (2026-09-14) — `POST/PATCH /health-plans/products` now
  carries `coverageRules.seguradora`, a required insurer tag picked from a `<select>` sourced from
  parametrização group `TIPO_SEGURADORA` (mirrors the existing "Tipo" field/`TIPO_PLANO_SAUDE`
  pattern). Enforced server-side (`400` if missing on create) in `HealthPlansService.createProduct`,
  stored inside the existing untyped `coverageRules` JSON — no schema change. Editable afterward via
  the product's "Gerir" modal (previously read-only). This label now always means this tag — it
  **replaces** the old "Seguradora" row in that same modal, which actually displayed the product's
  real `companyId`/`Company` link; that relation is untouched in the schema/backend, just no longer
  shown anywhere in the product UI. The `TIPO_SEGURADORA` parametrização group turned out to already
  exist on the dev DB (created manually by clinic staff — GARANTIA/IMPAR/ALIANÇA); the seed script
  was updated to match those real values instead of a guessed placeholder set.

~~Bug found while building the renewal endpoint above (2026-09-12): `HealthPlansRepository
.nextPlanNumber`'s two-argument advisory lock — `pg_advisory_xact_lock(${NAMESPACE}, ${year})` with
no explicit cast — 42883s against real Postgres ("function pg_advisory_xact_lock(bigint, bigint)
does not exist"), because Prisma's pg driver binds plain numeric placeholders as `bigint` and
Postgres has no two-argument `bigint` overload, only the two-argument `int` one. Every unit test for
this method passed (fully mocked, never touches real Postgres), so this shipped invisibly — the
integration test suite (below) would have caught it immediately, but every integration spec was
itself broken (see Testing section) until this same pass, so nothing ever actually exercised
`createPlan()` without a caller-supplied `planNumber` against a real database.~~
**Fixed** — explicit `::int` casts on both lock-key arguments
(`pg_advisory_xact_lock(${NAMESPACE}::int, ${year}::int)`).

**Frontend**
- [x] Browse products, subscribe/change/remove plan from the patient profile
- [x] Company management (create/edit/deactivate/reactivate) — **Gestão de Acesso → Organização**,
  the first frontend for the `Company` entity/`/companies` API, which existed backend-only until now.
  Not a corporate HR portal (see below) — this is admin-side company-record management only.
- [x] Dedicated health plans list/detail pages — `/health-plans` is now tabbed (**Produtos**, the
  pre-existing product-catalogue/KPI page, now also showing a real member-count KPI and
  "Sessões por Ciclo"/"Máx. Membros" fields; **Planos**, new — every plan instance, with search +
  status filter pills [Ativo/A Expirar/Expirado/Inativo, computed client-side from
  `active`+`endDate`+`sessionsRemaining`] and a "Membros"/"Sessões" column) plus a new
  `/health-plans/[id]` detail page (mirrors `billing/[id]`'s thin-wrapper-around-a-shared-body
  pattern) showing one plan's full detail with its own "Renovar Plano" action **and** a "Membros"
  card (list, add via debounced patient search, inline two-step remove).
  > **2026-09-13 update:** the quick "Renovar" action on the Planos list row, and the one
  > previously added to the patient-profile `PlanModal`, were both **removed** — renewal now lives
  > only on the plan detail page, by explicit decision (see membership item above). The patient
  > profile's plan badge still links to `/health-plans/[id]`, and the `PlanModal` gained a "Ver
  > Plano" link there instead of its own renew button. New "Ciclo de Renovação" field on the
  > product create form sets `durationMonths` (defaults to monthly if left alone).
- [ ] Corporate HR self-service portal (Phase 4) — still nothing lets a `corporate_hr` account log in
  and self-serve; Organização doesn't change this, it's an admin tool

~~Known bug: `planNumber` is client-computed (count+1), not a DB sequence — a race between two
concurrent "add plan" submissions can collide on the unique constraint and surface as a raw `500`.~~
**Fixed** — `planNumber` is now generated server-side (`HealthPlansRepository.nextPlanNumber`), race-safe
via a Postgres advisory lock keyed by product code + year, same pattern as `billing.repository.ts`'s
invoice numbering. Caller-supplied `planNumber` is still honored as-is when provided (now optional).
~~The lock itself was briefly broken (2026-09-12): `pg_advisory_lock`/`unlock` as two separate
top-level Prisma calls don't reliably land on the same pooled connection, so the unlock could
silently no-op while the lock leaked forever on an idle connection — reproduced live, a genuine
deadlock, not a theoretical one. Fixed same day: lock/query/unlock now run inside one
`prisma.$transaction` using `pg_advisory_xact_lock` (transaction-scoped, self-releasing on
commit/rollback), which pins a single physical connection for the whole critical section. Same fix
applied to `billing.repository.ts`'s invoice numbering, which had the identical bug.~~

### M5 — Exam Results Portal — 🟡 stub only (`/exams` hidden from the UI 2026-09-25)
`ExamRequest` exists as a schema stub (self-labelled "Phase 1 stub"), no controller/service at
all. No result field on the model — no `resultR2Key`, no `resultedAt`, no `exam_results` table.
Nothing to time-limit or download.

---

## Phase 3 — Clinical Operations

### M7 — Clinical Records — ✅ built, rewritten for CAP (not the original medical-clinic spec)
Structured session notes (presenting concerns / observations / assessment / plan), a risk-level
flag, prescriptions, and referrals — `clinical_notes`, `prescriptions`, `prescription_items`,
`referrals` tables all real. Access scoped by note authorship (a clinician sees only their own
notes; admin sees everything) rather than a patient-clinician assignment table this app has
nowhere else. See `Docs/modules/M7-clinical-records-emr.md` v2.0 for the full shape — it no longer
resembles the original SOAP/ICD-10 design, which was written before the client became CAP.

- [x] **Doctor register reworked (2026-10-03).** The note used to be written in a modal on the
  patient's profile — a different place from the queue where the checked-in patient appears —
  never linked to the appointment, with no draft, no edit UI, and a worklist that only showed the
  last 100 notes *across all doctors* before filtering to the caller's own. Now: a note editor page
  (autosaved server-side drafts, patient context + previous plan beside the form, quick phrases,
  smart defaults, "Guardar e concluir consulta"), a day queue with per-patient note state, and a
  filtered history. Backend: `ClinicalNote.finalizedAt` (null = draft; migration back-fills
  existing notes), one shared finalize rule, appointment-belongs-to-patient validation, the author
  scope pushed into the query, and `PATCH` now re-checks completeness (the risk-detail re-check the
  old comment promised was never implemented).
  - [x] **Limits closed (2026-10-04).** (1) Quick phrases are admin-editable: four `FRASE_*`
    Parametrizações groups, falling back to a suggested set while empty. (2) History is paged
    (`page`/`limit`, "Carregar mais"). (3) One note per appointment per clinician
    (`@@unique([appointmentId, authorStaffId])`; a repeat POST continues the draft, 409 once final;
    six concurrent first-saves verified → one note). (4) A doctor can switch the day queue to
    "Todos" to cover for a colleague. (5) The app shell is responsive: a drawer sidebar below `lg`,
    and the six routes whose header rows could not wrap (`/appointments`, `/billing`,
    `/health-plans`, `/staff`, `/parametrizacoes`, `/access`) now wrap — guarded by
    `e2e/responsive-shell.spec.ts` (no horizontal overflow at 390 and 820px on 14 routes).
  - [x] **The four open items closed (2026-10-05).**
    1. *Two tabs / last write wins* — every editor `PATCH` carries `expectedUpdatedAt` and is a
       compare-and-set in one statement; a loss is a 409 `NOTE_CHANGED` + the current note, and the
       editor shows "Carregar a versão guardada" / "Manter a minha versão". A repeat create for an
       appointment is now a 409 as well (it used to *continue* the draft, which would have overwritten the
       other tab). Verified live: 6 simultaneous first-saves → 1×201 + 5×409; 2 racing saves → 1×200 + 1×409.
    2. *Covering doctor can't see the colleague's notes* — **decided: option A, "treating today"**: while
       the patient has an appointment today that is `checked_in`/`completed`, any doctor reads the other
       authors' *finalized* notes (never drafts), read-only, lapsing at end of day, audit-marked. Documented in
       `M7` §3.1, `SECURITY.md` §3.1 and `ROLES-PERMISSIONS.md` (whose §3.3/§4.1 still said M7 didn't exist).
       Proven with two real doctor logins in `clinical-note-access.integration-spec.ts`.
    3. *Cramped phone layouts* — measured, not guessed. Making 37 `grid-cols-N` grids responsive was the
       easy part; a stricter check (clipped / squeezed / sideways-scroll, on every tab) then found 20 views
       the old overflow check had passed: tables clipped inside `overflow-hidden` cards (now each in its own
       `overflow-x-auto`), four pages with a fixed-width vertical nav beside the content (billing, health
       plans, settings, parametrizações: now a scrollable tab strip below `lg`), the dashboard's inline
       `1fr 340px` layout, the appointments calendar (one day at a time below 768px), the WhatsApp inbox
       (master-detail below 768px) and a handful of rows that could not wrap. Guarded by
       `e2e/responsive-shell.spec.ts` on 14 routes × every tab at 390 and 820px.
    4. *Topbar* — the two chips are live (unconfirmed appointments in the next 7 days; active plans ending
       within 7 days; admin/receptionist only) and the bell lists them with a dot only when there is
       something; the search box is a real patient combobox. Guarded by `e2e/topbar.spec.ts`.
  - [x] **The smaller open items closed (2026-10-05, second pass).**
    1. *Self-unlock of the "treating today" rule* — the status endpoint now records who checked the patient in
       and who completed the appointment (`checkedInByStaffId` / `completedByStaffId`, migration
       `20261005000200`), and the read rule needs someone *other than the reader* to have done either. Proven with
       two real doctors: B's own check-in and completion (or completing straight from `confirmed`) unlocks nothing;
       reception completing it does; an unknown actor (system caller, or a row from before this) still qualifies.
       The editor says why instead of showing no history. Trade-off accepted: in a clinic with no reception, a
       covering doctor who checks the patient in themself won't see the colleague's notes (admin still does).
    2. *Phone search* — below 768px a search icon opens a bar over the topbar (same combobox, same results list).
    3. */exams and /visits* — still mock-only and unreachable (middleware redirects them). Instead of unverifiable
       UI work on dead pages there is a tripwire in `e2e/responsive-shell.spec.ts` that fails the moment either is
       un-hidden, telling whoever does it to add them to the phone-width check in the same change.
  - [x] **Hardening pass by two parallel agents (2026-10-06).** *Backend:* a draft can be discarded
    (`DELETE /clinical-notes/:id`, author/admin, drafts only, audited without its text); an admin report of
    cross-author reads (`GET /clinical-notes/access-log`); the audit interceptor no longer records a query
    string as the "resource" (a `?`-suffixed URL used to dodge the cross-author-read mark — a real hole, fixed,
    the full URL stays in `metadata.url`); prescription/referral links to a note are validated and their FKs are
    `RESTRICT` (migration `20261006000000`, plus a partial index for the report, `…000100`); referral status
    moves follow `REFERRAL_STATUS_TRANSITIONS`; invoice numbers are `MAX+1` under the advisory lock (a deleted
    non-newest invoice made `COUNT+1` collide and every create 500). *UI:* the two-tab conflict is a per-section
    3-way merge with a side-by-side choice (`M7` §2.1), "Descartar rascunho", the admin tab "Acessos entre
    clínicos", prescriptions with several medicines + duration/instructions, referrals with a colleague picker and
    status buttons, "Carregar mais" on the profile's lists. *Tests:* 799 unit (41 suites), 40 integration across the
    clinical + invoice specs, 84 Playwright (`clinical-note-draft`, `-editor`, `clinical-extras`, `topbar`,
    `responsive-shell`). The first full browser run found two wrong tests (not product bugs); both fixed.
  - [ ] **Decisions the pass left for the clinic/owner** (each was implemented the conservative way):
    narrow "treating today" to the appointment's own doctor (today any doctor qualifies); encrypt
    `Referral.reason` (it is plain text while note text is AES-GCM); audit *failed* 403/404 reads, not only
    successes; `?q=` search terms (PII) are kept in `audit_log.metadata.url`; whether an admin should create
    prescriptions/referrals (the permission matrix says no, the code allows it); make the cross-author-read audit
    write synchronous and fail-closed; whether the referrer may mark their own referral declined/completed;
    whether an admin can be an internal referral target.
  - [ ] Still open (smaller): two people can still arrange the "treating today" unlock (reception or a colleague
    checking in on a doctor's behalf) — bounded to a day and audited; an owner/admin-granted share was offered
    and not chosen. `health-plans.repository.ts` numbers renewals with the same `COUNT+1` pattern invoices had.
    The compiled APIs on :4000/:4001 must be rebuilt/restarted for the new endpoints and `MAX+1` numbering; the
    dev DB has a placeholder patient "AG1 numbering placeholder" with a cancelled invoice `INV-2026-0008`
    (inserted to cover a gap) to delete afterwards. Three pre-existing integration tests (booking-conflict ×2,
    health-plan-renewal ×1) fail only because Dr. Silva's dev availability is a single Thursday 10–11 slot.
    The dev DB holds leftover e2e/integration notes (it had 0 before this work) and two `E2E Paciente…` patients
    from 2026-09-06/07; clean them with SQL scoped to those rows (children first).
  - [x] **Dev and staging DBs are caught up with the schema (2026-10-06).** `20261007000000_efatura_techplace`
    (`services.techplaceProductId`, `efatura_submissions.externalId/externalCode`) was missing from `maissaude_dev`
    while the regenerated Prisma client already queried it (39 of 40 integration tests 500'd). Applied to dev with
    `prisma db execute --file … --schema prisma/schema.prisma` (the dev DB's migration history differs from the
    repo's, so not `migrate deploy`); a schema diff afterwards is empty. **Staging** got it, and the five clinical
    migrations before it, from the `Deploy Staging` run of 2026-10-06 19:40Z (dispatched from
    `fix/dashboard-403-shows-404`, which contains them): the deploy job's `migrate` step ended "All migrations have
    been successfully applied", and CI's from-scratch apply of all 10 migrations passed. Production is untouched
    (`prod` still points at an older commit). **Still to do locally:** the compiled APIs on :4000/:4001 were not
    restarted, so they run the old build (old Prisma client, `COUNT+1` invoice numbers, no new endpoints) until they
    are rebuilt: stop them, `cd packages/database && npx prisma generate`, `cd apps/api && npx nest build`,
    `node --enable-source-maps dist\main`.
### M8 — Staff & Resource Scheduler

**Backend**
- [x] Staff CRUD, admin-set passwords, weekly recurring availability
- [x] `StaffShift`, `LeaveRequest` models with repository methods
- [x] ~~Invitation activation hashes the invitee's own chosen password~~ — replaced 2026-10-02/03: the
  email-invitation flow is removed (no `/staff/invite`, `/staff/invitations*`, `/public/invitations*`,
  `send-invite` job or `/activate` page; the `staff_invitations` table stays only as a legacy,
  unused model). **The admin chooses the password:** `POST /staff` takes a `password` (same policy as
  every other password, `PasswordSchema`) and `PATCH /staff/:id/password` ("Alterar senha") changes it
  later; only the argon2id hash is stored, the API never generates or returns one, and there is no
  forced change on first login. A password change by an admin ends all of that user's open sessions
  (`SessionService.destroyAllForStaff`, a `session:*` scan; the admin's own session is spared when
  they change their own). A temporary-password / `Staff.mustChangePassword` design shipped briefly
  and was removed (column dropped by migration `20261004000200_drop_staff_must_change_password`).
  See `API-SPEC.md` §7.
- [x] Fix (2026-10-03): a freshly created user's "change my password" always failed with "Palavra-passe
  atual incorreta" in dev — `SessionAuthGuard`'s `AUTH_BYPASS` branch ignored the login cookie and ran
  every request as the seeded admin, so the change was verified against the admin's password. The
  bypass now applies only when there is no valid session (a stale/ended session or deactivated account
  still falls back to the admin); production is unaffected. Covered by guard unit tests.
- [x] Room/equipment conflict detection (see M1 — same underlying fix)
- [x] Staff deactivation — `DELETE /staff/:id` (admin-only, self-deactivation blocked), soft-deletes via the
  `deletedAt` column that already existed and was already used by every staff read path but had no write
  endpoint to actually set it. `SessionAuthGuard` now also rejects a deactivated staff member's still-live
  session on their next request; login already rejected them for free via the existing `deletedAt: null` filter.
- [x] ~~Leave request submission/approval endpoints (see M1 note — schema and availability-logic support exist, no way to create one via the API)~~ — corrected: same duplicate/contradictory line as M1's own corrected copy above; `POST /staff/me/leave-requests` etc. all exist

**Frontend**
- [x] Staff identity lifecycle (create with an admin-set password/edit/change password/deactivate) consolidated into **Gestão de Acesso →
  Utilizadores** as the one canonical place — the Staff page's own "Novo Colaborador"/"Editar"
  actions and Settings' separate "Utilizadores" tab (a near-duplicate, independently-built) are
  both removed. Staff page (`Equipa & Turnos`) is now a read-only roster of the same data, plus
  the availability-blocking calendar, which stayed since it's a scheduling concern, not an identity
  one. `Gestão de Acesso` (sidebar) is now the single 3-level surface — **Organização** (Company
  CRUD, new — the `Company` entity and its `/companies` API already existed but had no frontend at
  all), **Perfis** (the existing role-permission matrix, simplified to the 5 real `StaffRole` values
  — dropped the old "create an arbitrary custom profile" flow, which produced profiles that could
  never actually be assigned to anyone since `Staff.role` is a fixed Prisma enum), and
  **Utilizadores** (the consolidated lifecycle above; the Add User form asks for the password + confirmation with a "Gerar" button (random strong password, revealed so it can be copied with "Copiar"), a show/hide eye per field and the password rules listed up front, ticking off live; each row has "Alterar senha", which opens a modal with the same fields).
  Settings' own duplicate "Gestão de Acesso" tab (`components/settings/AccessTab.tsx`, a
  byte-for-byte copy of the same Perfis logic) is deleted outright.
- [x] Shift overrides — `StaffShift` was previously dead code: no CRUD endpoints anywhere, and its
  one read method (`findStaffShift`) was never called by the booking engine, so creating a row had
  zero effect. Fixed both halves:
  - **Backend:** `POST/GET /staff/:id/shifts`, `DELETE /staff/shifts/:id` (admin-only writes,
    upsert semantics — assigning a shift on an already-shifted date replaces it). Wired into the
    availability engine via a new `resolveDayWindows()` in `appointments.service.ts`: a `StaffShift`
    row for the exact date now *replaces* the weekly `StaffAvailability` template for that one day
    (not merged with it), in both `getAvailability()` and `create()`. TDD: 4 new tests in
    `appointments.service.spec.ts` (slot generation + booking accept/reject against the override).
  - **Frontend:** new "Turnos" tab on the Staff page (`_ShiftPlanner.tsx`, mirrors
    `_AvailabilityCalendar.tsx`'s per-doctor calendar pattern) — genuine drag-to-assign: click-and-
    drag a time range on the grid to define a shift, drag an existing shift to a different day,
    resize its edge to change hours, or click to edit/remove. `_CalendarView.tsx` gained optional
    `selectable`/`onSelect`/`durationEditable`/`onEventResize` props for this (all off by default,
    the appointments calendar's own behavior is unchanged).
  - Live-verified end-to-end against the running API: created a shift override for a real doctor,
    confirmed `getAvailability` switched from the weekly 08:00–13:00 window to the shift's
    15:00–17:00, confirmed `create()` rejects the old weekly-template time and accepts the new one,
    then deleted the shift and confirmed availability reverted — all test data cleaned up after.

### M9 — Home Visit Manager — 🎭 not started (`/visits` hidden from the UI 2026-09-25)
UI mockup only (`visits/page.tsx`). **No `home_visits` table** — corrected from this file's
previous claim that it was "already in schema." No geo/address validation, no persisted status
tracking, no assignment logic.

---

## Phase 4 — Growth

### M10 — Analytics & Reporting — 🟢 real backend for the appointment/patient side, exports still not built
- [x] `apps/api/src/modules/analytics` (new, 2026-09-12): `GET /analytics/summary?from=&to=` —
  appointments-by-month, total appointments, attendance rate (`completed / (completed + no_show)`,
  pending/confirmed/cancelled excluded from both sides), top services, peak hours-of-day, all
  scoped to the query range; plus two current-snapshot fields independent of that range — active
  patients (>=1 appointment in the trailing 12 months) and their plan-product distribution
  (`"Particular"` bucket for no active coverage). See `API-SPEC.md` §12.
- [x] `analytics/page.tsx` rewritten to consume it — every KPI/chart that was a hardcoded const
  array (`MONTHLY_APPTS`, `SERVICES`, `PEAK_HOURS`, `PLAN_DIST`, the "834 pacientes activos" and
  "87% taxa de presença" numbers) is gone. Added the same date-range selector
  (mês/trimestre/ano/personalizado) `billing/ResumoTab.tsx` already has, replacing the static
  "Jan – Jun 2026" badge — Receita YTD/Mensal now respect the selected range too, not hardcoded to
  calendar-year-to-date.
- [ ] Materialised views (`mv_daily_appointments`, `mv_monthly_revenue`) — current queries are
  plain live-table aggregation, fine at this data volume, revisit if it stops being fine
- [ ] PDF/Excel/CSV export (`GET /analytics/export`)
- [ ] Per-doctor/staff productivity breakdown, patient demographics (age band, neighbourhood),
  booking-source attribution, health-plan renewal/churn rate — everything in
  `M10-analytics-reporting.md` §§2.4–2.6 beyond what's listed done above
- [ ] Corporate HR's own scoped view (§7 of that doc) — blocked on the same "no company-scoped
  data isolation" gap as the rest of the corporate_hr role (see TODO.md's Self-Service Portals note)

### Self-Service Portals — not started
No patient-facing login path exists at all — the auth system built 2026-08-31 (replacing
Keycloak) is deliberately staff-only. The old unreachable "patient" RBAC branches (`GET
/patients/me`, the patient-ownership check in `documents.controller.ts`) were removed as dead
code rather than kept around. Corporate HR portal: `corporate_hr` is a valid role in a few role
lists, but no company-scoped data isolation exists in any query — see `GET /health-plans`'s
caller-supplied `companyId` param in `ROLES-PERMISSIONS.md` §4.2 for a concrete instance.

### Vinti4 Payment Gateway — not started

### ~~React Native Mobile App~~ — cut
There is no `apps/mobile` — the "Expo placeholder scaffold" this file previously listed as done
was never actually created. Not on the current roadmap.

### ~~DICOM Viewer~~ — cut
See `PRD.md` (F-18) and `ARCHITECTURE.md` — permanently out of scope now that the client is a
psychology clinic with no ultrasound/ECG imaging use case.

---

## Ongoing / Cross-cutting

### Security
- [x] Field-level encryption for `nif`/`dateOfBirth` (AES-256-GCM, `EncryptionService`) — clinical notes don't exist yet to encrypt
- [x] Rate limiting — global 300/min + public 60/min (see above; the original "1000/min WhatsApp webhook" line doesn't apply — no webhook exists)
- [ ] MFA — the old Keycloak `CONFIGURE_TOTP` enforcement died with Keycloak (2026-08-31); the self-hosted auth has **no TOTP at all**. Launching without it by explicit decision (2026-09-25); SECURITY.md §2.3 still mandates it for admin/doctor
- [x] `audit_log` genuinely append-only via a DB trigger (not just app convention)
- [x] ~~Helmet headers in `main.ts`~~ — corrected: `app.use(helmet())` is already the second line of `bootstrap()`; this line was stale
- [ ] OWASP ZAP scan in CI
- [ ] Quarterly penetration test plan
- [ ] Branch protection, Dependabot/secret scanning/CodeQL and triage of the 32 high `pnpm audit` findings — see "Repository protection & vulnerability checks" under DevOps below

See `SECURITY.md` for the full, section-by-section implementation status.

### Testing
- [x] Extensive unit test suite: every API module has a service spec (patients, appointments, billing, staff, notifications, financeiro, services, companies, parametrizacao, public, health-plans, clinical-records, bff, documents, efatura, settings, auth), plus encryption, session-auth guard, audit interceptor, request context — 442 tests total (27 suites), up from 427 (health-plans renewal + holder-name enrichment, §M4 above)
- [x] ~~Integration tests against a real test DB~~ — this contradicted this file's own line 137 ([x], 4 specs / 9 tests); duplicate line removed
- [x] 5 specs / 13 tests, up from 4/9 — new `health-plan-renewal.integration-spec.ts` (renew extends
  endDate + reactivates, rejects a deactivated product, 404s a missing plan).
  > ~~Every integration spec was silently broken (2026-09-12): `test/integration/setup.ts` still
  > called `app.useGlobalPipes(new ZodValidationPipe())` with no schema — a leftover from before
  > REVIEW.md §4.3 made the pipe's `schema` arg required for its (now per-route-only) usage, which
  > `main.ts` itself was updated for at the time but this test-only bootstrap file was not. The
  > constructor call itself started throwing, failing every spec file at compile/bootstrap before a
  > single test could run — caught only because writing the new health-plan spec above required
  > running the suite at all.~~ **Fixed** — dropped the dead global-pipe registration from
  > `setup.ts`, matching `main.ts`.
- [~] E2E tests (Playwright) — 8 specs / 17 tests now (adds `health-plan-renewal`: renewing an
  expired plan from its detail page, and the Planos tab list/filter/renew), up from 7/15. Financeiro
  and health-plan renewal now have real e2e coverage; still nothing for a real e-Fatura submission
  (only the config-less "pending" state is asserted), and health-plan instances still have no delete
  endpoint, so `health-plan-renewal.spec.ts`'s own fixtures are left in the dev DB (product
  deactivated afterward, plan and company are not) — documented in that spec's header comment.
  Fixed along the way: `/billing/new` (Nova Fatura form) sent `unitPrice` as a string to `POST
  /invoices`, which always 400'd — writing the new spec caught a manual-invoice-creation feature
  that was fully broken. Older note: `playwright.config.ts`'s `baseURL` and both older specs' `API`
  constant were still pointing at the pre-reconfiguration ports (3000/4001) from before the `pnpm
  dev` port change — all e2e tests would have failed to even connect until this was caught
- [ ] Performance/load tests (k6)

### Code Quality (REVIEW.md §4)
- [x] §4.1 — one shared `apps/web/components/ui/field.tsx` (implicit `<label>` wrapper), 10 copied `Field`/`FieldRow` definitions deleted and re-pointed at it; `components/settings/shared.tsx` re-exports it
- [x] §4.2 — `apps/web/lib/use-debounced-value.ts`; patient search debounced (300ms), page-1 reset moved to fire on the settled term
- [x] §4.3 — no-op global `ZodValidationPipe` removed from `main.ts`; the pipe's `schema` arg is now required (per-route usage unchanged)
- [x] §4.4 — every `apps/api/src` `console.*` moved to NestJS `Logger`
- [x] §4.5 — service-level spec suites for `services`, `companies`, `parametrizacao`, `public` (33 tests). Every API module now has a service spec.
- [x] §5.1 — patient form validation gaps (DOB future dates, NIF/phone format) — see M2 backend above

### UX (REVIEW.md §5)
- [x] §5.1 — done (see Code Quality/M2)
- §5.2 / §5.3 / §5.5 — verified fine at review time (color+label badges, loading/error/empty states, design consistency)
- [x] §5.4 — sidebar "Beta" badges on mock modules (done earlier)

### DevOps
- [ ] Pre-deploy blockers found 2026-09-25 (see PROGRESS.md): prod compose + real CI deploy, API Dockerfile fixes, `NEXT_PUBLIC_API_URL` build arg, audit-log trigger SQL step, real admin bootstrap + seed production guard, boot-time env validation, drop `--accept-data-loss` from CI `db:push`
- [x] Staging live 2026-10-03 on the Hostinger VPS: https://staging.cap360.tech:8443 (see VPS_CONFIG.md)
- [x] Staging redeployed 2026-10-06 from branch `fix/dashboard-403-shows-404` (`staging-286b298`: the "404 after login" fix for doctor/nurse/lab_tech + the `proxy-addr` critical-advisory pin that had been failing the audit gate; also shipped the 5 commits staging was behind, 6 migrations applied, data intact)
- [x] **Merge `fix/dashboard-403-shows-404` into `master`** (merged 2026-10-23, `073f3e3`; branch deleted) — it was deployed from the branch, so a deploy from `master` brings the "404 after login" crash and the red audit gate back until it lands
- [ ] Doctor/nurse/lab_tech UI vs API (found 2026-10-06, not fixed — a permissions decision): the sidebar still offers "Planos de Saúde" (`defaultPerms`) and "WhatsApp Hub" (unmapped) to roles whose API calls 403, and those pages (and any other `fetch().then(r => r.json())`) are likely to show the same "404" card. Either hide them per role or make every query throw on `!res.ok`; verify with a real doctor login on staging (`tst@mail.cv`)
- [ ] Production — environment `PRODUCTION` (reviewer, `prod` branch only), secrets, `/opt/cap360-prod` (`.env.prod`, cert, `tls.conf`) are ready and the first run was triggered 2026-10-03; still to do: approve it, seed the prod admin (>= 12-char password), back up prod `FIELD_ENCRYPTION_KEY` off the server, add the prod backup cron
- [ ] VPS follow-ups: confirm Hostinger weekly snapshots are on; pin the SSH host key in the deploy workflows (`fingerprint:`); close `8443` in ufw if staging stops needing it; the GHCR read PAT on the VPS expires (renew it); smoke-test a file upload after the multer 2.4 bump (`FileInterceptor` has no automated test)
- [ ] Sentry, Grafana/Prometheus, Loki — not set up
- [x] Nightly local PostgreSQL backups: `scripts/vps/backup.sh` (cron on staging, restore drilled 2026-10-03)
- [ ] Off-server encrypted copy of the backups (e.g. rclone to Backblaze B2) and a restore drill on prod — required before real patient data
- [ ] Uptime monitoring

### Repository protection & vulnerability checks — TODO, not done yet (noted 2026-10-03)
Mostly not configured: GitHub has no branch protection and CodeQL / secret scanning aren't set up. `.github/dependabot.yml`
exists, but **version-update PRs are switched off** (`open-pull-requests-limit: 0`, 2026-10-19 — they flooded the repo with
branches); remove the limit to turn them back on. Do this before real patient data goes live (and before more
people get push access).
- [ ] **Branch protection / rulesets** (GitHub → Settings → Rules) on `master`: require a PR + at least one
  review, require the `ci.yml` checks to pass (`Lint & Typecheck`, `Unit Tests`, `Dependency audit`,
  `Docker build check`), block force-push and deletion, require up-to-date branches. Consider the same for
  `staging`. **Effect on deployments:** protecting `master` alone changes nothing for staging — `deploy-staging.yml`
  runs on a push to `staging` or a manual "Run workflow", and `deploy-production.yml` runs on a push to `prod` or a manual run on `prod`
  (gated by the `PRODUCTION` environment's required reviewers, which need a public repo or a paid plan). Protecting `staging` itself means a deploy must come from a PR
  merge into it (or a manual run), not a direct push — set that up first so the deploy flow isn't surprised.
  Note `ci.yml` only runs its `pull_request` jobs for PRs targeting `master`/`staging`/`develop`, so those
  are the branches a required-checks rule can use.
- [ ] **Vulnerability checks:**
  - triage the dependency-audit baseline (0 critical / **29 high** prod findings at 2026-10-23, see PROGRESS.md):
    upgrade, replace, or write down why each is accepted; the CI `pnpm audit` step is already a ratchet (fails above
    `AUDIT_BASELINE_HIGH`=29 / critical 0) — lower the baseline as
    advisories are fixed, down to 0
  - enable Dependabot alerts + security updates and keep `.github/dependabot.yml` (npm workspaces, GitHub Actions,
    Dockerfiles; version-update PRs currently off, see above)
  - enable GitHub secret scanning + push protection, and run a one-off history scan (gitleaks/trufflehog)
    for anything that was ever committed (`.env*`, keys, certificates)
  - enable CodeQL code scanning (JS/TS) and add an image scan (Trivy/Grype) to the Docker build check
  - the existing "OWASP ZAP scan in CI" item under Security above belongs with these
  - review what the repo exposes: `Docs/VPS_CONFIG.md` holds the VPS IP and domain layout — confirm the repo is
    private, or move that file out of git

---

## Immediate Next Steps

- [~] **CID-11 diagnosis** (design: `superpowers/specs/2026-12-01-cid11-diagnosis-design.md`). Phase 1 (search, note
  editor, history) is on `master`, **off in production builds** until `CID11_ENABLED=true`
  ([DEPLOYMENT.md](DEPLOYMENT.md) §0.1): set it on staging to try it, not on prod before authorised pt-PT titles.
  - [ ] Set `CID11_ENABLED=true` in the staging stack's `.env`
  - [ ] Send the WHO translation request (`superpowers/specs/2026-12-01-who-translation-request.md`)
  - [ ] A clinician reviews the search terms in `apps/api/src/modules/icd/icd-search.ts`
  - [ ] Phase 2: declaration PDF (needs `Staff.professionalNumber`; clinician reads the wording first)
  - [ ] Phase 3: diagnosis statistics (admin only)
  - [ ] Fix `clinical-extras.spec.ts` tab test: it still looks for "Em consulta", renamed "Agenda"
- [ ] **Prod reference data:** staging got the Parametrizações + `services` data from dev on 2026-10-06 (one-off copy,
  [DEPLOYMENT.md](DEPLOYMENT.md) §0.4); prod starts empty. Agree with the clinic which groups/prices go live and load
  them the same way, or make the seed ship them (the seed is dev-only and hard-codes dev's `TIPO_SERVICO` → service links).

REVIEW.md's entire fix list (Sections 1–5, incl. all of §4) is now closed. Section 6 is a
redesign exercise, not an implementation task. What remains in this file below is all
new-feature / infra work (M3, M5, M9, M10, Phase 4, k8s, backups, k6, ZAP, SMS infra) — each
needs its own scoping conversation per the notes on those sections.

> 🟡 The 5-item "highlights" list this section used to carry here predates this file's Phase 1–3
> roadmap work — items 2–5 (leave-requests, document upload, price floor, health-plan utilisation)
> were completed there, and M7 Clinical Records (of item 1's still-mocked modules) is now built —
> see that section above. M3 WhatsApp, M5 Exams, M9 Home Visits, and M10 Analytics remain mockups.
