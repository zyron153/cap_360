# M6b — e-Fatura through Techplace (api.techplace.cv)

> Status: **moved to Techplace's integration API (`/integracao/*`) and deployed to staging 2026-12-04 with the
> transport still off; no sale issued from the CAP360 screens through it yet.** Off by default: the API keeps using the DNRE-direct transport
> ([M6a](M6a-efatura-direct-integration.md)) unless `EFATURA_PROVIDER=techplace`. The DNRE-direct code is deleted
> only after Gate B below.
> Source: Techplace's public docs (https://api.techplace.cv, updated 2026-12-02).

## Why

Techplace is a CV invoicing/POS vendor that signs and reports to DNRE itself. Going through it was expected to
remove what the direct integration needs from the clinic. **Ilhapay contradicts the PE-account part**: the clinic
still needs its own PE account and a series created there.

## Ilhapay — the Techplace web ERP (checked 2026-10-08, read-only)

`https://ilhapay.techplace.cv` is the web ERP the clinic uses with Techplace (entity `CAPCV`).

- It issues FT, FR, TV, RC, NC, ND, DV, NA, NL, FP, DT — credit notes and receipts exist in the ERP, just not in
  the integration API. Each invoice has a "Doc. Fiscais Eletrónico" column (`DFE_ENVIADO`), and the entity has a
  *Modo Emissão* (Online / Offline / Off).
- It asks for Código LED + OAuth Client ID + Client Secret. Per the manual (v11 §11.5) the OAuth client belongs to
  the **software owner**, so Client ID/Secret come from Techplace; the clinic needs a PE user and one LED per series.
  On 2026-12-01 series 2026 existed, the repository was *Teste*, and LED and credentials were empty.

## API used

Auth: `Authorization: Bearer sat_…`, one token per company, no expiry. Server env `TECHPLACE_TOKEN` (never stored in
the database or shown in the UI). **No sandbox: the token writes into the real company.**

| Need | Route | Notes |
|---|---|---|
| Issue a sale | `POST /api/v1/integracao/fatura` | `numero_externo, tipo (FT/FR/TV), cliente{nif,nome}, linhas[{produto_id or codigo_externo, quantidade, preco}], pagamentos[{metodo_id}], nota`. Returns `id, numero, total`. Same `numero_externo` → the same document, `repetido: true` |
| Read a sale | `GET /api/v1/integracao/fatura/:numeroExterno` | 404 `NOT_FOUND` when there is none |
| Create a service | `POST /api/v1/produto` | `nome, preco, iva_id, tipo: "servico", codigo_externo`; 409 `DUPLICATE_ENTRY` |
| Test the connection | `GET /api/v1/integracao/token`, `/integracao/referencias` | company, permissions, VAT rates, payment methods |
| **Credit note, receipt, cancellation, DNRE status, IUD, QR/PDF, webhooks** | **none documented** | `tipo: "NC"` is refused, although the token holds `DOC_NC`/`DOC_RC` |

The old `/fatura/sincronizador`, `/cliente/sincronizador` and `/produto/registrar` are now labelled WinOficinas
(IP-restricted) and are no longer used. On 2026-12-04 they still answered an empty, unauthenticated POST from an
unlisted IP with a field-validation 400, not 401/403.

## Verified live (2026-12-04)

- Token accepted from a developer PC and from the staging VPS; lookups; categories (empty).
- Test Fatura-Recibo **FR2026-1** (100 CVE, cash, existing test customer and article): 201, `total` 100; read back;
  resend returned the same document (`repetido: true`).
- The CAP360 client itself: lookups, reading FR2026-1, `NOT_FOUND`, and the token being accepted on `/produto`
  (empty body).

**Not verified:** creating an article with `/produto`; a line by `codigo_externo`; a Talão with no customer; a UUID
as `numero_externo`; how FR2026-1 shows in Ilhapay and whether it reached DNRE.

## What the code does

Reuses the whole existing pipeline (queue, sweeper, `efatura_submissions` rows, `planVoid`, the invoice detail
panel). Only preparation/sending differ — `techplace/` plus a branch in `EFaturaService.process()`.

| Situation | Result |
|---|---|
| Paid in full on one day (that of the last payment), patient has a NIF | **Fatura-Recibo** with NIF + name (Techplace creates the customer), `accepted` with `externalId`/`externalCode` |
| Paid in full on one day, no NIF, < 20 000 CVE | **Talão de Venda**, no customer |
| Unpaid or partly paid, patient has a NIF (a Fatura) | parked `pending` / `TECHPLACE_UNSUPPORTED` until paid in full: the API takes an unpaid FT but not its receipts |
| Receipt for a payment already inside a Fatura-Recibo/Talão | `not_required` |
| Any other receipt, a credit note, a void | parked `TECHPLACE_UNSUPPORTED` — a human does it in Ilhapay |
| Refused (`success:false`) | `rejected` with Techplace's code and message; *Retentar* re-sends |
| No answer, 5xx, 429 | `error`, retried automatically — safe under the same `numero_externo` |
| Bad or under-permissioned token | `error` / `TP_UNAUTHORIZED` with Techplace's message |
| Techplace's total ≠ the invoice total | `error` / `TECHPLACE_TOTAL_MISMATCH`: the sale exists, never POSTed again; fix it in Ilhapay, then *Retentar* re-reads it |
| Invoice cancelled after a send whose answer was lost | looked up by `numero_externo`: found → kept, void parked for a human; not found → both cancelled |

## Choices to know about

- `numero_externo` is the **submission id**, not the invoice number: local, staging and production share one
  Techplace company, so invoice numbers would collide and return another environment's document. The invoice
  number goes in `nota`.
- `preco` is tax-inclusive (the route's default; CAP prices are).
- **No discount field is documented:** a health-plan discount is spread over the line prices in proportion, so the
  document shows net prices and no discount line (accountant to confirm). A line whose net total does not divide by
  its quantity goes as quantity 1.
- One payment method per sale (the largest same-day payment).
- An article that already exists is referred to by `codigo_externo` (our service code).
- `services.techplaceProductId` values are Techplace article ids of the one company.

## Configuration

API env: `EFATURA_PROVIDER=techplace` (default `dnre`), `TECHPLACE_TOKEN`, optional `TECHPLACE_BASE_URL` (default
`https://api.techplace.cv`). `docker-compose.prod.yml` passes the first two. In *Configurações → Integrações →
E-Fatura CV* (admin): payment-method ids, the IVA rate id for new articles, optionally a generic article for lines
without a service. *Testar ligação* shows the company and lists the ids.

## Open questions for Techplace (techplace.cv@gmail.com)

1. Credit notes, receipts (RC) and cancellation through the integration API — the token already has the permissions.
2. DNRE outcome of a sale (IUD, authorized/rejected) and the QR/PDF the patient must receive.
3. Does a document issued through the API go to DNRE under the clinic's series and LED? Is there a test company?
4. A discount field and a sale-date field (a send retried after an outage is dated the day it is sent).
5. The old write routes should reject unauthenticated requests before validating fields.
6. Restrict the token to the server's IP and to the permissions CAP360 needs (FR, TV, articles).
7. Rate limits, uptime commitment, and a data-processing agreement (patient name, NIF, service names).

## Phases

1. **Done** — issue path on `/integracao/*`, parking of what it cannot do, config UI, tests (mapper, client, service).
2. When 2 is answered: bring the DNRE outcome back (write `iud`). When 1 is: unpaid Fatura + receipts.
3. **Gate B** (credit note and void work through the API): implement `credit_note`/`cancel`, then delete `dfe/`,
   `efatura-auth|client.service.ts`, the XSD fixtures, the DNRE config fields/UI, `efatura_counters`, the signed-XML
   columns and the `EFATURA_PROVIDER` switch. Until then, voiding a sale reported through Techplace is done in Ilhapay.
