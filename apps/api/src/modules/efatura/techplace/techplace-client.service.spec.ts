import { TechplaceClientService } from "./techplace-client.service";
import { EFaturaError } from "../efatura.errors";

const res = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) }) as unknown as Response;
const ok = (data: unknown, status = 200) => res(status, { success: true, msg: "Operação bem sucedida", data });
const SALE = { id: "f-1", numero: "FR2026-1", tipo: "FR", total: 100 };

let fetchMock: jest.SpyInstance;
let client: TechplaceClientService;
const previous = process.env.TECHPLACE_TOKEN;

beforeEach(() => {
  process.env.TECHPLACE_TOKEN = "sat_test";
  fetchMock = jest.spyOn(global, "fetch");
  client = new TechplaceClientService();
});
afterEach(() => fetchMock.mockRestore());
afterAll(() => void (previous === undefined ? delete process.env.TECHPLACE_TOKEN : (process.env.TECHPLACE_TOKEN = previous)));

const caught = async (p: Promise<unknown>): Promise<EFaturaError> => {
  try {
    await p;
  } catch (e) {
    return e as EFaturaError;
  }
  throw new Error("expected a rejection");
};

describe("TechplaceClientService.issue", () => {
  it("posts the sale with the company token and returns its id, number and total", async () => {
    fetchMock.mockResolvedValueOnce(ok(SALE, 201));
    expect(await client.issue({ numero_externo: "sub-1" })).toEqual({ ok: true, data: { id: "f-1", numero: "FR2026-1", total: 100 } });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.techplace.cv/api/v1/integracao/fatura");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer sat_test");
    expect(JSON.parse(init.body)).toEqual({ numero_externo: "sub-1" });
  });

  it("treats success:false — even on HTTP 200 — as a refusal carrying Techplace's message and code", async () => {
    fetchMock.mockResolvedValueOnce(res(200, { success: false, msg: "O NIF tem de ter 9 algarismos.", data: { error_code: "VALIDATION_ERROR" } }));
    expect(await client.issue({})).toEqual({ ok: false, code: "VALIDATION_ERROR", message: "O NIF tem de ter 9 algarismos." });
  });

  it("gives up on a bad token, passing on which permission is missing", async () => {
    fetchMock.mockResolvedValueOnce(res(403, { success: false, msg: "Este token não tem permissão para criar/emitir em \"Fatura-Recibo\".", data: {} }));
    const e = await caught(client.issue({}));
    expect(e).toMatchObject({ code: "TP_UNAUTHORIZED", retryable: false });
    expect(e.message).toContain("Fatura-Recibo");
  });

  it.each([
    ["a timeout", () => fetchMock.mockRejectedValueOnce(new Error("timeout")), "TP_NETWORK"],
    ["a 502", () => fetchMock.mockResolvedValueOnce(res(502, "bad gateway")), "TP_HTTP_502"],
    ["a 429", () => fetchMock.mockResolvedValueOnce(res(429, "")), "TP_HTTP_429"],
    ["a 200 with an unreadable body", () => fetchMock.mockResolvedValueOnce(res(200, "<html>proxy</html>")), "TP_BAD_RESPONSE"],
    ["an accepted sale without its number", () => fetchMock.mockResolvedValueOnce(ok({ id: "f-1", total: 100 })), "TP_BAD_RESPONSE"],
  ])("is retryable after %s: numero_externo makes the resend safe", async (_name, arrange, code) => {
    arrange();
    expect(await caught(client.issue({}))).toMatchObject({ code, retryable: true });
  });

  it("never surfaces a platform body that could echo patient data", async () => {
    fetchMock.mockResolvedValueOnce(res(500, "NIF 987654321 Maria Paciente"));
    const e = await caught(client.issue({}));
    expect(e.message).not.toContain("987654321");
    expect(e.message).not.toContain("Maria");
  });
});

describe("TechplaceClientService other calls", () => {
  it("finds a sale by our number, and answers null when there is none", async () => {
    fetchMock.mockResolvedValueOnce(ok(SALE));
    expect(await client.findSale("a b")).toMatchObject({ numero: "FR2026-1", total: 100 });
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.techplace.cv/api/v1/integracao/fatura/a%20b");
    fetchMock.mockResolvedValueOnce(res(404, { success: false, msg: "Não existe", data: { error_code: "NOT_FOUND" } }));
    expect(await client.findSale("x")).toBeNull();
  });

  it("registers an article, and reports one that already exists", async () => {
    fetchMock.mockResolvedValueOnce(ok({ id: "prod-1" }));
    expect(await client.registerProduct({ nome: "Consulta" })).toEqual({ ok: true, data: { id: "prod-1" } });
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.techplace.cv/api/v1/produto");
    fetchMock.mockResolvedValueOnce(res(409, { success: false, msg: "Já existe", data: { error_code: "DUPLICATE_ENTRY" } }));
    expect(await client.registerProduct({})).toMatchObject({ ok: false, code: "DUPLICATE_ENTRY" });
  });

  it("names the token's company and lists the ids an admin copies into the settings", async () => {
    fetchMock
      .mockResolvedValueOnce(ok({ empresa: "CAPCV" }))
      .mockResolvedValueOnce(ok({ iva: [{ id: "i-1", nome: "IVA", taxa: 15 }], metodos_pagamento: [{ id: "m-1", nome: "Dinheiro" }] }));
    expect(await client.lookups()).toEqual({ empresa: "CAPCV", iva: [{ id: "i-1", name: "IVA 15%" }], metodos: [{ id: "m-1", name: "Dinheiro" }] });
  });
});
