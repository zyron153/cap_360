import { pickMethod, toIssueBody, type TpIssueInput } from "./techplace-mapper";
import { EFaturaError } from "../efatura.errors";

const input = (over: Partial<TpIssueInput> = {}): TpIssueInput => ({
  kind: "invoice_receipt",
  numeroExterno: "sub-1",
  invoiceNumber: "INV-2026-0001",
  customer: { nif: "987654321", nome: "Maria Paciente" },
  lines: [{ article: { produto_id: "p1" }, quantity: 1, totalCents: 300_000 }],
  discountCents: 0,
  methodId: "m-cash",
  ...over,
});
const cents = (b: ReturnType<typeof toIssueBody>) => b.linhas.reduce((s, l) => s + Math.round(l.preco * 100) * l.quantidade, 0);

describe("toIssueBody", () => {
  it("maps a paid Fatura-Recibo", () => {
    expect(toIssueBody(input())).toEqual({
      numero_externo: "sub-1",
      tipo: "FR",
      cliente: { nif: "987654321", nome: "Maria Paciente" },
      linhas: [{ produto_id: "p1", quantidade: 1, preco: 3000 }],
      pagamentos: [{ metodo_id: "m-cash" }],
      nota: "INV-2026-0001",
    });
  });

  it("sends a Talão de Venda without a customer, an article referred to by code", () => {
    const body = toIssueBody(input({ kind: "sales_receipt", customer: undefined, lines: [{ article: { codigo_externo: "CONSULTA" }, quantity: 1, totalCents: 150_050 }] }));
    expect(body.tipo).toBe("TV");
    expect(body).not.toHaveProperty("cliente");
    expect(body.linhas).toEqual([{ codigo_externo: "CONSULTA", quantidade: 1, preco: 1500.5 }]);
  });

  it("keeps the quantity when the total divides, and sends one unit when it would be off by a cent", () => {
    const lines = (totalCents: number) => toIssueBody(input({ lines: [{ article: { produto_id: "p1" }, quantity: 3, totalCents }] })).linhas[0];
    expect(lines(9_000)).toMatchObject({ quantidade: 3, preco: 30 });
    expect(lines(10_000)).toMatchObject({ quantidade: 1, preco: 100 });
  });

  it("takes the discount off the lines in proportion, to the exact cent", () => {
    const body = toIssueBody(input({
      lines: [
        { article: { produto_id: "a" }, quantity: 1, totalCents: 10_000 },
        { article: { produto_id: "b" }, quantity: 3, totalCents: 10_000 },
        { article: { produto_id: "c" }, quantity: 1, totalCents: 10_000 },
      ],
      discountCents: 10_000,
    }));
    expect(cents(body)).toBe(20_000);
    expect(body.linhas.map((l) => [l.quantidade, l.preco])).toEqual([[1, 66.66], [1, 66.67], [1, 66.67]]);
  });
});

describe("pickMethod", () => {
  const map = { cash: "m-cash", vinti4: "m-card" };

  it("names the sale after the largest payment", () => {
    expect(pickMethod([{ amountCents: 1_000, method: "cash" }, { amountCents: 2_000, method: "vinti4" }], map)).toBe("m-card");
  });

  it("stops (not retryable) on a method nobody mapped, naming it", () => {
    try {
      pickMethod([{ amountCents: 1_000, method: "health_plan" }], map);
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(EFaturaError);
      expect((e as EFaturaError).code).toBe("TECHPLACE_METHOD_UNMAPPED");
      expect((e as EFaturaError).retryable).toBe(false);
      expect((e as EFaturaError).message).toContain("health_plan");
    }
  });

  it("stops when there is no payment to name a method", () => {
    expect(() => pickMethod([], map)).toThrow(EFaturaError);
  });
});
