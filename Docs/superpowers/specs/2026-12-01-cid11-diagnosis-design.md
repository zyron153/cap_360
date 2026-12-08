# CID-11 diagnosis in consultations: design

**Status:** approved 2026-12-01 with the changes in §2.1. Nothing is built yet.

## 1. Intent

Help clinicians diagnose during a consultation by searching CID-11 in Portuguese, recording coded
diagnoses on the session note, and reusing them in the patient history, a declaration and clinic
statistics. This reverses M7 §2.5, which dropped ICD coding because nobody had asked for it.

**Goals**
- Find the right code in a few keystrokes, typing European Portuguese, a code or a common acronym.
- Record it without slowing down the note.
- Keep diagnoses as protected as the rest of the clinical note.

**Non-goals:** a symptom-to-diagnosis suggester, diagnostic criteria inside the app,
post-coordination (extension codes), ICD-10 mapping, a cross-consultation problem list with
active/remission/resolved status, insurer claims.

**Anti-goals:** a diagnosis ever appearing on an invoice, receipt, e-Fatura XML, WhatsApp message or
anything `corporate_hr`, reception or nursing can see. A mandatory diagnosis that pushes clinicians
to label a patient before they are ready.

## 2. Constraints (checked 2026-12-01)

- **Release 2026-01**, Portuguese. Newer than the 2024-01 browser link in the request.
  Source: `https://icdcdn.who.int/static/releasefiles/2026-01/SimpleTabulation-ICD-11-MMS-pt.zip`.
- The Portuguese is **Brazilian** ("Transtorno de déficit de atenção e hiperatividade").
- The file has **titles only** (Portuguese and English), no synonyms or index terms.
- **Licence CC BY-ND 3.0 IGO** ([text](https://icd.who.int/en/docs/ICD11-license.pdf)): embedding in
  software is allowed if code, title and URI are kept and WHO is cited. Titles must not be changed or
  translated without a separate WHO agreement. Our own added data must be marked as not from WHO.

### 2.1 European Portuguese is required (decided 2026-12-01)

Titles must be European Portuguese (pt-PT), not Brazilian.

- No official pt-PT ICD-11 was found. WHO's Portuguese was translated into Brazilian Portuguese
  with PAHO ([article](https://pmc.ncbi.nlm.nih.gov/articles/PMC10566570/)).
- The licence does not let us translate titles ourselves. WHO's reference guide says a translator
  must contact WHO and receive written permission in a formal contract. A request is drafted in
  [2026-12-01-who-translation-request.md](2026-12-01-who-translation-request.md).
- Development and staging use WHO's current Portuguese titles.
- **Release gate:** phase 1 does not go to production until authorised pt-PT titles are loaded.
  Notes copy the title when a diagnosis is recorded, so an early release would leave Brazilian
  titles in records permanently. Lifting the gate is the product owner's call.
- The generator reads a file in WHO's tabulation format, so an authorised pt-PT file in that
  format replaces the titles with a new data migration and no code change.
- Everything the clinic writes (labels, messages, declaration, search terms) is pt-PT now.

## 3. Approaches considered

| Decision | Chosen | Rejected, and why |
|---|---|---|
| Data source | Import into our Postgres | WHO online API (external dependency, search terms leave the clinic); WHO container (one more service to run). Both have better search than ours. |
| Storage | Encrypted field on `ClinicalNote` | Plain row per diagnosis (easy SQL, but diagnoses readable in any database copy) |
| Terminology | pt-PT titles under WHO agreement; built meanwhile on WHO's titles (§2.1) | Own unlicensed translation (breaches the licence); releasing with Brazilian wording (rejected) |
| Insurers | Declaration PDF the patient hands over | Claims feature (none exists today) |
| Delivery | Three phases | One release (would wait on the declaration wording) |

## 4. Workflow

1. Reception checks the patient in; the clinician starts the consultation (unchanged).
2. The clinician writes the note. Under **Avaliação** they search and add a diagnosis, or tap
   **Repetir diagnósticos anteriores**.
3. Each diagnosis is **Principal** or **Secundário**, and **Provisório** or **Confirmado**.
4. Autosave, finalize, the 24 h edit window and "Guardar e concluir consulta" work as today.
5. Later: the diagnosis shows wherever the note is readable; a declaration can be issued from a
   finalized note (phase 2); the admin sees counts (phase 3).

## 5. Phase 1: search, consultation, history

### 5.1 Note editor (`records/note/page.tsx`)

New optional block between **Avaliação** and **Plano**:

```
Diagnóstico (CID-11)                                   opcional
┌──────────────────────────────────────────────────────────────┐
│ 🔍 Pesquisar por nome, código ou sigla…                      │
└──────────────────────────────────────────────────────────────┘
  [ ] Pesquisar em toda a CID-11   (por omissão: capítulo 06)
  ↻ Repetir diagnósticos anteriores

┌──────────────────────────────────────────────────────────────┐
│ 6B00  Transtorno de ansiedade generalizada          ↗   ✕    │
│ (Principal | Secundário)   (Provisório | Confirmado)         │
├──────────────────────────────────────────────────────────────┤
│ 6B43  Transtorno de adaptação                       ↗   ✕    │
│ (Principal | Secundário)   (Provisório | Confirmado)         │
└──────────────────────────────────────────────────────────────┘
CID-11 2026-01 © OMS · CC BY-ND 3.0 IGO
```

Results list while typing:

```
  6A05     Transtorno de déficit de atenção e hiperatividade
  6A05.0   … apresentação predominantemente desatenta
  6A05.1   … apresentação predominantemente hiperativa-impulsiva
```

Rules
- Search starts at 2 characters, shows 20 results, is keyboard operable (arrows, Enter, Esc). Enter
  in this box never saves or concludes the note.
- ↗ opens the entry in WHO's browser (new tab) to read its description before choosing.
- The first diagnosis added is Principal, the rest Secundário; all start Provisório. Choosing a new
  Principal demotes the old one.
- At most 10, no duplicates. A non-empty list has exactly one Principal.
- Never required to finalize. No chip in the sticky progress bar, whose chips mean "required".
- "Repetir…" copies from the last finalized note, keeping role and certainty. Nothing is carried
  over automatically.
- Read-only notes show the cards without controls. Phone: full width, toggles wrap under the title.
- "Autosave only if there is content" must count diagnoses, or a diagnosis-only draft is lost.
- Two-tab merge (`_note-merge.ts`): the whole list is one section, "Diagnóstico".

### 5.2 Patient history

- `NoteSections` (`_note-shared.tsx`) gains a Diagnóstico block, which covers the patient page's
  expanded notes and the editor's "Sessões anteriores".
- Code chips (`6B00`, full title on hover and for screen readers) on note rows in the patient page
  and in `/records` → Histórico.
- Editor context sidebar: the last finalized note's diagnoses, above "Plano da sessão anterior".
- Visibility is exactly the note's: author, admin, and the covering-doctor read exception.

### 5.3 Data

- **`IcdCode`** table: `code` (key), `title`, `titleEn`, `chapter`, `uri`, `isResidual`,
  `searchText` (lower-case, no accents; our addition), `release`.
- Rows: coded categories excluding chapters X, V and 26 (extension codes, functioning, traditional
  medicine): about 17,000, of which 858 are in chapter 06.
- Loaded by a **Prisma migration generated from WHO's file** by a small script, so dev, CI, staging
  and production get it with no extra deploy step. Cost: a few MB of SQL in git per release.
- **`ClinicalNote.diagnoses`**: nullable encrypted text holding a JSON list of
  `{ code, title, uri, release, role, certainty }`. Title and URI are copied at the time of
  recording, so a later release never rewrites an old record.

### 5.4 API

- `GET /icd?q=&all=` (admin, doctor).
- Note create/update accept `diagnoses: [{ code, role, certainty }]`. The server fills title, URI
  and release from `IcdCode` and rejects unknown codes. Codes already on the note keep their stored
  copy.
- One-Principal and no-duplicate rules live in `@cap/types`, shared by API and editor.

### 5.5 Search behaviour

- Every typed word must match `searchText` (Portuguese or English title). A code prefix also matches.
- Order: exact code, code prefix, title starting with the query, then the rest; residual "other /
  unspecified" entries last.
- **Our search terms**, one small file, applied to the query and never to WHO's titles:
  - wording: `perturbação → transtorno`, `défice → déficit`, `stress → estresse`
  - acronyms: `PHDA, TDAH → 6A05`; `PEA, TEA → 6A02`; `PSPT, TEPT → 6B40`; `TOC, POC → 6B20`;
    `TAG, PAG → 6B00`
  - Accepted as the starting list (2026-12-01). Wording pairs work in both directions, so they
    keep working when the titles become pt-PT.

## 6. Phase 2: declaration PDF

- **Emitir declaração** on a finalized note (editor and patient page), for its author or admin only.
- Dialog: purpose or recipient; which diagnoses to include (confirmed Principal preselected,
  provisional ones labelled "provisório"); a required checkbox, "O paciente autorizou a inclusão do
  diagnóstico".
- PDF (pdfkit, like the receipt): clinic header, patient name, consultation date, code and title,
  clinician name, signature and stamp space, CID-11 citation. No note text.
- Generated on demand, not stored; each issue is written to the audit log.
- Referrals and prescriptions have no PDF today and get none here.

### 6.1 Wording and registration number (builder's call, delegated 2026-12-01)

- `Staff` gains an optional **N.º de cédula profissional** (`professionalNumber`), edited by admin
  on the staff form and printed only when filled in. A declaration for a third party should
  identify the signer, and an optional field blocks nobody.
- The consent checkbox reads "O paciente (ou o representante legal) autorizou a inclusão do
  diagnóstico", since the clinic may see minors.
- Text:

> **DECLARAÇÃO**
>
> Para os devidos efeitos, declara-se que **{nome do paciente}** foi atendido(a) nesta clínica em
> {data da consulta}, tendo sido registado o seguinte, segundo a Classificação Internacional de
> Doenças (CID-11):
>
> {código} — {título} ({principal | secundário}{, provisório})
>
> A presente declaração destina-se a {finalidade} e é emitida a pedido do(a) próprio(a) ou do seu
> representante legal, com autorização para a inclusão do diagnóstico.
>
> {data de emissão}
>
> ______________________________
> {nome do clínico} — {função}
> N.º de cédula profissional: {número}
>
> CID-11 {versão} © Organização Mundial da Saúde — CC BY-ND 3.0 IGO

## 7. Phase 3: statistics

- A **Diagnósticos (CID-11)** card on the Analytics page, rendered and served to **admin only**
  (the analytics endpoint also allows nurses, so this is a separate endpoint).
- Period filter; per code: distinct patients and consultations, confirmed and provisional separately,
  Principal only by default with a toggle for all. Finalized notes only. No patient names.
- The app decrypts the period's diagnoses and counts in memory. Fine at clinic scale; if it gets
  slow, move to a separate aggregate store.
- No hiding of small counts, since only admin sees them and admin already reads every note. Add it
  before showing or exporting this to anyone else.

## 8. Checks

- Unit: encryption round trip; unknown code rejected; one-Principal and duplicate rules; search
  normalisation and aliases; merge of the diagnosis list.
- One e2e: search, add, autosave, finalize, see it on the patient page.
- Docs to update when built: M7 (§2.5, §7, UI table), API-SPEC, DATABASE-SCHEMA, SECURITY, PRD.

## 9. Left to the builder

Component structure, reuse of an existing search/combobox pattern, exact styling.

## 10. Open

1. WHO permission for a pt-PT translation, and who produces it (blocks the production release).
2. A clinician should look over the declaration text before phase 2 ships.
