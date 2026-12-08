"use client";

import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { format } from "date-fns";
import { pt } from "date-fns/locale";
import { Plus, Receipt, ChevronLeft, ChevronRight, TrendingUp, AlertCircle, Clock, Shield } from "lucide-react";
import type { Invoice, PaginatedResponse, EFaturaStatus, EFaturaSubmission } from "@cap/types";
import { EFATURA_META, WAITING_REASON, docLabel, statusLabel } from "../../../lib/efatura";
import { Modal } from "../../../components/ui/modal";
import { useMessage } from "../../../components/ui/message-handler";
import { usePermissions } from "../hooks/use-permissions";
import { PatientPicker } from "../../../components/ui/patient-picker";
import { InvoiceDetailBody } from "./InvoiceDetailBody";

type InvoiceRow = Invoice & {
  patient: { fullName: string | null };
  // the invoice's own fiscal document (FTE/FRE/TVE), when it is reported to DNRE
  efaturaSubmissions?: ListedSubmission[];
  appointment?: { id: string; scheduledAt: string; service: { name: string } } | null;
};

async function fetchInvoices(page: number, status?: string) {
  const params = new URLSearchParams({ page: String(page), limit: "20" });
  if (status) params.set("status", status);
  const res = await fetch(`/api/invoices?${params}`);
  if (!res.ok) throw new Error("Erro ao carregar faturas");
  return res.json() as Promise<PaginatedResponse<InvoiceRow>>;
}

interface BillingSummary {
  issuedCount: number;
  collectedAmount: number;
  overdueCount: number;
}

async function fetchBillingSummary(): Promise<BillingSummary> {
  const res = await fetch("/api/bff/billing-summary");
  if (!res.ok) throw new Error("Erro ao carregar resumo");
  return res.json();
}

const STATUS_META: Record<string, { label: string; cls: string }> = {
  draft:          { label: "Rascunho",     cls: "bg-dim-100 text-dim-500"                               },
  issued:         { label: "Emitida",      cls: "bg-brand-50 text-brand-700 ring-1 ring-brand-200/80"   },
  partially_paid: { label: "Pag. Parcial", cls: "bg-amber-50 text-amber-700 ring-1 ring-amber-200/80"   },
  paid:           { label: "Paga",         cls: "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200/80" },
  overdue:        { label: "Vencida",      cls: "bg-red-50 text-red-600 ring-1 ring-red-200/80"         },
  cancelled:      { label: "Cancelada",    cls: "bg-dim-100 text-dim-400"                               },
};

const FILTERS = [
  { key: "",               label: "Todas"    },
  { key: "issued",         label: "Emitidas" },
  { key: "partially_paid", label: "Parcial"  },
  { key: "paid",           label: "Pagas"    },
  { key: "overdue",        label: "Vencidas" },
];

const CARD = "bg-white rounded-[16px] border border-dim-200 shadow-[0_1px_4px_rgba(0,0,0,.08),0_0_0_1px_rgba(0,0,0,.03)] overflow-hidden";

const inputCls = "w-full border border-dim-200 rounded-[10px] px-3.5 py-2.5 text-[13px] text-dim-900 placeholder:text-dim-400 bg-white focus:outline-none focus:border-brand-500 focus:shadow-[0_0_0_3px_rgba(19,163,163,.12)] transition-all shadow-[0_1px_2px_rgba(0,0,0,.05)]";

type ListedSubmission = { status: EFaturaStatus; iud: string | null; externalCode: string | null; documentTypeCode: number | null };

function EFaturaBadge({ sub }: { sub: ListedSubmission }) {
  const meta = EFATURA_META[sub.status] ?? EFATURA_META.pending;
  const number = sub.iud ?? sub.externalCode;
  const title = number ? `${docLabel({ purpose: "issue", documentTypeCode: sub.documentTypeCode })} · ${statusLabel(sub)} · ${number}` : `e-Fatura: ${statusLabel(sub)}`;
  return (
    <span title={title} className="inline-flex items-center gap-1">
      <Shield className="w-3 h-3 text-dim-400" />
      <span className={`w-1.5 h-1.5 rounded-full ${meta.dot}`} />
    </span>
  );
}

const BLANK_FORM = { patientId: "", patient: "", serviceParamId: "", amount: "", notes: "", customPrice: false };

function suggestServiceCode(name: string) {
  const diacritics = new RegExp("[\\u0300-\\u036f]", "g");
  return name.toUpperCase().normalize("NFD").replace(diacritics, "").replace(/[^A-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);
}

function SkeletonRow() {
  return (
    <tr className="animate-pulse">
      {[100, 140, 80, 80, 80, 70, 30, 50].map((w, i) => (
        <td key={i} className="px-5 py-3.5 border-b border-dim-100">
          <div className="h-3 bg-dim-100 rounded inline-block" style={{ width: w }} />
        </td>
      ))}
    </tr>
  );
}

/* ─── Fatura Preview (E-Fatura template) ─────────────────────────────── */

type PreviewInvoice = Invoice & {
  patient: { fullName: string | null; nif: string | null };
  items: { id: string; description: string; quantity: number; unitPrice: number; total: number }[];
};

async function fetchInvoicePreview(id: string) {
  const res = await fetch(`/api/invoices/${id}`);
  if (!res.ok) throw new Error("Erro ao carregar fatura");
  return res.json() as Promise<PreviewInvoice>;
}

// Configurações → Clínica is the single source of truth for the clinic's name/NIF
async function fetchClinicInfo() {
  const res = await fetch("/api/settings");
  if (!res.ok) return null;
  const all = (await res.json()) as Record<string, Record<string, string>>;
  const clinic = all["clinic"];
  if (!clinic) return null;
  return { nif: clinic.nif ?? "", nome: clinic.name ?? "" };
}

async function fetchEFaturaSubmission(id: string) {
  const res = await fetch(`/api/invoices/${id}/efatura`);
  if (!res.ok) return null;
  return res.json() as Promise<EFaturaSubmission>;
}

function FaturaPreviewModal({ invoiceId, onClose }: { invoiceId: string | null; onClose: () => void }) {
  const { data: invoice, isLoading } = useQuery({
    queryKey: ["invoice", invoiceId, "preview"],
    queryFn: () => fetchInvoicePreview(invoiceId as string),
    enabled: !!invoiceId,
  });

  const { data: clinic } = useQuery({
    queryKey: ["settings-clinic-display"],
    queryFn: fetchClinicInfo,
    enabled: !!invoiceId,
    staleTime: 60_000,
  });

  const { data: submission } = useQuery({
    queryKey: ["efatura", invoiceId],
    queryFn: () => fetchEFaturaSubmission(invoiceId as string),
    enabled: !!invoiceId,
    refetchInterval: (q) =>
      q.state.data?.status === "submitting" || q.state.data?.status === "pending" ? 3_000 : false,
  });

  const meta = submission ? EFATURA_META[submission.status] ?? EFATURA_META.pending : null;
  const waiting = submission?.status === "pending" && submission.errorCode ? WAITING_REASON[submission.errorCode] : null;

  return (
    <Modal open={!!invoiceId} onClose={onClose} title="Fatura Emitida" description="Pré-visualização da fatura" size="lg">
      {isLoading || !invoice ? (
        <div className="px-6 py-10 text-center text-[13px] text-dim-400">A carregar fatura…</div>
      ) : (
        <div className="px-6 py-6 flex flex-col gap-6">
          {/* Clinic vs. document header */}
          <div className="flex items-start justify-between pb-4 border-b border-dim-100">
            <div>
              <p className="font-display font-bold text-[16px] text-dim-900">{clinic?.nome || "CAP"}</p>
              <p className="font-mono text-[11px] text-dim-500 mt-0.5">NIF: {clinic?.nif || "—"}</p>
            </div>
            <div className="text-right">
              <p className="font-display font-bold text-[18px] text-dim-900">FATURA</p>
              <p className="font-mono text-[11px] text-dim-500">{invoice.invoiceNumber}</p>
              {invoice.issuedAt && (
                <p className="font-mono text-[11px] text-dim-400">{format(new Date(invoice.issuedAt), "dd/MM/yyyy")}</p>
              )}
            </div>
          </div>

          {/* Customer + E-Fatura status */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-[12px]">
            <div>
              <p className="text-dim-400 uppercase text-[10px] font-bold tracking-[0.06em] mb-1">Cliente</p>
              <p className="text-dim-900 font-semibold">{invoice.patient.fullName ?? "Paciente removido"}</p>
              <p className="font-mono text-dim-500 mt-0.5">NIF: {invoice.patient.nif || "Consumidor Final"}</p>
            </div>
            <div className="text-right">
              <p className="text-dim-400 uppercase text-[10px] font-bold tracking-[0.06em] mb-1">Estado E-Fatura</p>
              {meta ? (
                <p className="inline-flex items-center gap-1.5 justify-end text-dim-800 font-semibold">
                  <span className={`w-1.5 h-1.5 rounded-full ${meta.dot}`} />
                  {statusLabel(submission!)}
                </p>
              ) : (
                <p className="text-dim-400 font-semibold">Não comunicada</p>
              )}
              {submission && <p className="text-dim-500 mt-0.5">{docLabel(submission)}</p>}
              {waiting && <p className="text-dim-500 mt-0.5">{waiting}</p>}
              {submission?.iud && <p className="font-mono text-[10px] text-dim-500 mt-0.5 break-all">IUD: {submission.iud}</p>}
            </div>
          </div>

          {/* Line items */}
          <div className="overflow-x-auto">
          <table className="w-full border-collapse text-[12px]">
            <thead>
              <tr>
                {["Descrição", "Qtd.", "Preço Unit.", "Total"].map((h, i) => (
                  <th key={h} className={`text-[10px] font-bold uppercase tracking-[0.06em] text-dim-400 py-1.5 border-b border-dim-200 ${i === 0 ? "text-left" : "text-right"}`}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {invoice.items?.map((item) => (
                <tr key={item.id}>
                  <td className="py-2 border-b border-dim-50 text-dim-900">{item.description}</td>
                  <td className="py-2 border-b border-dim-50 text-right font-mono text-dim-600">{item.quantity}</td>
                  <td className="py-2 border-b border-dim-50 text-right font-mono text-dim-600">{Number(item.unitPrice).toLocaleString("pt-CV")}</td>
                  <td className="py-2 border-b border-dim-50 text-right font-mono font-semibold text-dim-900">{Number(item.total).toLocaleString("pt-CV")}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>

          {/* Totals */}
          <div className="flex flex-col items-end gap-1 text-[12px]">
            <div className="flex gap-8">
              <span className="text-dim-500">Subtotal</span>
              <span className="font-mono text-dim-900 tabular-nums w-28 text-right">{Number(invoice.subtotal).toLocaleString("pt-CV")} CVE</span>
            </div>
            <div className="flex gap-8">
              <span className="font-bold text-brand-700">TOTAL</span>
              <span className="font-mono font-bold text-dim-900 tabular-nums w-28 text-right">{Number(invoice.total).toLocaleString("pt-CV")} CVE</span>
            </div>
          </div>

          {submission?.errorMessage && (
            <p className="text-[11px] text-red-600 p-2.5 bg-red-50 rounded-[8px]">{submission.errorMessage}</p>
          )}

          <p className="text-[10px] text-dim-400 text-center pt-2 border-t border-dim-100">
            Documento gerado eletronicamente — válido sem assinatura, nos termos da legislação de Cabo Verde.
          </p>
        </div>
      )}
      <div className="px-6 py-4 border-t border-dim-100 flex items-center gap-3">
        {invoiceId && (
          <Link href={`/billing/${invoiceId}`} className="text-[12px] font-semibold text-brand-700 hover:text-brand-900 transition-colors">
            Ver detalhes completos →
          </Link>
        )}
        <button onClick={onClose} className="ml-auto border border-dim-200 bg-white hover:bg-dim-50 text-dim-700 font-medium px-5 py-2.5 rounded-[10px] text-[13px] transition-colors">
          Fechar
        </button>
      </div>
    </Modal>
  );
}

function InvoiceDetailModal({ invoiceId, onClose }: { invoiceId: string | null; onClose: () => void }) {
  return (
    <Modal open={!!invoiceId} onClose={onClose} title="Detalhes da Fatura" size="lg">
      <div className="px-6 py-6">
        {invoiceId && <InvoiceDetailBody id={invoiceId} />}
      </div>
    </Modal>
  );
}

export function FaturasTab() {
  const { canDo } = usePermissions();
  const { addMessage } = useMessage();
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const [statusFilter, setStatusFilter] = useState("");
  const [newOpen, setNewOpen] = useState(false);
  const [form, setForm] = useState(BLANK_FORM);
  const [previewInvoiceId, setPreviewInvoiceId] = useState<string | null>(null);
  const [detailsInvoiceId, setDetailsInvoiceId] = useState<string | null>(null);

  function set(k: keyof typeof BLANK_FORM, v: string) { setForm((f) => ({ ...f, [k]: v })); }

  const createInvoiceMutation = useMutation({
    mutationFn: async () => {
      const entry = tipoServicoList.find(p => String(p.id) === form.serviceParamId);
      if (!entry) throw new Error("Selecione um serviço");

      let serviceId = entry.codigo && servicesList.some(s => s.id === entry.codigo) ? entry.codigo : null;

      // Draft service with no configured price yet — create it now with the manually entered
      // price, then backfill the parametrização entry's link. Goes through the billing-scoped
      // /invoices/draft-service endpoint rather than /services + /parametrizacao/:id directly —
      // both of those are admin-only, but this is a step of creating an invoice, which a
      // receptionist is otherwise fully able to do.
      if (!serviceId) {
        const svcRes = await fetch("/api/invoices/draft-service", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            parametrizacaoId: entry.id,
            name: entry.valor,
            code: suggestServiceCode(entry.valor),
            price: Number(form.amount),
          }),
        });
        if (!svcRes.ok) { const e = await svcRes.json().catch(() => ({})); throw new Error(e.message ?? "Erro ao criar serviço"); }
        const newService = await svcRes.json();
        serviceId = newService.id;
      }

      const res = await fetch("/api/invoices", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          patientId: form.patientId,
          items: [{ serviceId, description: entry.valor, unitPrice: Number(form.amount) }],
          notes: form.notes || undefined,
        }),
      });
      if (!res.ok) { const err = await res.json().catch(() => ({})); throw new Error(err.message ?? "Erro ao criar fatura"); }
      return res.json() as Promise<{ id: string }>;
    },
    onSuccess: (invoice) => {
      queryClient.invalidateQueries({ queryKey: ["invoices"] });
      queryClient.invalidateQueries({ queryKey: ["billing-summary"] });
      queryClient.invalidateQueries({ queryKey: ["parametrizacao", "TIPO_SERVICO"] });
      queryClient.invalidateQueries({ queryKey: ["parametrizacao-admin", "TIPO_SERVICO"] });
      queryClient.invalidateQueries({ queryKey: ["services-list"] });
      queryClient.invalidateQueries({ queryKey: ["services-admin"] });
      setForm(BLANK_FORM);
      setNewOpen(false);
      setPreviewInvoiceId(invoice.id);
      addMessage("Success", "Fatura emitida!");
    },
    onError: (e: Error) => addMessage("Error", e.message),
  });

  const { data, isLoading, error } = useQuery({
    queryKey: ["invoices", page, statusFilter],
    queryFn: () => fetchInvoices(page, statusFilter || undefined),
    placeholderData: (prev) => prev,
    staleTime: 30_000,
  });

  const { data: summary } = useQuery({
    queryKey: ["billing-summary"],
    queryFn: fetchBillingSummary,
    staleTime: 60_000,
  });

  const { data: servicesList = [] } = useQuery<{ id: string; name: string; price: number }[]>({
    queryKey: ["services-list"],
    queryFn: () => fetch("/api/services").then(r => r.json()),
    staleTime: 60_000,
  });

  const { data: tipoServicoList = [] } = useQuery<{ id: number; valor: string; codigo: string | null }[]>({
    queryKey: ["parametrizacao", "TIPO_SERVICO"],
    queryFn: () => fetch("/api/parametrizacao/TIPO_SERVICO").then(r => r.json()),
    staleTime: 60_000,
  });

  const selectedServiceEntry = tipoServicoList.find(p => String(p.id) === form.serviceParamId);
  const linkedService = selectedServiceEntry?.codigo ? servicesList.find(s => s.id === selectedServiceEntry.codigo) : undefined;
  const priceLocked = !!linkedService && !form.customPrice;

  return (
    <>
    <div className="flex flex-col gap-5">

      {/* Header */}
      <div className="flex items-center justify-between">
        <p className="text-[13px] text-dim-500">
          {isLoading ? "A carregar…" : error ? "Erro ao carregar faturas" : `${data?.total ?? 0} faturas`}
        </p>
        {canDo("billing", "create") && (
          <div className="flex items-center gap-2">
            <Link
              href="/billing/new"
              className="text-[13px] font-semibold text-dim-600 hover:text-dim-800 px-3 py-2 rounded-[10px] border border-dim-200 hover:bg-dim-50 transition-colors"
            >
              Fatura com Vários Itens
            </Link>
            <button
              onClick={() => setNewOpen(true)}
              className="flex items-center gap-1.5 bg-brand-700 hover:bg-brand-800 text-white text-[13px] font-semibold px-4 py-2 rounded-[10px] shadow-[0_1px_2px_rgba(0,0,0,.08)] transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              Nova Fatura
            </button>
          </div>
        )}
      </div>

      {/* KPI cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {[
          { icon: Receipt,      label: "Total Faturas",    value: data?.total ?? "—",       sub: "este mês",          bg: "bg-dim-100",     cls: "text-dim-600"     },
          { icon: Clock,        label: "Emitidas",         value: summary ? summary.issuedCount : "—",                                                    sub: "aguardam pagamento", bg: "bg-brand-50",    cls: "text-brand-600"   },
          { icon: TrendingUp,   label: "Receita Cobrada",  value: summary ? summary.collectedAmount.toLocaleString("pt-CV") : "—",                         sub: "CVE recebidos",      bg: "bg-emerald-50",  cls: "text-emerald-600" },
          { icon: AlertCircle,  label: "Vencidas",         value: summary ? summary.overdueCount : "—",                                                    sub: "requerem atenção",   bg: "bg-red-50",      cls: "text-red-500"     },
        ].map((s) => (
          <div key={s.label} className={CARD}>
            <div className="px-5 py-5">
              <div className={`w-9 h-9 ${s.bg} rounded-[10px] flex items-center justify-center mb-3`}>
                <s.icon className={s.cls} style={{ width: 18, height: 18 }} />
              </div>
              <p className="font-display font-bold text-[22px] text-dim-900 leading-none">{s.value}</p>
              <p className="text-[12px] font-semibold text-dim-700 mt-1">{s.label}</p>
              <p className="text-[11px] text-dim-400 mt-0.5">{s.sub}</p>
            </div>
          </div>
        ))}
      </div>

      {/* Filter tabs */}
      <div className="flex items-center gap-1.5">
        {FILTERS.map((f) => (
          <button
            key={f.key}
            onClick={() => { setStatusFilter(f.key); setPage(1); }}
            className={`px-3 py-1.5 rounded-[8px] text-[12px] font-medium transition-colors cursor-pointer ${
              statusFilter === f.key
                ? "bg-brand-700 text-white shadow-[0_1px_2px_rgba(0,0,0,.08)]"
                : "border border-dim-200 bg-white text-dim-600 hover:border-brand-400 hover:text-brand-700"
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {/* Table */}
      <div className={CARD}>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse">
            <thead>
              <tr>
                {["Nº Fatura", "Paciente", "Data", "Total", "Em Dívida", "Estado", "e-Fatura", ""].map((h) => (
                  <th
                    key={h}
                    className="text-left text-[10px] font-bold uppercase tracking-[0.07em] text-dim-400 px-5 py-2.5 border-b border-dim-100 bg-dim-50"
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {isLoading
                ? Array.from({ length: 6 }).map((_, i) => <SkeletonRow key={i} />)
                : error
                ? (
                  <tr>
                    <td colSpan={7} className="py-16 text-center">
                      <div className="w-12 h-12 bg-red-50 rounded-[16px] flex items-center justify-center mx-auto mb-3">
                        <AlertCircle className="w-6 h-6 text-red-500" />
                      </div>
                      <p className="text-[13px] font-medium text-dim-700">Erro ao carregar faturas</p>
                    </td>
                  </tr>
                )
                : data?.data.length === 0
                ? (
                  <tr>
                    <td colSpan={7} className="py-16 text-center">
                      <div className="w-12 h-12 bg-dim-100 rounded-[16px] flex items-center justify-center mx-auto mb-3">
                        <Receipt className="w-6 h-6 text-dim-400" />
                      </div>
                      <p className="text-[13px] font-medium text-dim-600">Nenhuma fatura encontrada</p>
                    </td>
                  </tr>
                )
                : data?.data.map((inv) => {
                  const amountDue = Number(inv.total) - Number(inv.amountPaid);
                  return (
                    <tr key={inv.id} className="hover:bg-dim-50 transition-colors group">
                      <td className="px-5 py-3.5 border-b border-dim-100 font-mono text-[12px] font-semibold text-dim-900">
                        {inv.invoiceNumber}
                      </td>
                      <td className="px-5 py-3.5 border-b border-dim-100">
                        <div className="flex items-center gap-2.5">
                          <div className="w-7 h-7 rounded-full bg-brand-100 text-brand-800 text-[10px] font-semibold flex items-center justify-center shrink-0">
                            {inv.patient.fullName?.[0]?.toUpperCase() ?? "?"}
                          </div>
                          <div>
                            <p className="text-[13px] font-medium text-dim-900">{inv.patient.fullName ?? "Paciente removido"}</p>
                            {inv.appointment && (
                              <p className="text-[11px] text-dim-400">
                                via {inv.appointment.service.name} · {format(new Date(inv.appointment.scheduledAt), "d MMM", { locale: pt })}
                              </p>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="px-5 py-3.5 border-b border-dim-100 font-mono text-[11px] text-dim-500">
                        {inv.issuedAt ? format(new Date(inv.issuedAt), "d MMM yyyy", { locale: pt }) : "—"}
                      </td>
                      <td className="px-5 py-3.5 border-b border-dim-100 font-mono text-[13px] font-semibold text-dim-900 tabular-nums">
                        {Number(inv.total).toLocaleString("pt-CV")}
                        <span className="text-[10px] font-normal text-dim-400 ml-1">CVE</span>
                      </td>
                      <td className={`px-5 py-3.5 border-b border-dim-100 font-mono text-[12px] tabular-nums font-medium ${amountDue > 0 ? "text-red-600" : "text-dim-400"}`}>
                        {amountDue.toLocaleString("pt-CV")}
                        <span className="text-[10px] ml-1 opacity-60">CVE</span>
                      </td>
                      <td className="px-5 py-3.5 border-b border-dim-100">
                        <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${STATUS_META[inv.status]?.cls ?? "bg-dim-100 text-dim-600"}`}>
                          {STATUS_META[inv.status]?.label ?? inv.status}
                        </span>
                      </td>
                      <td className="px-5 py-3.5 border-b border-dim-100">
                        {inv.efaturaSubmissions?.[0] && <EFaturaBadge sub={inv.efaturaSubmissions[0]} />}
                      </td>
                      <td className="px-5 py-3.5 border-b border-dim-100">
                        <button
                          onClick={() => setDetailsInvoiceId(inv.id)}
                          className="text-[11px] font-semibold text-brand-600 hover:text-brand-700 opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
                        >
                          Detalhes →
                        </button>
                      </td>
                    </tr>
                  );
                })
              }
            </tbody>
          </table>
        </div>

        {data && data.totalPages > 1 && (
          <div className="px-5 py-3.5 border-t border-dim-100 flex items-center justify-between">
            <span className="text-[12px] text-dim-500">
              {data.total} faturas · Página <span className="font-semibold text-dim-700">{page}</span> de {data.totalPages}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                disabled={page === 1}
                onClick={() => setPage((p) => p - 1)}
                className="w-8 h-8 flex items-center justify-center rounded-md border border-dim-200 text-dim-600 hover:bg-dim-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <button
                disabled={page === data.totalPages}
                onClick={() => setPage((p) => p + 1)}
                className="w-8 h-8 flex items-center justify-center rounded-md border border-dim-200 text-dim-600 hover:bg-dim-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>

    <Modal open={newOpen} onClose={() => setNewOpen(false)} title="Nova Fatura" description="Cria e emite a fatura. Com a e-Fatura ativa, é comunicada automaticamente à DNRE." size="md">
      <div className="px-6 py-5 grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="sm:col-span-2">
          <label className="block text-[12px] font-semibold text-dim-700 mb-1.5">Paciente *</label>
          <PatientPicker
            value={form.patientId}
            onSelect={(id, name) => setForm((f) => ({ ...f, patientId: id, patient: name }))}
            className={inputCls}
          />
        </div>
        <div>
          <label className="block text-[12px] font-semibold text-dim-700 mb-1.5">Serviço *</label>
          <select
            value={form.serviceParamId}
            onChange={(e) => {
              const paramId = e.target.value;
              const entry = tipoServicoList.find((p) => String(p.id) === paramId);
              const svc = entry?.codigo ? servicesList.find((s) => s.id === entry.codigo) : undefined;
              setForm((f) => ({ ...f, serviceParamId: paramId, amount: svc ? String(svc.price) : "", customPrice: !svc }));
            }}
            className={inputCls}
          >
            <option value="">Selecionar serviço…</option>
            {tipoServicoList.map((p) => {
              const hasPrice = !!p.codigo && servicesList.some((s) => s.id === p.codigo);
              return <option key={p.id} value={p.id}>{p.valor}{hasPrice ? "" : " (sem preço definido)"}</option>;
            })}
          </select>
        </div>
        <div>
          <label className="block text-[12px] font-semibold text-dim-700 mb-1.5">Valor Total (CVE) *</label>
          <input
            type="number"
            value={form.amount}
            disabled={priceLocked}
            onChange={(e) => set("amount", e.target.value)}
            placeholder="0"
            className={`${inputCls} ${priceLocked ? "bg-dim-50 text-dim-500 cursor-not-allowed" : ""}`}
          />
          {linkedService && (
            <label className="flex items-center gap-1.5 mt-1.5 text-[11px] text-dim-600 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={form.customPrice}
                onChange={(e) => setForm((f) => ({ ...f, customPrice: e.target.checked, amount: e.target.checked ? f.amount : String(linkedService.price) }))}
                className="w-3 h-3 rounded border-dim-300 accent-brand-600"
              />
              Outro valor
            </label>
          )}
        </div>
        <div className="sm:col-span-2">
          <label className="block text-[12px] font-semibold text-dim-700 mb-1.5">Notas</label>
          <textarea value={form.notes} onChange={(e) => set("notes", e.target.value)} rows={2} placeholder="Observações opcionais…" className={`${inputCls} resize-none`} />
        </div>
      </div>
      <div className="px-6 py-4 border-t border-dim-100 flex items-center gap-3">
        <button
          onClick={() => createInvoiceMutation.mutate()}
          disabled={createInvoiceMutation.isPending || !form.patientId || !form.serviceParamId || !(Number(form.amount) > 0)}
          className="bg-brand-700 hover:bg-brand-800 text-white font-semibold px-5 py-2.5 rounded-[10px] text-[13px] transition-colors disabled:opacity-50"
        >
          {createInvoiceMutation.isPending ? "A criar…" : "Criar Fatura"}
        </button>
        <button onClick={() => setNewOpen(false)} className="border border-dim-200 bg-white hover:bg-dim-50 text-dim-700 font-medium px-5 py-2.5 rounded-[10px] text-[13px] transition-colors">
          Cancelar
        </button>
      </div>
    </Modal>

    <FaturaPreviewModal invoiceId={previewInvoiceId} onClose={() => setPreviewInvoiceId(null)} />
    <InvoiceDetailModal invoiceId={detailsInvoiceId} onClose={() => setDetailsInvoiceId(null)} />
    </>
  );
}
