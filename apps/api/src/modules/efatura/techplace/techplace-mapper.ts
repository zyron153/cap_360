import { EFaturaError } from "../efatura.errors";

// Pure: turns a fully-paid CAP invoice into the body of POST /integracao/fatura.
//  - `preco` is the TAX-INCLUSIVE unit price (the route's default, and how CAP prices work). The
//    service checks the total Techplace recorded afterwards.
//  - the route documents no discount field, so a health-plan discount is taken off the line prices.
//  - one payment method per sale; with several, the largest payment names it.
//  - the customer is created by Techplace from NIF + name; a Talão de Venda goes without one.

export interface TpLine {
  /** Techplace article id, or our service code when only that is known. */
  article: { produto_id: string } | { codigo_externo: string };
  quantity: number;
  /** Line total in cents (positive: negative lines are summed into `discountCents`). */
  totalCents: number;
}

export interface TpIssueInput {
  kind: "invoice_receipt" | "sales_receipt";
  /** The submission id: unique across environments, which all share one Techplace company (the
   * CAP invoice number is not), so a resend can only ever match this sale. */
  numeroExterno: string;
  invoiceNumber: string;
  customer?: { nif: string; nome: string };
  lines: TpLine[];
  discountCents: number;
  methodId: string;
}

/** Spreads a discount over the lines in proportion to their value, to the cent. */
function netOfDiscount(lines: TpLine[], discountCents: number): TpLine[] {
  const gross = lines.reduce((s, l) => s + l.totalCents, 0);
  const shares = lines.map((l) => Math.floor((discountCents * l.totalCents) / gross));
  let rest = discountCents - shares.reduce((s, x) => s + x, 0);
  return lines.map((l, i) => {
    const extra = rest > 0 && l.totalCents > shares[i] ? 1 : 0;
    rest -= extra;
    return { ...l, totalCents: l.totalCents - shares[i] - extra };
  });
}

export function toIssueBody(i: TpIssueInput) {
  const lines = i.discountCents > 0 ? netOfDiscount(i.lines, i.discountCents) : i.lines;
  return {
    numero_externo: i.numeroExterno,
    tipo: i.kind === "invoice_receipt" ? "FR" : "TV",
    ...(i.customer ? { cliente: i.customer } : {}),
    linhas: lines.map((l) => {
      const qty = Math.max(1, l.quantity);
      // a total that does not divide by the quantity goes as one unit: never off by a rounding cent
      const exact = l.totalCents % qty === 0;
      return { ...l.article, quantidade: exact ? qty : 1, preco: (exact ? l.totalCents / qty : l.totalCents) / 100 };
    }),
    pagamentos: [{ metodo_id: i.methodId }],
    nota: i.invoiceNumber,
  };
}

/** The Techplace payment-method id of the largest payment; a method nobody mapped stops the sale. */
export function pickMethod(payments: { amountCents: number; method: string }[], map: Record<string, string>): string {
  const biggest = [...payments].sort((a, b) => b.amountCents - a.amountCents)[0];
  if (!biggest) throw new EFaturaError("TECHPLACE_NO_PAYMENT", "A fatura não tem pagamentos para comunicar ao Techplace", false);
  const id = map[biggest.method];
  if (!id) throw new EFaturaError("TECHPLACE_METHOD_UNMAPPED", `Sem método de pagamento do Techplace para "${biggest.method}" (Configurações → e-Fatura)`, false);
  return id;
}
