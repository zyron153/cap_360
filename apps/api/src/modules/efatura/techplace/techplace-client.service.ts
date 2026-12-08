import { Injectable, Logger } from "@nestjs/common";
import { EFaturaError, clip } from "../efatura.errors";

// Techplace (api.techplace.cv) — a certified CV invoicing backend that reports to DNRE for us.
// One fixed host from env, never admin-editable (no server-side SSRF surface). Auth is the company's
// API token (`sat_…`, env TECHPLACE_TOKEN): it names the company and does not expire. Envelope of
// every route: { success, msg, data } — and `success:false` can arrive with HTTP 200.
const BASE = `${(process.env.TECHPLACE_BASE_URL ?? "https://api.techplace.cv").replace(/\/$/, "")}/api/v1`;
const TIMEOUT_MS = 30_000;

export const techplaceToken = (): string => process.env.TECHPLACE_TOKEN?.trim() ?? "";

/** A business answer from Techplace. Technical failures throw EFaturaError instead. */
export type TpResult<T> = { ok: true; data: T } | { ok: false; code: string; message: string };

export interface TpSale {
  id: string;
  /** Techplace's printed number, e.g. "FR2026-1". */
  numero: string;
  total: number;
}

export interface TpRow {
  id: string;
  name: string;
}

@Injectable()
export class TechplaceClientService {
  private readonly logger = new Logger(TechplaceClientService.name);

  /** One HTTP call. Every failure that may pass on its own is retryable, writes included: a sale
   * is deduplicated by `numero_externo`, and a product by its code. */
  private async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<TpResult<T>> {
    const headers: Record<string, string> = { Accept: "application/json", Authorization: `Bearer ${techplaceToken()}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    let res: Response;
    try {
      res = await fetch(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new EFaturaError("TP_NETWORK", "O Techplace não respondeu", true);
    }

    if (res.status === 429) throw new EFaturaError("TP_HTTP_429", "O Techplace pediu para abrandar (429)", true);
    if (res.status >= 500) {
      // status only — bodies may echo patient data
      this.logger.warn(`Techplace ${method} ${path.split("/").slice(0, 3).join("/")} answered ${res.status}`);
      throw new EFaturaError(`TP_HTTP_${res.status}`, `O Techplace devolveu um erro (${res.status})`, true);
    }

    const text = await res.text().catch(() => "");
    let env: { success?: boolean; msg?: string; data?: (T & { error_code?: string }) | null } = {};
    try {
      env = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    // 403 carries the missing permission in `msg`, which is what the admin needs to read
    if (res.status === 401 || res.status === 403) {
      throw new EFaturaError("TP_UNAUTHORIZED", clip(env.msg ?? `O Techplace recusou o token (${res.status})`), false);
    }
    if (env.success === undefined) {
      if (res.ok) throw new EFaturaError("TP_BAD_RESPONSE", "Resposta do Techplace não reconhecida", true);
      return { ok: false, code: `TP_HTTP_${res.status}`, message: `Pedido recusado pelo Techplace (${res.status})` };
    }
    if (!res.ok || env.success === false) {
      return { ok: false, code: String(env.data?.error_code ?? `TP_HTTP_${res.status}`).slice(0, 50), message: clip(env.msg ?? "Pedido recusado pelo Techplace") };
    }
    return { ok: true, data: env.data as T };
  }

  private sale(data: Partial<TpSale> | null | undefined): TpSale {
    const total = Number(data?.total);
    if (!data?.id || !data.numero || data.total == null || Number.isNaN(total)) {
      throw new EFaturaError("TP_BAD_RESPONSE", "O Techplace não devolveu os dados do documento", true);
    }
    return { id: data.id, numero: data.numero, total };
  }

  /** POST /integracao/fatura — issues one sale, or returns the one already issued under the same
   * `numero_externo`. */
  async issue(body: unknown): Promise<TpResult<TpSale>> {
    const r = await this.call<TpSale>("POST", "/integracao/fatura", body);
    return r.ok ? { ok: true, data: this.sale(r.data) } : r;
  }

  /** GET /integracao/fatura/:numeroExterno — null when Techplace holds no such sale. */
  async findSale(numeroExterno: string): Promise<TpSale | null> {
    const r = await this.call<TpSale>("GET", `/integracao/fatura/${encodeURIComponent(numeroExterno)}`);
    if (r.ok) return this.sale(r.data);
    if (r.code === "NOT_FOUND") return null;
    throw new EFaturaError(r.code, r.message, false);
  }

  /** POST /produto — creates a service as an article. */
  async registerProduct(body: unknown): Promise<TpResult<{ id: string }>> {
    const r = await this.call<{ id?: string }>("POST", "/produto", body);
    if (!r.ok) return r;
    if (!r.data?.id) throw new EFaturaError("TP_BAD_RESPONSE", "O Techplace não devolveu o ID do artigo", true);
    return { ok: true, data: { id: r.data.id } };
  }

  /** The company the token belongs to, and the ids an admin copies into the settings. */
  async lookups(): Promise<{ empresa: string; iva: TpRow[]; metodos: TpRow[] }> {
    type Ref = { id: string; nome: string; taxa?: number };
    const token = await this.call<{ empresa?: string }>("GET", "/integracao/token");
    if (!token.ok) throw new EFaturaError(token.code, token.message, false);
    const refs = await this.call<{ iva?: Ref[]; metodos_pagamento?: Ref[] }>("GET", "/integracao/referencias");
    if (!refs.ok) throw new EFaturaError(refs.code, refs.message, false);
    return {
      empresa: token.data?.empresa ?? "",
      iva: (refs.data?.iva ?? []).map((x) => ({ id: x.id, name: `${x.nome} ${x.taxa ?? 0}%` })),
      metodos: (refs.data?.metodos_pagamento ?? []).map((x) => ({ id: x.id, name: x.nome })),
    };
  }
}
