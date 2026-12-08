process.env.FIELD_ENCRYPTION_KEY = "ab".repeat(32);

import { EFaturaService } from "./efatura.service";
import { EncryptionService } from "../../common/services/encryption.service";
import { EFaturaError } from "./efatura.errors";
import { FakeDb, type FakeInvoice, type FakeItem } from "./testing/fake-db";
import type { TechplaceConfig } from "./efatura-config.service";

const enc = new EncryptionService();

const TP: TechplaceConfig = {
  goLiveAt: null,
  methods: { cash: "m-cash", vinti4: "m-card" },
  ivaId: "iva-1",
  fallbackProductId: null,
};

const config = { resolveTechplace: jest.fn(), getView: jest.fn() };
const techplace = { issue: jest.fn(), findSale: jest.fn(), registerProduct: jest.fn() };
const queue = { add: jest.fn() };

let db: FakeDb;
let service: EFaturaService;
let n = 0;
const previousProvider = process.env.EFATURA_PROVIDER;
beforeAll(() => void (process.env.EFATURA_PROVIDER = "techplace"));
afterAll(() => void (previousProvider === undefined ? delete process.env.EFATURA_PROVIDER : (process.env.EFATURA_PROVIDER = previousProvider)));

const svc = (over: Partial<NonNullable<FakeItem["service"]>> = {}) => ({ id: "svc-1", code: "CONSULTA", name: "Consulta de Psicologia", price: "3000", techplaceProductId: null, ...over });

function invoice(over: Partial<FakeInvoice> = {}, opts: { nif?: string | null } = {}): FakeInvoice {
  const i = ++n;
  return db.addInvoice({
    id: `inv-${i}`,
    invoiceNumber: `INV-2026-${String(i).padStart(4, "0")}`,
    status: "issued",
    issuedAt: new Date(),
    total: "3000",
    patientId: `pat-${i}`,
    patient: { fullName: "Maria Paciente", nif: opts.nif === null ? null : enc.encrypt(opts.nif ?? "987654321") },
    items: [{ id: `it-${i}`, description: "Consulta", quantity: 1, total: "3000", service: svc() }],
    payments: [{ id: `pay-${i}`, amount: "3000", method: "cash", paidAt: new Date() }],
    ...over,
  });
}

const sale = (total = 3000) => ({ id: "f-1", numero: "FR2026-1", total });
const accepted = (total?: number) => ({ ok: true, data: sale(total) });
const lost = () => new EFaturaError("TP_NETWORK", "O Techplace não respondeu", true);

beforeEach(() => {
  jest.clearAllMocks();
  db = new FakeDb();
  service = new EFaturaService(db as never, config as never, {} as never, enc, queue as never, techplace as never);
  config.resolveTechplace.mockResolvedValue({ ok: true, enabled: true, config: TP });
  techplace.registerProduct.mockResolvedValue({ ok: true, data: { id: "prod-1" } });
  techplace.issue.mockResolvedValue(accepted());
  techplace.findSale.mockResolvedValue(null);
  queue.add.mockResolvedValue({});
});

describe("EFaturaService.process on the Techplace transport — issuing", () => {
  it("reports a paid invoice with NIF as a Fatura-Recibo: article, sale, number kept, accepted", async () => {
    const inv = invoice();
    // the receipt can be processed first, and park, while the sale is still on its way
    const receipt = db.addSub({ invoiceId: inv.id, purpose: "receipt", paymentId: `pay-${n}`, errorCode: "TECHPLACE_UNSUPPORTED", errorMessage: "trate-o no Techplace" });
    const sub = db.addSub({ invoiceId: inv.id });

    await service.process(sub.id);

    expect(techplace.registerProduct).toHaveBeenCalledWith({ nome: "Consulta de Psicologia", preco: 3000, iva_id: "iva-1", tipo: "servico", codigo_externo: "CONSULTA" });
    expect(techplace.issue).toHaveBeenCalledTimes(1);
    expect(techplace.issue.mock.calls[0][0]).toEqual({
      numero_externo: sub.id, tipo: "FR", cliente: { nif: "987654321", nome: "Maria Paciente" },
      linhas: [{ produto_id: "prod-1", quantidade: 1, preco: 3000 }], pagamentos: [{ metodo_id: "m-cash" }], nota: inv.invoiceNumber,
    });
    const row = db.subs.get(sub.id);
    expect(row).toMatchObject({ status: "accepted", documentTypeCode: 2, externalId: "f-1", externalCode: "FR2026-1", errorCode: null });
    expect(row.acceptedAt).toBeInstanceOf(Date);
    expect(db.subs.get(receipt.id)).toMatchObject({ status: "not_required", errorCode: null, errorMessage: null }); // the sale already covers the payment
    expect(inv.items[0].service?.techplaceProductId).toBe("prod-1");
  });

  it("reports a paid invoice without NIF as a Talão de Venda, with no customer", async () => {
    const inv = invoice({}, { nif: null });
    const sub = db.addSub({ invoiceId: inv.id });
    await service.process(sub.id);
    const body = techplace.issue.mock.calls[0][0];
    expect(body.tipo).toBe("TV");
    expect(body).not.toHaveProperty("cliente");
    expect(db.subs.get(sub.id).documentTypeCode).toBe(3);
  });

  it("refers to an article that already exists by our service code", async () => {
    techplace.registerProduct.mockResolvedValueOnce({ ok: false, code: "DUPLICATE_ENTRY", message: "Já existe um artigo" });
    const inv = invoice();
    const sub = db.addSub({ invoiceId: inv.id });
    await service.process(sub.id);
    expect(techplace.issue.mock.calls[0][0].linhas).toEqual([{ codigo_externo: "CONSULTA", quantidade: 1, preco: 3000 }]);
    expect(inv.items[0].service?.techplaceProductId).toBeNull();
    expect(db.subs.get(sub.id).status).toBe("accepted");
  });

  it("registers each service once, even when two lines share it, and reuses a stored product id", async () => {
    const shared = svc();
    const inv = invoice({
      total: "5000",
      items: [
        { id: "a", description: "Consulta", quantity: 1, total: "3000", service: shared },
        { id: "b", description: "Consulta", quantity: 1, total: "2000", service: shared },
      ],
      payments: [{ id: "p", amount: "5000", method: "cash", paidAt: new Date() }],
    });
    techplace.issue.mockResolvedValueOnce(accepted(5000));
    await service.process(db.addSub({ invoiceId: inv.id }).id);
    expect(techplace.registerProduct).toHaveBeenCalledTimes(1);
    expect(techplace.issue.mock.calls[0][0].linhas.map((l: { produto_id: string }) => l.produto_id)).toEqual(["prod-1", "prod-1"]);

    const again = invoice({ items: [{ id: "c", description: "Consulta", quantity: 1, total: "3000", service: svc({ techplaceProductId: "prod-9" }) }] });
    techplace.registerProduct.mockClear();
    await service.process(db.addSub({ invoiceId: again.id }).id);
    expect(techplace.registerProduct).not.toHaveBeenCalled();
    expect(techplace.issue.mock.calls[1][0].linhas[0].produto_id).toBe("prod-9");
  });

  it("takes a health-plan discount line off the price, so the total still matches", async () => {
    const inv = invoice({
      total: "2500",
      items: [
        { id: "a", description: "Consulta", quantity: 1, total: "3000", service: svc() },
        { id: "b", description: "Desconto plano", quantity: 1, total: "-500", service: null },
      ],
      payments: [{ id: "p", amount: "2500", method: "vinti4", paidAt: new Date() }],
    });
    techplace.issue.mockResolvedValueOnce(accepted(2500));
    const sub = db.addSub({ invoiceId: inv.id });
    await service.process(sub.id);
    expect(techplace.issue.mock.calls[0][0]).toMatchObject({ linhas: [{ produto_id: "prod-1", quantidade: 1, preco: 2500 }], pagamentos: [{ metodo_id: "m-card" }] });
    expect(db.subs.get(sub.id).status).toBe("accepted");
  });

  it("uses the generic product for a line without a service, and stops with a clear message when none is set", async () => {
    const inv = invoice({ items: [{ id: "a", description: "Avulso", quantity: 1, total: "3000", service: null }] });
    const sub = db.addSub({ invoiceId: inv.id });
    await service.process(sub.id);
    expect(db.subs.get(sub.id)).toMatchObject({ status: "error", errorCode: "TECHPLACE_NO_PRODUCT" });
    expect(techplace.issue).not.toHaveBeenCalled();

    config.resolveTechplace.mockResolvedValue({ ok: true, enabled: true, config: { ...TP, fallbackProductId: "prod-generic" } });
    await service.retry(inv.id);
    await service.process(sub.id);
    expect(techplace.issue.mock.calls[0][0].linhas[0].produto_id).toBe("prod-generic");
  });

  it("stops (not retryable) when the payment method has no Techplace id", async () => {
    const inv = invoice({ payments: [{ id: "p", amount: "3000", method: "health_plan", paidAt: new Date() }] });
    const sub = db.addSub({ invoiceId: inv.id });
    await expect(service.process(sub.id)).resolves.toBeUndefined();
    expect(db.subs.get(sub.id)).toMatchObject({ status: "error", errorCode: "TECHPLACE_METHOD_UNMAPPED" });
    expect(techplace.issue).not.toHaveBeenCalled();
  });

  it("never sends a cancelled invoice", async () => {
    const inv = invoice({ status: "cancelled" });
    const sub = db.addSub({ invoiceId: inv.id });
    await service.process(sub.id);
    expect(db.subs.get(sub.id).status).toBe("cancelled");
    expect(techplace.issue).not.toHaveBeenCalled();
  });

  it("does nothing while disabled, and explains what is missing when misconfigured", async () => {
    const inv = invoice();
    const sub = db.addSub({ invoiceId: inv.id });
    config.resolveTechplace.mockResolvedValue({ ok: false, enabled: false, missing: ["x"] });
    await service.process(sub.id);
    expect(db.subs.get(sub.id)).toMatchObject({ status: "pending", errorCode: "DISABLED" });

    config.resolveTechplace.mockResolvedValue({ ok: false, enabled: true, missing: ["Token de API do Techplace"] });
    await service.process(sub.id);
    expect(db.subs.get(sub.id)).toMatchObject({ status: "error", errorCode: "NOT_CONFIGURED" });
    expect(db.subs.get(sub.id).errorMessage).toContain("Token de API");
    expect(techplace.issue).not.toHaveBeenCalled();
  });
});

describe("Techplace transport — sending after the day of payment", () => {
  const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000);
  const pay = (id: string, amount: string, d: number) => ({ id, amount, method: "cash", paidAt: daysAgo(d) });

  it.each([
    ["with NIF", "987654321", "FR"],
    ["without NIF", null, "TV"],
  ])("still sends a paid invoice %s when the retry happens days later", async (_name, nif, type) => {
    const inv = invoice({ issuedAt: daysAgo(3), payments: [pay("p", "3000", 3)] }, { nif });
    const sub = db.addSub({ invoiceId: inv.id });
    await service.process(sub.id);
    expect(techplace.issue.mock.calls[0][0]).toMatchObject({ tipo: type, pagamentos: [{ metodo_id: "m-cash" }] });
    expect(db.subs.get(sub.id).status).toBe("accepted");
  });

  it("still parks an invoice whose payments were split across days", async () => {
    const inv = invoice({ issuedAt: daysAgo(3), payments: [pay("a", "1000", 3), pay("b", "2000", 2)] });
    const sub = db.addSub({ invoiceId: inv.id });
    await service.process(sub.id);
    expect(db.subs.get(sub.id)).toMatchObject({ status: "pending", errorCode: "TECHPLACE_UNSUPPORTED" });
    expect(techplace.issue).not.toHaveBeenCalled();
  });
});

describe("Techplace transport — what it cannot do is parked, never silently dropped", () => {
  it("parks an unpaid invoice with NIF (a Fatura) as TECHPLACE_UNSUPPORTED", async () => {
    const inv = invoice({ payments: [] });
    const sub = db.addSub({ invoiceId: inv.id });
    await service.process(sub.id);
    expect(db.subs.get(sub.id)).toMatchObject({ status: "pending", errorCode: "TECHPLACE_UNSUPPORTED" });
    expect(techplace.issue).not.toHaveBeenCalled();
    expect(techplace.registerProduct).not.toHaveBeenCalled();
  });

  it("keeps the existing waiting rules: no NIF and unpaid waits for payment", async () => {
    const inv = invoice({ payments: [] }, { nif: null });
    const sub = db.addSub({ invoiceId: inv.id });
    await service.process(sub.id);
    expect(db.subs.get(sub.id)).toMatchObject({ status: "pending", errorCode: "AWAITING_PAYMENT" });
  });

  it("parks credit notes and void events", async () => {
    const inv = invoice();
    const primary = db.addSub({ invoiceId: inv.id, status: "accepted", documentTypeCode: 2, externalId: "f-1", externalCode: "FR2026-1" });
    for (const purpose of ["credit_note", "cancel"] as const) {
      const s = db.addSub({ invoiceId: inv.id, purpose, referencesId: primary.id });
      await service.process(s.id);
      expect(db.subs.get(s.id)).toMatchObject({ status: "pending", errorCode: "TECHPLACE_UNSUPPORTED" });
    }
    expect(techplace.issue).not.toHaveBeenCalled();
  });

  it("settles a receipt covered by a Fatura-Recibo, and parks one that is not", async () => {
    const inv = invoice();
    const fr = db.addSub({ invoiceId: inv.id, status: "accepted", documentTypeCode: 2 });
    const covered = db.addSub({ invoiceId: inv.id, purpose: "receipt", paymentId: `pay-${n}`, referencesId: fr.id });
    await service.process(covered.id);
    expect(db.subs.get(covered.id).status).toBe("not_required");

    const inv2 = invoice();
    const ft = db.addSub({ invoiceId: inv2.id, status: "pending" });
    const open = db.addSub({ invoiceId: inv2.id, purpose: "receipt", paymentId: `pay-${n}`, referencesId: ft.id });
    await service.process(open.id);
    expect(db.subs.get(open.id)).toMatchObject({ status: "pending", errorCode: "TECHPLACE_UNSUPPORTED" });
  });
});

describe("Techplace transport — refusals, lost answers and wrong totals", () => {
  it("records a refusal as rejected with Techplace's code and message, and a retry sends again", async () => {
    const inv = invoice();
    const sub = db.addSub({ invoiceId: inv.id });
    techplace.issue.mockResolvedValueOnce({ ok: false, code: "VALIDATION_ERROR", message: "O NIF tem de ter 9 algarismos." });
    await service.process(sub.id);
    expect(db.subs.get(sub.id)).toMatchObject({ status: "rejected", errorCode: "VALIDATION_ERROR", errorMessage: "O NIF tem de ter 9 algarismos.", externalId: null });

    await service.retry(inv.id);
    await service.process(sub.id);
    expect(db.subs.get(sub.id).status).toBe("accepted");
    expect(techplace.issue).toHaveBeenCalledTimes(2);
  });

  it("resends by itself after an answer that never came, under the same numero_externo", async () => {
    const inv = invoice();
    const sub = db.addSub({ invoiceId: inv.id });
    techplace.issue.mockRejectedValueOnce(lost());

    await expect(service.process(sub.id)).rejects.toThrow("não respondeu"); // rethrown: Bull retries
    expect(db.subs.get(sub.id)).toMatchObject({ status: "error", errorCode: "TP_NETWORK" });

    db.subs.get(sub.id).updatedAt = new Date(Date.now() - 3 * 3_600_000);
    expect(await service.sweep()).toBe(1);
    await service.process(sub.id);
    expect(techplace.issue.mock.calls[1][0].numero_externo).toBe(techplace.issue.mock.calls[0][0].numero_externo);
    expect(db.subs.get(sub.id).status).toBe("accepted");
  });

  it("a total Techplace recorded differently stops the sale for a human, who is the only way back", async () => {
    const inv = invoice();
    const sub = db.addSub({ invoiceId: inv.id });
    techplace.issue.mockResolvedValueOnce(accepted(3450));

    await service.process(sub.id);
    expect(db.subs.get(sub.id)).toMatchObject({ status: "error", errorCode: "TECHPLACE_TOTAL_MISMATCH", externalId: "f-1", externalCode: "FR2026-1" });
    expect(db.subs.get(sub.id).errorMessage).toContain("3450");

    db.subs.get(sub.id).updatedAt = new Date(Date.now() - 3 * 3_600_000);
    expect(await service.sweep()).toBe(0);

    techplace.findSale.mockResolvedValueOnce(sale(3000)); // the admin fixed the sale in Techplace
    await service.retry(inv.id);
    await service.process(sub.id);
    expect(db.subs.get(sub.id)).toMatchObject({ status: "accepted", errorCode: null });
    expect(techplace.issue).toHaveBeenCalledTimes(1);
  });

  it("refuses a sum of lines that is not the invoice total", async () => {
    const inv = invoice({ total: "3500" });
    const sub = db.addSub({ invoiceId: inv.id });
    await service.process(sub.id);
    expect(db.subs.get(sub.id)).toMatchObject({ status: "error", errorCode: "TOTAL_MISMATCH" });
    expect(techplace.issue).not.toHaveBeenCalled();
  });
});

describe("cancelling an invoice whose sale may exist in Techplace", () => {
  const sent = async () => {
    const inv = invoice();
    const sub = db.addSub({ invoiceId: inv.id });
    techplace.issue.mockRejectedValueOnce(lost());
    await expect(service.process(sub.id)).rejects.toThrow();
    const ids = await service.planVoid(db as never, inv.id, "engano", false);
    inv.status = "cancelled";
    expect(ids).toHaveLength(1); // not forgotten locally
    return { sub, voidId: ids[0] };
  };

  it("keeps the sale, and the void for a human, when the lookup finds it", async () => {
    const { sub, voidId } = await sent();
    techplace.findSale.mockResolvedValueOnce(sale());
    await service.process(sub.id);
    expect(db.subs.get(sub.id)).toMatchObject({ status: "accepted", externalCode: "FR2026-1" });
    await service.process(voidId);
    expect(db.subs.get(voidId)).toMatchObject({ status: "pending", errorCode: "TECHPLACE_UNSUPPORTED" });
    expect(techplace.issue).toHaveBeenCalledTimes(1);
  });

  it("cancels both, without sending, when Techplace never received it", async () => {
    const { sub, voidId } = await sent();
    await service.process(sub.id);
    expect(techplace.findSale).toHaveBeenCalledWith(sub.id);
    expect(db.subs.get(sub.id).status).toBe("cancelled");
    db.subs.get(voidId).references = db.subs.get(sub.id);
    await service.process(voidId);
    expect(db.subs.get(voidId).status).toBe("cancelled");
    expect(techplace.issue).toHaveBeenCalledTimes(1);
  });

  it("a sale that was refused never reached Techplace and is cancelled locally", async () => {
    const inv = invoice();
    const sub = db.addSub({ invoiceId: inv.id, status: "rejected", submittedAt: new Date() });
    expect(await service.planVoid(db as never, inv.id, "engano", false)).toEqual([]);
    expect(db.subs.get(sub.id).status).toBe("cancelled");
  });
});
