/**
 * E2E: appointment → consultation → invoice → payment → Financeiro → e-Fatura reaching Techplace, through the real UI.
 *
 * ⚠ EVERY RUN ISSUES A REAL, PERMANENT FATURA-RECIBO (100 CVE) IN THE TECHPLACE COMPANY THAT OWNS THE TOKEN — there is
 * no sandbox and no API to delete or void it. So it is skipped unless TECHPLACE_E2E=1, and never retried. Before
 * running, check in Ilhapay (Dados da Empresa) that the repository is not "Principal": a configured company forwards
 * documents to DNRE by itself.
 *
 * Needs a throwaway stack (Docs/modules/M6b-efatura-techplace.md, "End-to-end test"): an API started with
 * EFATURA_PROVIDER=techplace and TECHPLACE_TOKEN on its own database and Redis, the web app proxying to it, and
 *   TECHPLACE_E2E=1 E2E_API=http://localhost:4100/v1 E2E_WEB=http://localhost:63205 TECHPLACE_TOKEN=sat_… \
 *     npx playwright test techplace-flow
 * TECHPLACE_E2E_KIND=TV runs it for a patient without NIF (a Talão de Venda, no customer) instead of a Fatura-Recibo.
 * On a fresh database the service is registered again, so Techplace answers "already exists" and the line goes by our
 * service code (`codigo_externo`): a run on a new database also covers that path.
 */
import { test, expect as baseExpect, type APIRequestContext } from "@playwright/test";

const API = process.env.E2E_API ?? "http://localhost:4100/v1";
const TECHPLACE = "https://api.techplace.cv/api/v1";
// the customer and the service that exist in the Techplace company for tests; reused, never multiplied
const PATIENT = "TESTE CAP360 (nao usar)";
const KIND = process.env.TECHPLACE_E2E_KIND === "TV" ? "TV" : "FR";
const NIF = KIND === "FR" ? "999999999" : undefined;
const SERVICE = { name: "TESTE CAP360 - E2E", code: "CAP360-E2E", durationMinutes: 30, price: 100 };

const expect = baseExpect.configure({ timeout: 120_000 }); // a cold Next dev server compiles each page on first visit

test.skip(process.env.TECHPLACE_E2E !== "1", "creates a real document in Techplace — set TECHPLACE_E2E=1 to run it");
test.describe.configure({ retries: 0 });
test.use({ baseURL: process.env.E2E_WEB ?? "http://localhost:63205" });

type EFaturaConfig = { provider: string; enabled: boolean; goLiveAt: string | null; techplaceMethods: Record<string, string>; techplaceIvaId: string | null };
type Submission = { id: string; status: string; externalCode: string | null; errorCode: string | null; errorMessage: string | null; documentTypeCode: number | null };

async function json<T>(request: APIRequestContext, method: "get" | "post" | "patch", path: string, data?: unknown): Promise<T> {
  const r = await request[method](`${API}${path}`, data === undefined ? undefined : { data });
  baseExpect(r.ok(), `${method.toUpperCase()} ${path} -> ${r.status()} ${r.ok() ? "" : await r.text()}`).toBeTruthy();
  return r.json() as Promise<T>;
}

async function bookNextFreeSlot(request: APIRequestContext, patientId: string, serviceId: string): Promise<string> {
  const staff = await json<{ id: string; role: string }[]>(request, "get", "/staff");
  for (const doctor of staff.filter((s) => s.role === "doctor")) {
    for (let offset = 2; offset < 25; offset++) {
      const day = new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
      const slots = await json<{ available: boolean; start: string }[]>(request, "get", `/appointments/availability?serviceId=${serviceId}&staffId=${doctor.id}&date=${day}`);
      const slot = slots.find((s) => s.available);
      if (!slot) continue;
      return (await json<{ id: string }>(request, "post", "/appointments", { patientId, staffId: doctor.id, serviceId, scheduledAt: slot.start, source: "web" })).id;
    }
  }
  throw new Error("no free slot for any doctor");
}

let previous: EFaturaConfig;
let patientId: string;
let appointmentId: string;

test.beforeAll(async ({ request }) => {
  test.setTimeout(300_000);
  baseExpect(process.env.TECHPLACE_TOKEN, "TECHPLACE_TOKEN is needed to check the sale at Techplace").toBeTruthy();
  previous = await json<EFaturaConfig>(request, "get", "/efatura/config");
  baseExpect(previous.provider, "the API must run with EFATURA_PROVIDER=techplace").toBe("techplace");

  const lookups = await json<{ empresa?: string; error?: string; iva: { id: string; name: string }[]; metodos: { id: string; name: string }[] }>(request, "post", "/efatura/techplace/test");
  baseExpect(lookups.error, "Techplace connection").toBeUndefined();
  const cash = lookups.metodos.find((m) => m.name === "Dinheiro");
  const exempt = lookups.iva.find((i) => i.name.startsWith("NA ")); // test value only: the clinic's rate is the accountant's call
  baseExpect(cash && exempt, "payment method and VAT ids").toBeTruthy();
  await json(request, "patch", "/efatura/config", { enabled: true, goLiveAt: new Date().toISOString(), techplaceMethods: { cash: cash!.id }, techplaceIvaId: exempt!.id });

  const services = await json<{ id: string; code: string }[]>(request, "get", "/services");
  const service = services.find((s) => s.code === SERVICE.code) ?? (await json<{ id: string }>(request, "post", "/services", SERVICE));
  patientId = (await json<{ id: string }>(request, "post", "/patients", {
    fullName: PATIENT, ...(NIF ? { nif: NIF } : {}), dateOfBirth: "1990-01-01", gender: "female", phone: `+23897${String(Date.now()).slice(-5)}`, consentGiven: true,
  })).id;
  appointmentId = await bookNextFreeSlot(request, patientId, service.id);
});

test.afterAll(async ({ request }) => {
  // switch reporting back off first: nothing else this stack does may reach Techplace
  if (previous) {
    await json(request, "patch", "/efatura/config", { enabled: previous.enabled, goLiveAt: previous.goLiveAt, techplaceMethods: previous.techplaceMethods, techplaceIvaId: previous.techplaceIvaId });
  }
  if (patientId) await request.delete(`${API}/patients/${patientId}`);
});

test("a consultation is booked, held, invoiced, paid, shown in Financeiro and issued in Techplace", async ({ page, request }) => {
  test.setTimeout(900_000);
  const modal = page.locator("div.fixed.inset-0.z-50");

  await test.step("reception confirms and checks the patient in", async () => {
    await page.goto("/appointments");
    await page.getByRole("button", { name: "Lista", exact: true }).click();
    await page.locator("tr", { hasText: PATIENT }).getByRole("button", { name: "Ver →" }).click();
    await modal.getByRole("button", { name: "Confirmar" }).click();
    await modal.getByRole("button", { name: "Check-in feito" }).click();
    await expect(modal.getByText("Presente")).toBeVisible();
    await modal.getByRole("link", { name: "Registar nota" }).click();
  });

  await test.step("the consultation is started, recorded and concluded", async () => {
    await page.getByRole("button", { name: "Iniciar consulta" }).click();
    await expect(page.getByRole("button", { name: "Guardar e concluir consulta" })).toBeVisible();
    for (const name of [/^Motivo/, /^Observações/, /^Avaliação/, /^Plano/]) {
      await page.getByRole("textbox", { name }).fill("Registo de teste E2E (Techplace).");
    }
    await page.getByRole("button", { name: "Guardar e concluir consulta" }).click();
    await expect.poll(async () => (await json<{ status: string }>(request, "get", `/appointments/${appointmentId}`)).status).toBe("completed");
  });

  let invoice!: { id: string; invoiceNumber: string; total: string };
  await test.step("the draft invoice is paid in cash", async () => {
    await expect.poll(async () => {
      const { data } = await json<{ data: (typeof invoice & { appointmentId: string })[] }>(request, "get", `/invoices?patientId=${patientId}&limit=20`);
      const found = data.find((i) => i.appointmentId === appointmentId);
      if (found) invoice = found;
      return !!found;
    }).toBe(true);
    baseExpect(Number(invoice.total)).toBe(SERVICE.price);
    await page.goto(`/billing/${invoice.id}`);
    await page.locator("form", { hasText: "Registar Pagamento" }).getByRole("button", { name: "Registar Pagamento" }).click();
    await expect(page.getByText("Paga", { exact: true })).toBeVisible();
  });

  let sale!: Submission;
  await test.step(`the ${KIND === "FR" ? "Fatura-Recibo" : "Talão de Venda"} is issued and the invoice shows Techplace's number`, async () => {
    await expect.poll(async () => {
      sale = await json<Submission>(request, "get", `/invoices/${invoice.id}/efatura`);
      if (sale.status === "rejected" || (sale.status === "error" && sale.errorCode !== "TP_NETWORK")) {
        throw new Error(`Techplace submission ${sale.status}: ${sale.errorCode} ${sale.errorMessage}`);
      }
      return sale.status;
    }, { timeout: 180_000 }).toBe("accepted");
    baseExpect(sale.externalCode).toMatch(KIND === "FR" ? /^FR\d{4}-\d+$/ : /^TV\d{4}-\d+$/);
    baseExpect(sale.documentTypeCode).toBe(KIND === "FR" ? 2 : 3);
    // the sale covers the payment: its receipt row is settled, with nothing left to do by hand
    const docs = await json<(Submission & { purpose: string })[]>(request, "get", `/invoices/${invoice.id}/efatura/documents`);
    for (const r of docs.filter((d) => d.purpose === "receipt")) baseExpect(r).toMatchObject({ status: "not_required", errorCode: null, errorMessage: null });
    await page.reload();
    await expect(page.getByText(sale.externalCode!, { exact: true })).toBeVisible();
    await expect(page.getByText("Emitida em")).toBeVisible();
    await expect(page.getByText("Autorizada")).toHaveCount(0); // we cannot know DNRE authorized it
  });

  await test.step("Techplace holds the same sale", async () => {
    const r = await request.get(`${TECHPLACE}/integracao/fatura/${sale.id}`, { headers: { Authorization: `Bearer ${process.env.TECHPLACE_TOKEN}` } });
    baseExpect(r.status()).toBe(200);
    const { data } = (await r.json()) as { data: { numero: string; total: number; valor_por_pagar: number } };
    baseExpect(data).toMatchObject({ numero: sale.externalCode, total: SERVICE.price, valor_por_pagar: 0 });
    console.warn(`issued in Techplace: ${data.numero} (${data.total} CVE) for ${invoice.invoiceNumber}`);
  });

  await test.step("Financeiro lists the payment, and the invoice list the e-Fatura", async () => {
    await page.goto("/billing");
    await page.getByRole("button", { name: "Entradas", exact: true }).click();
    await page.getByRole("button", { name: "Faturas Pagas" }).click();
    const entry = page.locator("tr", { hasText: invoice.invoiceNumber });
    await expect(entry).toContainText(PATIENT);
    await expect(entry).toContainText("+100");
    await page.getByRole("button", { name: "Faturas", exact: true }).click();
    const row = page.locator("tr", { hasText: invoice.invoiceNumber });
    await expect(row).toContainText("Paga");
    await expect(row.locator(`span[title*="Emitida · ${sale.externalCode}"]`)).toBeVisible();
  });
});
