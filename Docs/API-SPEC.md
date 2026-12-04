# CAP 360 — API Specification

> **Base path:** `/v1` (e.g. `http://localhost:4001/v1` in dev; the web app proxies `/api/*` → `${API_URL}/v1/*`)
> **Auth:** self-hosted session cookie (no external identity provider — Keycloak was removed).
> `POST /auth/login` sets an httpOnly, `SameSite=Lax` cookie (`cap_session`, `Secure` in
> production); every other route reads that cookie via `SessionAuthGuard`, no `Authorization`
> header involved. See the **Authentication** section below.
> **Content-Type:** `application/json` (all bodies are validated with Zod via a shared `ZodValidationPipe`)
> **Error format:** `{ "statusCode": 400, "message": "...", "error": "Bad Request" }`
> **Dev auth bypass:** `AUTH_BYPASS=true` (only honoured when `NODE_ENV !== "production"`) makes
> requests with **no valid login session** run as the seeded admin, for local development. A valid
> session cookie always wins over it — so logging in as someone else in dev really is that user;
> a stale/ended session or a deactivated account falls back to the admin.

This document reflects the routes and body shapes that actually exist in
`apps/api/src/modules/*/*.controller.ts` and `packages/types/src/*.ts`. Field names are the real
camelCase used by the Zod schemas — not the snake_case of the original design.

---

## Authentication — `/auth`

Staff-only (no patient-facing login exists). All routes below are `@Public()` — no session cookie
required to call them, since a session doesn't exist yet at login and shouldn't be required to
recover one.

```
POST /auth/login             body: { email, password }
                              → 200 { staff: { id, email, fullName, role } }, sets cap_session cookie
                              → 401 wrong credentials or unknown email (identical message either way)
                              → 401 account locked (5 failed attempts / 15min → 15min lock, per email, in Redis)
                              throttled: 5 req/min per IP (tighter than the 300/min global default)

POST /auth/logout            no body — reads the session cookie itself
                              → 204, clears cap_session regardless of whether it was valid

POST /auth/forgot-password   body: { email }
                              → 200 always, same message, whether or not the email exists
                              → emails a reset link if it does (1h single-use Redis token)
                              throttled: 5 req/min per IP

POST /auth/reset-password    body: { token, password }
                              → 200 on a valid token; 410 Gone if invalid/expired/already used
```

`PATCH /staff/me/password` (§7) is the separate "change my password while logged in" route —
it requires a real session and the caller's *current* password, unlike the routes above.

---

## 1. Appointments (M1)

**Controller roles (all routes unless noted):** admin, receptionist, doctor, nurse

### GET `/appointments/availability`
**Query:** `serviceId` (uuid, required), `staffId` (uuid, optional), `date` (`YYYY-MM-DD`, required)

Returns 30-minute slots for that staff member's configured weekly `StaffAvailability`, with
`available: false` on any slot that conflicts with an existing booking, falls outside clinic
business hours, or is inside a matching `AuditView`-audited window. Also returns no slots at all
(empty array) for the whole day if it's a public holiday, the clinic is marked closed that
weekday, or the staff member has an approved `LeaveRequest` covering the date.

```
Response 200:
[
  { "start": "2026-06-15T09:00:00.000Z", "end": "2026-06-15T09:30:00.000Z",
    "staffId": "uuid", "staffName": "", "available": true }
]
```

### GET `/appointments`
**Query:** `from`, `to` (`YYYY-MM-DD`, required — validated as real calendar dates), `staffId`, `patientId` (optional)

```
Response 200: Appointment[] with patient { id, fullName }, staff { id, fullName }, service { id, name, durationMinutes }
```

### GET `/appointments/:id`
```
Response 200: Full appointment incl. patient { id, fullName, phone }, staff { id, fullName, role },
  service { id, name, durationMinutes, price }, room { id, name }
Response 404: not found
```

### GET `/appointments/waitlist`
**Query:** `serviceId` (optional)
```
Response 200: Waitlist[] with status "waiting" only, ordered oldest-first
```

### POST `/appointments`
```
Body:
{
  "patientId": "uuid", "staffId": "uuid", "serviceId": "uuid",
  "roomId": "uuid (optional)",
  "scheduledAt": "ISO8601 datetime with offset",
  "notes": "string (optional, max 500)",
  "source": "web | whatsapp | phone | walk_in (default web)",
  "idempotencyKey": "string (optional, max 100) — a retry with the same key replays the original booking"
}
Response 201: Appointment
Response 400: outside business hours / public holiday / staff on approved leave
Response 409: staff or room slot already booked / temporarily locked (Redis contention) — retry
```

### POST `/appointments/series` — recurring bookings
Pre-generates every occurrence as an ordinary appointment (linked via `seriesId`), each going
through the exact same checks as a single `POST /appointments` call. Best-effort: an occurrence
that fails its own checks is skipped and reported, not fatal to the rest of the series.

```
Body:
{
  "patientId": "uuid", "staffId": "uuid", "serviceId": "uuid", "roomId": "uuid (optional)",
  "scheduledAt": "ISO8601 datetime with offset (first occurrence)",
  "frequency": "daily | weekly | monthly",
  "interval": "number, default 1 (every N [frequency] units)",
  "endDate": "YYYY-MM-DD — exactly one of endDate/occurrenceCount required",
  "occurrenceCount": "number, 1–104",
  "notes": "string (optional)", "source": "web | whatsapp | phone | walk_in (default web)",
  "idempotencyKey": "string (optional) — a retry with the same key replays the original series"
}
Response 201:
{
  "seriesId": "uuid",
  "created": [ ...Appointment ],
  "skipped": [ { "date": "ISO8601", "reason": "string" } ]
}
```

### POST `/appointments/waitlist`
```
Body: { "patientId": "uuid", "serviceId": "uuid", "staffId": "uuid (optional)",
  "preferredDateFrom": "YYYY-MM-DD (optional)", "preferredDateTo": "YYYY-MM-DD (optional)", "notes": "string (optional)" }
Response 201: Waitlist entry
```

### PATCH `/appointments/:id/status`
```
Body: { "status": "confirmed | checked_in | in_progress | completed | cancelled | no_show",
  "cancellationReason": "string (optional)", "durationMinutes": "1-600 (optional)" }
Response 200: Updated appointment (plus "invoiceWarning": string, only present if the auto-draft
              invoice below failed). Marking "completed" auto-creates a draft invoice for the service.
Response 400: requested status isn't a valid transition from the appointment's current status, or "completed"
              without a finalized clinical note (non-admin)
Response 403: `checked_in` by anyone but reception/admin, or `in_progress` by anyone but a doctor/admin
```
**"Em curso" (2026-10-14).** Reception checks the patient in (`checked_in`); the doctor then starts the consultation
(`checked_in → in_progress`, stamps `startedAt`) and concludes it (`in_progress → completed`). `in_progress` may only
be completed or cancelled.
**Registo before conclusion (2026-12-01).** `completed` returns 400 from any status unless a **finalized** clinical note
is linked to the appointment (a draft doesn't count); admin may conclude without one. `GET /appointments` and
`GET /appointments/:id` expose this as `hasRecord: boolean` (never the note itself).
`durationMinutes` is the actual time spent, confirmed when marking "completed" — it's written onto
the appointment and, when the service has a known standard duration, scales the auto-created draft
invoice's price: `unitPrice = (durationMinutes / service.durationMinutes) * service.price`. Omit it
(or when the service has no standard duration) and the draft is priced at the flat catalogue price,
as before this field existed.

**Fixed (2026-09-16):** status transitions are now validated server-side (`pending → confirmed/
cancelled`, `confirmed → checked_in/completed/no_show/cancelled`, `checked_in → completed/no_show/
cancelled`; `completed`/`cancelled`/`no_show` are terminal). Previously any status could be set from
any other status with no check, so a retried or duplicate "completed" request on an
already-completed appointment silently re-ran the auto-invoice-draft and health-plan
session-usage side effects every time. If the best-effort `createDraft()` call itself fails (DB
error, etc.), the appointment still completes but the response carries `invoiceWarning` instead of
silently logging the failure server-side only — use `POST /appointments/:id/invoice` (below) to
retry it.

### POST `/appointments/:id/invoice` *(not in the original design)*
```
Response 200: Newly created draft invoice
Response 400: appointment is not "completed"; has no service; the service has no billable price;
              or an invoice already exists for this appointment ("Já existe uma fatura para esta
              consulta.")
```
Manual fallback for the auto-draft step in `PATCH /status` — for when that best-effort call failed
(surfaced via `invoiceWarning`) or to retroactively bill an older completed appointment that never
got one. Prices the same way as completion does (proportional to `Appointment.durationMinutes` when
the service has a standard duration, else the flat catalogue price). Safe to click more than once:
`invoices.appointmentId` is unique, so a second attempt after one already succeeded fails cleanly
instead of creating a duplicate.

### PATCH `/appointments/:id/reschedule`
```
Body: { "scheduledAt": "ISO8601 datetime with offset" }
Response 200: Updated appointment, status reset to "pending"; old reminder jobs cancelled, new ones enqueued
Response 400: only pending/confirmed appointments can be rescheduled
```

Reschedule only moves the start time — there is no way to change duration via this endpoint (the
calendar UI's drag-and-drop reflects this: dragging moves, resizing is disabled).

---

## 2. Patients (M2)

**Controller roles (default):** admin, receptionist, doctor, nurse

### GET `/patients`
**Roles:** admin, receptionist, doctor, nurse
**Query:** `q` (name / phone / NIF exact-match search), `planFilter` (`all` | `plan` | `none`, default `all`), `page` (default 1), `limit` (default 20)

NIF search matches by a blind-index hash (the field is encrypted, so no partial/`LIKE` match is
possible on it — only an exact NIF hits).

```
Response 200:
{ "data": [ { "id","fullName","dateOfBirth","gender","phone","email","consentGiven","healthPlanId","createdAt","updatedAt" } ],
  "total": 120, "page": 1, "limit": 20, "totalPages": 6 }
```

❌ There is no `GET /patients/me` — it was removed along with Keycloak. This auth system is
staff-only; no `patient` role can ever be granted a session, so the route was unreachable dead code.

### GET `/patients/:id`
**Roles:** admin, receptionist, doctor, nurse — logged via `@AuditView()` (every view of a full
patient record is written to `audit_log`, not just mutations)
```
Response 200: Full patient object (nif and dateOfBirth decrypted transparently)
Response 404: not found or soft-deleted
```

### GET `/patients/:id/timeline`
```
Response 200: TimelineEvent[] merging appointments + communications + invoices, newest first, capped at 20 per type
```

### POST `/patients`
**Roles:** admin, receptionist
```
Body:
{
  "fullName": "string (2-150)", "dateOfBirth": "YYYY-MM-DD — real date, not future, year ≥ 1900",
  "gender": "male | female | other",
  "nif": "string (exactly 9 digits, optional)",
  "phone": "Cabo Verde number — 7 local digits, with or without +238, required",
  "email": "string (optional)", "address": "string (optional, max 300)",
  "emergencyContactName": "string (optional)", "emergencyContactPhone": "string (optional)",
  "consentGiven": "boolean, required", "healthPlanId": "uuid (optional)"
}
Response 201: Patient (phone normalised to +238<7 digits>; nif/dateOfBirth encrypted at rest, returned decrypted)
Response 409: phone or NIF already in use (including a race caught at the DB level, not just the pre-check)
```

### PATCH `/patients/:id`
**Roles:** admin, receptionist
```
Body: any subset of the POST fields except consentGiven
Response 200: Updated patient
```

### DELETE `/patients/:id`
**Roles:** admin
Soft-delete implementing right to erasure: sets `deletedAt` **and** nulls every direct-PII field
(`fullName`, `dateOfBirth`, `nif`, `nifHash`, `phone`, `email`, `address`,
`emergencyContactName`, `emergencyContactPhone`). `gender`, `healthPlanId`, and all related records
(appointments, invoices, notes) are kept for anonymous reporting and legal/billing retention.
```
Response 200: The now-anonymised patient row
```

### POST `/patients/:id/notes`
```
Body: { "content": "string (1-2000)" }
Response 201: Note
```

---

## 3. Billing / Financeiro (M6)

### Invoices — `/invoices`, roles: admin, receptionist

#### GET `/invoices`
**Query:** `patientId`, `status`, `from`, `to` (`YYYY-MM-DD`), `page`, `limit`
```
Response 200: { data, total, page, limit, totalPages }
```

#### GET `/invoices/:id`
```
Response 200: Invoice incl. items, payments, patient { fullName, nif } (nif decrypted)
```

#### GET `/invoices/:id/receipt`
```
Response 200: application/pdf (attachment, recibo-<invoiceNumber>.pdf), generated per request
Response 400: invoice has no payment yet (amountPaid = 0)
```

#### POST `/invoices`
```
Body:
{
  "patientId": "uuid", "appointmentId": "uuid (optional)",
  "items": [ { "serviceId": "uuid, required", "description": "string", "quantity": 1, "unitPrice": number } ],
  "notes": "string (optional)", "dueDate": "YYYY-MM-DD (optional)"
}
Response 201: Invoice with computed totals. If e-Fatura is enabled and the invoice is issued after the go-live date,
its fiscal document row is created in the same insert and queued for DNRE.
```
A catalogued `serviceId` billed at a price other than `services.price` is a price override —
always logged, and **admin-only** (non-admins get `403`). An item with no `serviceId` (off-
catalogue/custom) has no catalogue price to override, so any role that can create invoices can add
one.

#### POST `/invoices/:id/payments`
```
Body: { "amount": number, "method": "cash | bank_transfer | health_plan | vinti4",
  "reference": "string (optional)", "paidAt": "ISO8601 (optional)", "idempotencyKey": "string (optional)" }
Response 201: { id, status: "partially_paid" | "paid", amountPaid }
Response 400: invoice is already paid/cancelled, or this payment would push amountPaid above the invoice total
```
Insert + re-sum + status update run in one DB transaction — a concurrent payment on the same
invoice can't read a stale running total between the steps.

**Fixed (2026-09-16):** if the invoice was still `draft` (i.e. the appointment-completion
auto-invoice, which — unlike `POST /invoices` — is never issued or E-Fatura-submitted at creation
time), this first payment now also stamps `issuedAt` and creates+queues an `EFaturaSubmission`,
same as a manually-created invoice gets at `POST /invoices` time. Before this fix, a
completion-auto-invoice paid off immediately could go straight from `draft` to `paid` without ever
being submitted to the tax authority, and its "Data" (issue date) stayed blank forever.

#### PATCH `/invoices/:id/items/:itemId`
```
Body: { "quantity": "positive int (optional)", "unitPrice": "positive number (optional)",
  "durationMinutes": "1-600 (optional)", "priceOverrideReason": "string, 3-300 chars (optional)" }
Response 200: Updated invoice, with items[]/subtotal/total recomputed
Response 400: invoice is not a draft; or durationMinutes given on an item with no appointment behind it
Response 403: non-admin manually setting unitPrice on a catalogued item away from the catalogue price
```
Only line items on a **draft** invoice can be edited. `durationMinutes` only applies to the line
item generated from this invoice's appointment (`Invoice.appointmentId`) — it recomputes `unitPrice`
proportionally (same formula as the status-update endpoint above) and writes the new duration back
onto `Appointment.durationMinutes`; it is **not** treated as a price override, since it follows the
catalogue price rather than diverging from it. A direct manual `unitPrice` on a catalogued item is
still subject to the same admin-only / `priceOverrideReason`-when-underpricing rule as `POST
/invoices` — otherwise this endpoint would be a back door around that guard. `quantity`-only edits
and edits to a custom (no `serviceId`) line item are unrestricted.

#### POST `/invoices/:id/cancel`
```
Response 200: Invoice with status "cancelled"
Response 400: cannot cancel a fully paid invoice
```
Idempotent on an already-cancelled invoice (returns it unchanged). The invoice and its fiscal documents
change in one transaction: a document that never reached DNRE is cancelled locally and will never be
sent; an authorized one is voided with an FDC event (nothing paid) or reversed with a credit note
(partially paid FTE); a document that is being sent right now answers `409` (retry in a moment).

#### GET `/invoices/:id/efatura`
```
Response 200: the invoice's own fiscal document (FTE/FRE/TVE) — never includes the signed XML
Response 404: the invoice is not reported to DNRE
```

#### GET `/invoices/:id/efatura/documents`
```
Response 200: every fiscal document of the invoice, oldest first: issue, receipts (RCE), credit note / cancel event
```

#### POST `/invoices/:id/efatura/retry`
```
Response 202: { "queued": boolean, "count": number }
```
Re-queues the documents in `error`, `rejected` or `pending`. A rejected document is re-prepared (its
data may have been fixed) but keeps its number; one that failed technically is re-sent exactly as
signed, after asking DNRE whether it already holds it. Accepted documents are never touched.

#### `/efatura` — roles: admin (direct integration with DNRE, see `modules/M6a-efatura-direct-integration.md`)
```
GET    /efatura/config               — settings + status: hasClientSecret, connected, hasCertificate, ready, missing[] (secrets are never returned)
PATCH  /efatura/config               — any subset of the non-secret settings (+ write-only oauthClientSecret)
POST   /efatura/certificate          — { file: base64 .p12/.pfx or PEM text, password } — validated before it is stored
DELETE /efatura/certificate
POST   /efatura/oauth/authorize      — { url }: where to send the browser for the taxpayer's consent (Authorization Code + PKCE)
GET    /efatura/oauth/callback       — DNRE redirects here (the Redirect URI registered in the PE); sends the admin on to /settings
POST   /efatura/oauth/disconnect
POST   /efatura/techplace/test       — Techplace transport: { empresa, iva[], metodos[] } for the server's TECHPLACE_TOKEN, or { error }
```

With `EFATURA_PROVIDER=techplace` (see `modules/M6b-efatura-techplace.md`) the certificate and OAuth routes are
unused, `config` reports `provider: "techplace"`, and a retry re-sends under the same `numero_externo`.

There is still no standalone `POST /invoices/:id/issue` and no `GET /invoices/:id/pdf` — a receipt
PDF is generated per request by `GET /invoices/:id/receipt` and streamed back (no R2), not issued as a separate workflow step. A `draft` invoice now gets issued
implicitly, as a side effect of its first payment (see `POST /invoices/:id/payments` above) rather
than through any dedicated issue action.

### Financeiro (Despesas/Entradas) — `/financeiro`, roles: admin, receptionist

Not in the original design at all — added this project.

```
GET    /financeiro/despesas                    query: from,to,status,page,limit
POST   /financeiro/despesas                    body: description,category,amount,date,supplier?,method,reference?,notes?
PATCH  /financeiro/despesas/:id                body: any subset of the above
PATCH  /financeiro/despesas/:id/decision       roles: admin — body: { status: "approved"|"rejected" }
DELETE /financeiro/despesas/:id                roles: admin
POST   /financeiro/despesas/:id/receipt        multipart file upload → R2
GET    /financeiro/despesas/:id/receipt-url    signed download URL

GET    /financeiro/entradas                    query: from,to,page,limit
POST   /financeiro/entradas                    body: description,category,amount,date,notes?
PATCH  /financeiro/entradas/:id
DELETE /financeiro/entradas/:id
GET    /financeiro/entradas/faturas            query: from,to,page,limit — paid invoices (Payment
                                                rows) projected as Entrada rows: description,
                                                category (billed service), amount, date, payerType.
                                                Read-only, derived — no Income rows are created.

GET    /financeiro/summary?from&to              → { totalEntradas, totalDespesas, balance, monthly[], byCategory[],
                                                     receivables, byPayerType, byService[], noShowImpact }
                                                 // receivables is a current snapshot (unpaid invoices right now),
                                                 // not scoped to from/to — the rest of the shape is period-scoped

GET    /financeiro/saldos                       query: page,limit — patients with an outstanding
                                                 balance (draft/issued/partially_paid/overdue
                                                 invoices — fixed 2026-09-17 to include draft, so a
                                                 freshly auto-generated fatura shows as owed right
                                                 away instead of only once issued), grouped per
                                                 patient and sorted by amount owed descending:
                                                 patientId, patientName, invoiceCount, overdueCount,
                                                 totalDue, oldestDueDate (despite the name, sourced
                                                 from the oldest linked appointment's date, not the
                                                 invoice's dueDate — reflects when the debt was
                                                 incurred). A current snapshot, same reasoning as
                                                 `receivables` above.
GET    /financeiro/saldos/:patientId            → one patient's outstanding balance + the actual
                                                 invoices behind it: { patientId, totalDue,
                                                 invoiceCount, overdueCount, invoices: [{ id,
                                                 invoiceNumber, status, amountDue, dueDate }] }
```

---

## 4. Health Plans (M4)

**Controller roles (default):** admin, receptionist, corporate_hr

```
GET    /health-plans/products                                    roles: +doctor
GET    /health-plans/products/:id                                roles: +doctor
POST   /health-plans/products         roles: admin      body: name,code,description?,monthlyFee,maxMembers?,coverageRules?,durationMonths?,sessionsPerCycle?
PATCH  /health-plans/products/:id     roles: admin
DELETE /health-plans/products/:id     roles: admin

GET    /health-plans                                              query: companyId? — list subscriptions,
                                                                   each with its members[] (patientId,
                                                                   patientName, addedAt) and sessionsRemaining
GET    /health-plans/:id
POST   /health-plans                  roles: admin, receptionist   body: productId, companyId?, memberPatientIds?,
                                                                   planNumber?, startDate, endDate?
POST   /health-plans/:id/renew        roles: admin, receptionist   staff-triggered renewal — extends endDate by the
                                                                   product's durationMonths (from whichever is later,
                                                                   the current endDate or today), refills
                                                                   sessionsRemaining to the product's current
                                                                   sessionsPerCycle, and reactivates a lapsed plan;
                                                                   400 if the product has been deactivated. No
                                                                   scheduled auto-renew job — see TODO.md's M4
                                                                   scope-decision note.
POST   /health-plans/:id/members      roles: admin, receptionist   body: patientId — 409 if already an active
                                                                   member of this or another plan, 400 if it would
                                                                   exceed the product's maxMembers
DELETE /health-plans/:id/members/:patientId
                                       roles: admin, receptionist   soft-removes the member (idempotent — 200 even
                                                                   if not currently a member; only an unknown plan
                                                                   404s)
```

`planNumber` is generated server-side, race-safe via a Postgres advisory lock keyed by product code
+ year (`HealthPlansRepository.nextPlanNumber`) — a caller-supplied value is still honored as-is
when provided, so the `planNumber` body field above is optional, not required. Every patient
covered by a plan is a row in the `health_plan_members` join table — there is no special-cased
"holder"; a family plan of four is four rows, a lone individual is one. Sessions/appointments are a
single shared pool per plan (`sessionsRemaining`), decremented once per completed appointment for
any member, not tracked per-member.

`coverageRules` is a free-form JSON blob, not a typed column — by convention it holds `type`
(category, sourced from parametrização group `TIPO_PLANO_SAUDE`), `coverage` (billing discount %),
and `seguradora` (insurer, sourced from parametrização group `TIPO_SEGURADORA`). `seguradora` is the
one key of the three that's actually enforced server-side: `POST /health-plans/products` rejects
(`400`) a request whose `coverageRules.seguradora` is missing or blank — this is *not* the same as
the product's real `companyId`/`Company` relation, which still exists on the model but is no longer
surfaced anywhere in the product UI.

---

## 5. Companies — `/companies`

**Roles:** admin, corporate_hr (mutations: admin only)
```
GET    /companies          query: page, limit
GET    /companies/:id
POST   /companies          roles: admin   body: name, taxId, email?, phone?, address?
PATCH  /companies/:id      roles: admin
DELETE /companies/:id      roles: admin
```

---

## 6. Services — `/services`

**Roles:** admin, receptionist, doctor, nurse (mutations: admin only)
```
GET    /services           query: active?
GET    /services/:id
POST   /services           roles: admin   body: name, code (UPPERCASE-WITH-DASHES), description?, durationMinutes, price
PATCH  /services/:id       roles: admin
DELETE /services/:id       roles: admin
```

---

## 7. Staff & Admin-set Passwords (M8)

**Controller roles (default):** admin, receptionist, doctor, nurse

```
GET    /staff/me                                    — resolves the caller's own staff record from the session; roles: all 6 StaffRole values (the web derives the user's role from it)
PATCH  /staff/me/password                           — change own password; body: { currentPassword, newPassword }; roles: all 6 StaffRole values, overriding the controller default below; 400 if newPassword === currentPassword
GET    /staff                                       — active staff list
GET    /staff/:id
POST   /staff                     roles: admin       body: CreateStaffAccountSchema (see below) — creates the user with the password the admin chose; 201 with the created staff; 409 if the email exists
PATCH  /staff/:id/password        roles: admin       body: { password } — sets that user's password ("Alterar senha") and ends their open sessions; 200 { sessionsEnded }; 404 if unknown
PATCH  /staff/:id                 roles: admin
```

```
Create body:
{
  "fullName": "string (2-150)", "email": "string", "role": "admin | doctor | nurse | receptionist | lab_tech | corporate_hr",
  "password": "string — 10-72 chars, an uppercase letter and a digit (PasswordSchema)",
  "jobTitle": "string (optional)", "phone": "string (optional)", "specialtyCode": "string (optional)",
  "companyId": "uuid (optional, corporate_hr only)",
  "availability": [ { "dayOfWeek": 0-6, "startTime": "HH:MM", "endTime": "HH:MM" } ]
}
```

**The admin chooses the password** — when creating a user and later with "Alterar senha" in Gestão de
Acesso. There is no email invitation (removed: no `/staff/invite`, `/staff/invitations*` or
`/public/invitations*`), no server-generated password and no forced change on first login (a
temporary-password / `mustChangePassword` design existed briefly and was removed; the column is
dropped by migration `20261004000200_drop_staff_must_change_password`). Only the argon2id hash is
stored; the plaintext exists in the request body and nowhere else. The web form's "Gerar" button
generates a random password in the browser (`generatePassword` in `apps/web/lib/password-policy.ts`)
that the admin can copy and pass on.

`PATCH /staff/:id/password` ends every open session of that user (`SessionService.destroyAllForStaff`,
which scans `session:*` for the user's `staffId` — no per-user index to drift), so whoever still holds
the old password, or a stolen session, is logged out at once and has to sign in with the new one. When
an admin changes **their own** password, their current session is spared. The self-service routes
(`PATCH /staff/me/password`, and the email reset flow under Authentication above) don't end other
sessions. In dev, the `AUTH_BYPASS` admin fallback applies to an ended session, so a revoked session
looks like the admin rather than a 401 — the 401 is covered by the integration spec, which runs
without the bypass. ❌ No MFA/TOTP of any kind exists — that was a Keycloak feature (never actually
enforced for pre-existing accounts even then) and has no replacement.

There is no `POST /staff/:id/shifts` or `POST /staff/:id/leave` endpoint — `StaffShift` and
`LeaveRequest` rows exist in the schema and are honoured by the appointments-availability logic,
but nothing in the running app can create or approve one.

---

## 8. BFF — Backend for Frontend

Screen-aggregate endpoints collapsing multi-request UI patterns into one parallel server-side
fetch. Same auth/roles as their constituent resources.

### GET `/bff/patient-screen/:id`
Full patient profile (incl. health plan + product name) and merged timeline in one request.
```
Response 200: { "patient": {...}, "timeline": [...] }
```

### GET `/bff/staff`
Active staff list shaped for dropdowns.

### GET `/bff/billing-summary`
```
Response 200: { "issuedCount": number, "collectedAmount": number, "overdueCount": number }
```
**Fixed (2026-09-16):** `collectedAmount` (this month) is now `sum(Payment.amount)` filtered by
`Payment.paidAt`. It previously summed `Invoice.amountPaid` filtered by `status = 'paid' AND
Invoice.createdAt` this month, which undercounted: it missed `partially_paid` invoices (money
already collected, just not the full total yet) and any invoice created in an earlier month but
paid this month — the common shape for the appointment-completion auto-invoice (`draft` created at
completion, paid later).

---

## 9. Public (unauthenticated) — `/public`

**Auth:** none (`@Public()`) — rate-limited at 60 req/min per IP (`@Throttle`) on every route below.

```
GET  /public/services                          — active services for the booking widget
GET  /public/staff                             — staff list for the booking widget
GET  /public/availability      query: serviceId, staffId?, date
POST /public/bookings          body: PublicBookingSchema (below)
```

```
PublicBookingSchema:
{
  "fullName": "string (2-120)",
  "phone": "Cabo Verde number — 7 local digits, with or without +238",
  "dateOfBirth": "YYYY-MM-DD — real date, not future",
  "email": "string (optional)", "gender": "male | female | other (default other)",
  "serviceId": "uuid", "staffId": "uuid", "scheduledAt": "ISO8601 with offset",
  "notes": "string (optional)",
  "consentGiven": "must be literal true — the API rejects anything else"
}
Response 201: the created Appointment (patient found-or-created by phone; consentGiven flows
  through from this real, validated value — it is not assumed)
```

---

## 10. Settings & Parametrização

### `/settings` — roles: admin, receptionist, doctor, nurse (mutations narrower, see below)
```
GET   /settings                         roles: all 6 StaffRole values — all settings keyed by name (secrets masked, e-Fatura excluded)
PATCH /settings/clinic              roles: admin, receptionist  — validated; only an admin may change `name` and `nif` (they are the emitter of every fiscal document)
PATCH /settings/notifications       roles: admin, receptionist  — feature toggles (wa_confirm, wa_cancel, wa_reminder, email_daily, email_overdue)
PATCH /settings/access-control      roles: admin
PATCH /settings/integration/:key    roles: admin                — e.g. integration_whatsapp, integration_email_smtp (e-Fatura has its own /efatura API and is rejected here)
```

### `/parametrizacao` — roles: admin, receptionist, doctor, nurse, lab_tech (mutations: admin only)
Admin-configurable dropdown option lists (e.g. expense categories).
```
GET    /parametrizacao              — grouped counts by `nome`
GET    /parametrizacao/:nome        — entries for one group
POST   /parametrizacao   roles: admin   body: { nome: SCREAMING_SNAKE_CASE, valor, codigo?, descricao?, ordem?, ativo? }
PATCH  /parametrizacao/:id   roles: admin
DELETE /parametrizacao/:id   roles: admin
```

---

## 11. Documents

### GET `/documents/:id/download-url`
**Roles:** admin, doctor, nurse, receptionist, lab_tech, patient
```
Response 200: { "url": "signed R2 download URL" }
```
There is **no upload endpoint** — nothing in the running app can currently create a
`PatientDocument` row via the API.

---

## 12. Analytics (M10)

Added 2026-09-12. Covers the appointment/patient-side metrics Financeiro's own summary (§3)
doesn't — that endpoint remains the place for revenue/expense reporting; this one is appointment
volume, attendance, and plan-mix. No materialised views, no exports (PDF/Excel/CSV) — those parts
of `modules/M10-analytics-reporting.md`'s original design remain unimplemented.

### GET `/analytics/summary`
**Roles:** admin, doctor, nurse
```
Query: ?from=YYYY-MM-DD&to=YYYY-MM-DD   (both optional — default from = Jan 1 of the current
                                          year, to = now, same convention as /financeiro/summary)
Response 200: {
  "appointmentsByMonth": [{ "month": "2026-09", "count": 32 }],
  "totalAppointments": 32,
  "attendanceRate": { "completed": 8, "noShow": 0, "rate": 100 },  // rate is null with no
                                                                     // completed/no_show at all
  "topServices": [{ "service": "Consulta Dentária", "count": 24 }],  // top 8
  "peakHours": [{ "hour": 9, "count": 20 }],   // only hours with >=1 appointment; hour is 0-23
  "activePatients": 7,           // snapshot: patients with >=1 appointment in the trailing 12
                                  // months from now — NOT scoped to from/to, same reasoning as
                                  // FinanceiroSummary.receivables
  "planDistribution": [{ "label": "Particular", "count": 7, "pct": 100 }]  // same active-patient
                                                                             // snapshot, grouped
                                                                             // by health-plan
                                                                             // product name or
                                                                             // "Particular"
}
```

---

## 12b. WhatsApp Inbox (M3, Phase 1)

Webhook (public — authenticated by Meta's HMAC signature, not a session):

```
GET  /whatsapp/webhook   ?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…   → echoes the challenge; 403 on a wrong token
POST /whatsapp/webhook   header X-Hub-Signature-256: sha256=<HMAC of raw body>     → 200 {received:true}; 403 on a missing/invalid signature
```

Both secrets live in the `integration_whatsapp` setting (`webhookToken` = verify token, `appSecret`
= Meta app secret; both masked in `GET /settings`). Throttled at 600 req/min for Meta bursts.

Inbox (roles: admin, receptionist):

```
GET   /whatsapp/conversations              ?status=open|resolved &assignee=me|unassigned|<staffId> &page &limit
GET   /whatsapp/conversations/:id          thread (last 200 messages, decrypted); marks it read; @AuditView
POST  /whatsapp/conversations/:id/messages { body, idempotencyKey? }   400 if the 24h window is closed
PATCH /whatsapp/conversations/:id/assign   { staffId | null }
PATCH /whatsapp/conversations/:id/resolve
PATCH /whatsapp/conversations/:id/link-patient { patientId }
```

Message bodies are AES-256-GCM encrypted at rest. Socket.io namespace `/whatsapp` emits
`whatsapp:updated {conversationId}` (id only — no content over the unauthenticated socket).

---

## 12c. CID-11 search & note diagnoses

### GET `/icd/status` — roles: admin, doctor
`{ enabled }` — the release gate. Off in a production build unless `CID11_ENABLED=true`. While off, `GET /icd` is a 404
and a note write that adds a new code is a 400 (codes already on the note still save).

### GET `/icd?q=&all=` — roles: admin, doctor
`q` 2–80 characters (name, code or acronym); `all=true` searches every chapter, otherwise text matches are limited to
chapter 06. Returns at most 20 `{ code, title, chapter, uri, release }`.

### `diagnoses` on clinical notes
`POST /patients/:patientId/clinical-notes` and `PATCH /clinical-notes/:id` accept
`diagnoses: [{ code, role: "principal"|"secondary", certainty: "provisional"|"confirmed" }]` — at most 10, no
duplicates, exactly one principal when non-empty; an unknown code is a 400. Omitted leaves them alone, `[]` clears
them. Every note returned carries `diagnoses: [{ code, title, uri, release, role, certainty }]`. A `PATCH` that omits
`riskLevel` leaves it unchanged (it used to reset it to `none`).

## 13. Not implemented

The following modules from the original design have **no backend at all** — no controller, no
service, no database table (see `DATABASE-SCHEMA.md` §§8–11 for detail). (M3 WhatsApp is no
longer in this list — its Phase 1 inbox is built, see §12b below.)

| Module | State |
|---|---|
| M5 — Exam Results | Only `exam_requests` exists as a schema stub, no controller/service at all; no result field, no `/exam-requests/:id/results`, no token-based download |
| M9 — Home Visits | 🎭 UI mockup only. No `/home-visits/*` routes |

---

## 14. Common HTTP Status Codes

| Code | Meaning | When Used |
|---|---|---|
| 200 | OK | Successful GET/PATCH/some POST |
| 201 | Created | Successful POST creating a resource |
| 202 | Accepted | Async work queued (e.g. E-Fatura retry) |
| 400 | Bad Request | Zod validation error, or a business rule (outside business hours, already paid, etc.) |
| 401 | Unauthorised | Missing/expired token (unless `AUTH_BYPASS=true` in dev) |
| 403 | Forbidden | Insufficient role |
| 404 | Not Found | Resource doesn't exist or is soft-deleted |
| 409 | Conflict | Double-booking, duplicate phone/NIF, temporarily locked slot |
| 429 | Too Many Requests | Rate limit hit (public routes only, today) |
| 500 | Internal Server Error | Unexpected server error |

---

## 14. Rate Limiting

`ThrottlerGuard` (`@nestjs/throttler`, in-memory storage — not Redis-backed) is registered
globally, so every route gets a default limit unless overridden per-route.

| Endpoint Group | Limit | Status |
|---|---|---|
| Everything (global default) | 300 req/min per IP | ✅ Enforced |
| Public (`/public/*`) | 60 req/min per IP | ✅ Enforced (`@Throttle` override, stricter than the default) |
| `POST /auth/login`, `POST /auth/forgot-password` | 5 req/min per IP | ✅ Enforced — plus a separate, per-account Redis lockout (5 failed logins / 15min → 15min lock) that isn't IP-based at all |

The WhatsApp webhook (`POST /whatsapp/webhook`) is throttled at 600 req/min — sized for Meta delivery
bursts, not the original design's 1000. The "10 req/min auth endpoints" row is now real,
at a stricter 5 req/min, since real `/auth/*` endpoints exist (see the **Authentication** section
above) — this replaced the original design's assumption that Keycloak/NGINX would handle it.

---

*CAP 360 · API Specification · regenerated from the actual controllers — 2026-09-16 (server-side
status-transition validation on `PATCH /appointments/:id/status` closes a duplicate-draft-invoice
bug; new `POST /appointments/:id/invoice` manual retry endpoint; a `draft` invoice's first payment
now issues it and queues E-Fatura submission); previously 2026-09-12 (appointment-completion
duration → proportional draft-invoice pricing, editable draft line items)*
