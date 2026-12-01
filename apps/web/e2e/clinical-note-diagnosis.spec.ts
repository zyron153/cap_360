/**
 * E2E: coded CID-11 diagnoses on the clinical note — search, add, toggle, autosave, finalize, repeat the previous
 * ones, remove, the two-tab merge, and the history views.
 *
 * Setup/teardown via the API directly (helpers inlined: Playwright's loader can't import a sibling module under every
 * Node version this repo is run with). E2E_API points both the setup calls and the browser's /api traffic at a
 * different API instance; unset, it is the same API the web app proxies to.
 *
 * Debris: drafts are discarded; finalized notes can't be deleted by any API and stay on the erased test patient.
 */
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";

const API = process.env.E2E_API ?? "http://localhost:4000/v1";
const SECTIONS = { presentingConcerns: "Motivo", observations: "Observações", assessment: "Avaliação", plan: "Plano" };
let patientId: string;

async function shim(page: Page) {
  if (!process.env.E2E_API) return;
  await page.route("**/api/**", (route) =>
    route.continue({ url: route.request().url().replace(/^https?:\/\/[^/]+\/api\//, `${API}/`) }),
  );
}

type Note = { id: string; finalizedAt: string | null; diagnoses: { code: string; role: string; certainty: string; title: string }[] };

const notes = async (request: APIRequestContext): Promise<Note[]> =>
  request.get(`${API}/patients/${patientId}/clinical-notes?limit=100`).then((r) => r.json());
const noteById = async (request: APIRequestContext, id: string): Promise<Note> =>
  request.get(`${API}/clinical-notes/${id}`).then((r) => r.json());

async function createNote(request: APIRequestContext, data: Record<string, unknown>): Promise<Note> {
  const r = await request.post(`${API}/patients/${patientId}/clinical-notes`, { data: { sessionType: "individual", ...SECTIONS, ...data } });
  expect(r.status(), "create note").toBe(201);
  return r.json();
}

const search = (p: Page) => p.getByRole("combobox", { name: "Pesquisar diagnóstico CID-11" });
const remove = (p: Page, code: string) => p.getByRole("button", { name: `Remover ${code}` });
const radio = (p: Page, group: string, name: string) => p.getByRole("radiogroup", { name: group }).getByRole("radio", { name, exact: true });
const saved = (p: Page) => expect(p.getByText(/Rascunho guardado/)).toBeVisible();

async function add(p: Page, query: string, code: string) {
  await search(p).fill(query);
  await p.getByRole("option", { name: new RegExp(`^${code} `) }).click();
  await expect(remove(p, code)).toBeVisible();
}

test.beforeEach(async ({ page }) => shim(page));

test.beforeAll(async ({ request }) => {
  const r = await request.post(`${API}/patients`, {
    data: {
      fullName: "E2E Diagnostico CID", dateOfBirth: "1985-06-20", gender: "female",
      phone: `+23897${Math.floor(10000 + Math.random() * 90000)}`, consentGiven: true,
    },
  });
  expect(r.status(), "create patient").toBe(201);
  patientId = (await r.json()).id;
});

test.afterAll(async ({ request }) => {
  if (!patientId) return;
  for (const n of (await notes(request)).filter((x) => x.finalizedAt === null)) {
    expect((await request.delete(`${API}/clinical-notes/${n.id}`)).ok(), `discard draft ${n.id}`).toBeTruthy();
  }
  expect((await request.delete(`${API}/patients/${patientId}`)).ok(), "erase the patient").toBeTruthy();
});

test("search, add, autosave and finalize a diagnosis", async ({ page, request }) => {
  await page.goto(`/records/note?patientId=${patientId}`);
  await add(page, "ansiedade generalizada", "6B00");
  await expect(radio(page, "Função — 6B00", "Principal")).toBeChecked();
  await expect(radio(page, "Certeza — 6B00", "Provisório")).toBeChecked();
  await saved(page);
  await page.reload();
  await expect(remove(page, "6B00")).toBeVisible();

  for (const [name, value] of [["Motivo / Estado apresentado", "m"], ["Observações", "o"], ["Avaliação", "a"], ["Plano", "p"]]) {
    await page.getByRole("textbox", { name, exact: true }).fill(value);
  }
  await page.getByRole("button", { name: "Guardar nota" }).click();
  await expect(page).not.toHaveURL(/\/records\/note/);
  const finalized = (await notes(request)).find((n) => n.finalizedAt);
  expect(finalized!.diagnoses).toMatchObject([{ code: "6B00", role: "principal", certainty: "provisional" }]);
});

test("the diagnosis shows in the patient history, the history list and the next note", async ({ page }) => {
  await page.goto(`/patients/${patientId}`);
  const row = page.locator("details").filter({ hasText: "6B00" }).first();
  await expect(row.locator("summary")).toContainText("6B00");
  await row.locator("summary").click();
  await expect(row.getByText(/6B00 — .*ansiedade generalizada/i)).toBeVisible();

  await page.goto("/records");
  await page.getByRole("tab", { name: "Histórico" }).or(page.getByRole("button", { name: "Histórico" })).first().click();
  await expect(page.getByRole("link").filter({ hasText: "E2E Diagnostico CID" }).filter({ hasText: "6B00" }).first()).toBeVisible();

  await page.goto(`/records/note?patientId=${patientId}`);
  const card = page.getByRole("region", { name: "Diagnóstico da sessão anterior" });
  await expect(search(page)).toBeVisible(); // the editor has loaded
  // Below xl the patient context is folded behind a button.
  const fold = page.getByRole("button", { name: /Contexto do paciente/ });
  if (await fold.isVisible()) await fold.click();
  await expect(card.getByText(/6B00 — /)).toBeVisible();
});

test("repeat the previous diagnoses, add another, move the principal and confirm", async ({ page, request }) => {
  await createNote(request, { diagnoses: [{ code: "6B00", role: "principal", certainty: "confirmed" }] });
  const draft = await createNote(request, { draft: true });
  await page.goto(`/records/note?noteId=${draft.id}`);

  await page.getByRole("button", { name: "Repetir diagnósticos anteriores" }).click();
  await expect(radio(page, "Certeza — 6B00", "Confirmado")).toBeChecked();
  await add(page, "adaptação", "6B43");
  await radio(page, "Função — 6B43", "Principal").click();
  await expect(radio(page, "Função — 6B00", "Secundário")).toBeChecked();
  await radio(page, "Certeza — 6B43", "Confirmado").click();
  await expect.poll(async () => (await noteById(request, draft.id)).diagnoses.map((d) => `${d.code}:${d.role}:${d.certainty}`))
    .toEqual(["6B00:secondary:confirmed", "6B43:principal:confirmed"]);
  await expect(page.getByRole("link", { name: "Ver descrição de 6B43 na OMS" })).toHaveAttribute("href", /icd\.who\.int\/browse\/2026-01\/mms\/pt#\d+/);
});

test("a diagnosis outside chapter 06 needs the whole-classification search", async ({ page }) => {
  await page.goto(`/records/note?patientId=${patientId}`);
  await search(page).fill("insónia");
  await expect(page.getByText("Nenhum resultado.")).toBeVisible();
  await page.getByRole("checkbox", { name: "Pesquisar em toda a CID-11" }).check();
  await search(page).click();
  await expect(page.getByRole("option", { name: /^7A00 / })).toBeVisible();
});

test("removing the only diagnosis of a text-less draft is saved", async ({ page, request }) => {
  await page.goto(`/records/note?patientId=${patientId}`);
  await add(page, "ansiedade generalizada", "6B00");
  await saved(page);
  const id = new URL(page.url()).searchParams.get("noteId")!;
  await remove(page, "6B00").click();
  await expect.poll(async () => (await noteById(request, id)).diagnoses).toEqual([]);
  await page.reload();
  await expect(search(page)).toBeVisible();
  await expect(remove(page, "6B00")).toHaveCount(0);
});

test("Enter and Ctrl+Enter in the search box never save the note", async ({ page, request }) => {
  const draft = await createNote(request, { draft: true });
  await page.goto(`/records/note?noteId=${draft.id}`);
  await expect(page.getByRole("button", { name: "Guardar nota" })).toBeEnabled();
  await search(page).focus();
  await page.keyboard.press("Control+Enter");
  await search(page).fill("ansiedade generalizada");
  await expect(page.getByRole("option", { name: /^6B00 / })).toBeVisible();
  await page.keyboard.press("Enter"); // picks the highlighted result
  await expect(remove(page, "6B00")).toBeVisible();
  await page.waitForTimeout(1000);
  await expect(page).toHaveURL(/\/records\/note/);
  expect((await noteById(request, draft.id)).finalizedAt).toBeNull();
});

// The list lags the typing by the debounce: Enter must never pick from the previous query's results.
test("Enter right after typing more never picks a result of the earlier query", async ({ page }) => {
  await page.goto(`/records/note?patientId=${patientId}`);
  await search(page).fill("6B0");
  await expect(page.getByRole("option", { name: /^6B00 / })).toBeVisible();
  await search(page).press("1"); // now "6B01"; the list on screen is still the one for "6B0"
  await search(page).press("Enter");
  await expect(page.getByRole("option", { name: /^6B01 / })).toBeVisible();
  await expect(remove(page, "6B00")).toHaveCount(0);
});

test("a code removed while the first save is still in flight is not left on the server", async ({ page, request }) => {
  await page.route("**/api/patients/*/clinical-notes", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await new Promise((r) => setTimeout(r, 4000));
    await route.fallback();
  });
  await page.goto(`/records/note?patientId=${patientId}`);
  await page.getByRole("spinbutton", { name: /Duração/ }).fill("45");
  const posted = page.waitForResponse((r) => r.request().method() === "POST" && r.url().includes("/clinical-notes"));
  const sent = page.waitForRequest((r) => r.method() === "POST" && r.url().includes("/clinical-notes"));
  await add(page, "ansiedade generalizada", "6B00");
  await sent;
  await remove(page, "6B00").click();
  const id = ((await (await posted).json()) as Note).id;
  await expect.poll(async () => (await noteById(request, id)).diagnoses).toEqual([]);
});

test("with the release gate off there is no picker", async ({ page }) => {
  await page.route("**/api/icd/status", (route) => route.fulfill({ json: { enabled: false } }));
  await page.goto(`/records/note?patientId=${patientId}`);
  await expect(page.getByRole("textbox", { name: "Avaliação", exact: true })).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(search(page)).toHaveCount(0);
});

// A later release can retire a code. Copying it would make the server refuse every autosave of the new note.
test("repeating the previous diagnoses leaves out a code the classification no longer has", async ({ page, request }) => {
  await createNote(request, {
    diagnoses: [{ code: "6B00", role: "principal", certainty: "confirmed" }, { code: "6B43", role: "secondary", certainty: "confirmed" }],
  });
  const draft = await createNote(request, { draft: true });
  await page.route(/\/api\/icd\?q=6B00(&|$)/, (route) => route.fulfill({ json: [] })); // 6B00 is "retired"
  await page.goto(`/records/note?noteId=${draft.id}`);

  await page.getByRole("button", { name: "Repetir diagnósticos anteriores" }).click();
  await expect(radio(page, "Função — 6B43", "Principal")).toBeChecked(); // someone has to be the principal
  await expect(remove(page, "6B00")).toHaveCount(0);
  await expect(page.getByText("Já não existe na CID-11 atual: 6B00.")).toBeVisible();
  await expect.poll(async () => (await noteById(request, draft.id)).diagnoses.map((d) => `${d.code}:${d.role}`)).toEqual(["6B43:principal"]);
});

test("two tabs that change the diagnoses differently are asked to choose", async ({ page, context, request }) => {
  const draft = await createNote(request, { draft: true });
  const second = await context.newPage();
  await shim(second);
  await page.goto(`/records/note?noteId=${draft.id}`);
  await second.goto(`/records/note?noteId=${draft.id}`);
  await expect(search(second)).toBeVisible();

  await add(page, "ansiedade generalizada", "6B00");
  await saved(page);
  await add(second, "adaptação", "6B43");
  const dialog = second.getByRole("alertdialog", { name: "Juntar as duas versões da nota" });
  const section = dialog.getByRole("group", { name: "Diagnóstico" });
  await expect(section).toContainText("6B00");
  await expect(section).toContainText("6B43");
});
