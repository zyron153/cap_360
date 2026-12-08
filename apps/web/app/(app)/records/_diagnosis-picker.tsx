"use client";

import { useId, useState, type KeyboardEvent } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { ExternalLink, RotateCcw, Search, X } from "lucide-react";
import {
  ICD11_RELEASE, MAX_DIAGNOSES, addDiagnosis, icdBrowserUrl, removeDiagnosis, setPrincipal,
  type DiagnosisEntry, type IcdSearchResult,
} from "@cap/types";
import { useDebouncedValue } from "../../../lib/use-debounced-value";
import { CERTAINTY_LABEL, ROLE_LABEL, fetchJson } from "./_note-shared";

/** The CID-11 block of the note editor: search the classification, then say what each code is (principal or
 * secondary, provisional or confirmed). The list rules live in @cap/types, shared with the API. */
export function DiagnosisPicker({ value, onChange, previous, disabled }: {
  value: DiagnosisEntry[];
  onChange: (next: DiagnosisEntry[]) => void;
  /** The last finalized note's diagnoses, offered as one tap. */
  previous: DiagnosisEntry[];
  disabled: boolean;
}) {
  const [q, setQ] = useState("");
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const dq = useDebouncedValue(q.trim(), 300);
  const listId = useId();
  const full = value.length >= MAX_DIAGNOSES;
  const showList = open && !disabled && !full && q.trim().length >= 2 && dq.length >= 2;

  const search = useQuery<IcdSearchResult[]>({
    queryKey: ["icd", dq, all],
    queryFn: () => fetchJson<IcdSearchResult[]>(`/api/icd?${new URLSearchParams({ q: dq, all: String(all) })}`),
    enabled: showList,
    staleTime: Infinity, // a pinned release: the same query always has the same answer
  });
  // The results lag the typing by the debounce. Never show (or let Enter pick from) the previous query's list: that
  // records a code the clinician didn't choose.
  const current = q.trim() === dq;
  const results = current ? search.data : undefined;
  const options = showList ? (results ?? []).filter((r) => !value.some((d) => d.code === r.code)) : [];
  const missing = previous.filter((p) => !value.some((d) => d.code === p.code));
  // A later release can retire a code. The server won't record it again (and would refuse every save of this note), so
  // "Repetir" leaves it out and names it. A lookup that fails counts as still there: the server has the last word.
  const lookups = useQueries({
    queries: (disabled ? [] : missing).map((p) => ({
      queryKey: ["icd", "code", p.code],
      queryFn: () => fetchJson<IcdSearchResult[]>(`/api/icd?${new URLSearchParams({ q: p.code, all: "true" })}`),
      staleTime: Infinity,
    })),
  });
  const checked = lookups.every((l) => !l.isPending);
  const retired = missing.filter((p, i) => lookups[i]?.data && !lookups[i].data.some((r) => r.code === p.code));
  const repeatable = missing.filter((p) => !retired.includes(p));

  function pick(r: IcdSearchResult) {
    onChange(addDiagnosis(value, r));
    setQ("");
    setOpen(false);
  }

  /** Into an empty list they come back as they were; otherwise they join as secondary, keeping their certainty. */
  function repeat() {
    onChange(value.length === 0
      // removeDiagnosis hands the principal on if the retired code held it.
      ? retired.reduce((list, r) => removeDiagnosis(list, r.code), previous)
      : repeatable.reduce((list, p) => addDiagnosis(list, p).map((d) => (d.code === p.code ? { ...d, certainty: p.certainty } : d)), value));
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "Enter") {
      // Never let it reach the form: there Ctrl+Enter saves (and may conclude the consulta).
      e.preventDefault();
      e.stopPropagation();
      if (!e.ctrlKey && !e.metaKey && options[active]) pick(options[active]);
    } else if (e.key === "ArrowDown") { e.preventDefault(); setOpen(true); setActive((i) => Math.min(i + 1, Math.max(options.length - 1, 0))); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => Math.max(i - 1, 0)); }
    else if (e.key === "Escape") setOpen(false);
  }

  return (
    <div className="flex flex-col gap-2">
      <p className="flex items-baseline justify-between gap-2 text-[12px] font-semibold text-dim-700">
        <label htmlFor="f-diagnosis">Diagnóstico (CID-11)</label>
        {!disabled && <span className="text-[11px] font-normal text-dim-400">opcional</span>}
      </p>

      {!disabled && (
        <>
          <div className="flex items-center gap-2 border border-dim-200 rounded-[10px] px-3.5 py-2.5 bg-white focus-within:border-brand-500 focus-within:shadow-[0_0_0_3px_rgba(19,163,163,.12)] transition-all">
            <Search className="w-3.5 h-3.5 text-dim-400 shrink-0" aria-hidden />
            <input
              id="f-diagnosis" type="text" role="combobox" aria-label="Pesquisar diagnóstico CID-11"
              aria-expanded={options.length > 0} aria-controls={listId} aria-autocomplete="list"
              aria-activedescendant={options[active] ? `${listId}-${active}` : undefined}
              autoComplete="off" disabled={full} value={q} maxLength={80}
              placeholder={full ? `Máximo de ${MAX_DIAGNOSES} diagnósticos.` : "Pesquisar por nome, código ou sigla…"}
              onChange={(e) => { setQ(e.target.value); setActive(0); setOpen(true); }}
              onFocus={() => setOpen(true)} onClick={() => setOpen(true)} onBlur={() => setOpen(false)}
              onKeyDown={onKeyDown}
              className="w-full min-w-0 border-none bg-transparent outline-none text-[13px] text-dim-900 placeholder:text-dim-400 font-sans disabled:cursor-not-allowed"
            />
          </div>
          {full && <p className="text-[11px] text-dim-500">Máximo de {MAX_DIAGNOSES} diagnósticos.</p>}

          {/* Above the results, so the list opening or closing never moves these from under the pointer. */}
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
            {/* Keeps the focus in the search box, so ticking it re-runs the open search in place. */}
            <label onMouseDown={(e) => e.preventDefault()} className="inline-flex items-center gap-2 text-[11px] text-dim-600 cursor-pointer">
              <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} className="accent-brand-700" />
              Pesquisar em toda a CID-11
            </label>
            {checked && repeatable.length > 0 && !full && (
              <button type="button" onClick={repeat} className="inline-flex items-center gap-1 text-[11px] font-semibold text-brand-700 hover:text-brand-800">
                <RotateCcw className="w-3 h-3" aria-hidden /> Repetir diagnósticos anteriores
              </button>
            )}
          </div>

          {retired.length > 0 && (
            <p className="text-[11px] text-amber-700">Já não existe na CID-11 atual: {retired.map((r) => r.code).join(", ")}.</p>
          )}

          {/* In the flow, not floating: the editor card clips, and the sticky save bar would cover a dropdown. */}
          {showList && (
            <div className="rounded-[12px] border border-dim-200 bg-white overflow-hidden">
              {current && search.isError ? (
                <p role="alert" className="text-[12px] text-red-600 text-center py-3 px-3">Não foi possível pesquisar.</p>
              ) : !results ? (
                <p role="status" className="text-[12px] text-dim-400 text-center py-3">A pesquisar…</p>
              ) : options.length === 0 ? (
                <div role="status" className="text-[12px] text-dim-500 text-center py-3 px-3">
                  <p>Nenhum resultado.</p>
                  {!all && <p className="text-[11px] text-dim-400 mt-0.5">A pesquisa está limitada ao capítulo 06.</p>}
                </div>
              ) : null}
              <div id={listId} role="listbox" aria-label="Resultados CID-11" className="max-h-72 overflow-y-auto">
                {options.map((r, i) => (
                  <button
                    key={r.code} id={`${listId}-${i}`} type="button" role="option" aria-selected={i === active} tabIndex={-1}
                    onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => setActive(i)} onClick={() => pick(r)}
                    className={`w-full flex items-baseline gap-3 px-3 py-2.5 text-left border-b border-dim-100 last:border-0 ${i === active ? "bg-dim-50" : ""}`}
                  >
                    <span className="font-mono text-[11px] font-semibold text-brand-800 w-16 shrink-0">{r.code}</span>{" "}
                    <span className="text-[13px] text-dim-900 min-w-0">{r.title}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

        </>
      )}

      {value.length > 0 && (
        <ul className="rounded-[12px] border border-dim-200 divide-y divide-dim-100">
          {value.map((d) => (
            <li key={d.code} className="px-3.5 py-3 flex flex-col gap-2">
              <div className="flex items-start gap-3">
                <span className="font-mono text-[11px] font-semibold text-brand-800 pt-0.5 shrink-0">{d.code}</span>
                <span className="text-[13px] text-dim-900 min-w-0 flex-1">{d.title}</span>
                <a
                  href={icdBrowserUrl(d.uri, d.release)} target="_blank" rel="noreferrer"
                  aria-label={`Ver descrição de ${d.code} na OMS`} title="Ver descrição na OMS"
                  className="text-dim-400 hover:text-brand-700 p-1 -m-1 shrink-0"
                >
                  <ExternalLink className="w-3.5 h-3.5" aria-hidden />
                </a>
                {!disabled && (
                  <button
                    type="button" onClick={() => onChange(removeDiagnosis(value, d.code))} aria-label={`Remover ${d.code}`}
                    className="text-dim-400 hover:text-red-600 p-1 -m-1 shrink-0"
                  >
                    <X className="w-3.5 h-3.5" aria-hidden />
                  </button>
                )}
              </div>
              {disabled ? (
                <p className="text-[11px] text-dim-500">{ROLE_LABEL[d.role]} · {CERTAINTY_LABEL[d.certainty]}</p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <Choice
                    label={`Função — ${d.code}`} options={ROLE_LABEL} value={d.role}
                    // The principal is changed by choosing another one, so the list can't end up without any.
                    locked={d.role === "principal"}
                    onPick={(role) => { if (role === "principal") onChange(setPrincipal(value, d.code)); }}
                  />
                  <Choice
                    label={`Certeza — ${d.code}`} options={CERTAINTY_LABEL} value={d.certainty}
                    onPick={(certainty) => onChange(value.map((x) => (x.code === d.code ? { ...x, certainty } : x)))}
                  />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {(!disabled || value.length > 0) && <p className="text-[10px] text-dim-400">CID-11 {ICD11_RELEASE} © OMS · CC BY-ND 3.0 IGO</p>}
    </div>
  );
}

/** A two-way radio group. `locked`: the current choice can't be left by picking the other. */
function Choice<T extends string>({ label, options, value, onPick, locked }: {
  label: string; options: Record<T, string>; value: T; onPick: (v: T) => void; locked?: boolean;
}) {
  const keys = Object.keys(options) as T[];
  return (
    <div
      role="radiogroup" aria-label={label} className="inline-flex rounded-[8px] border border-dim-200 p-0.5 bg-white"
      onKeyDown={(e) => {
        if (locked || !["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"].includes(e.key)) return;
        e.preventDefault();
        const other = keys.find((k) => k !== value)!;
        onPick(other);
        const group = e.currentTarget;
        requestAnimationFrame(() => group.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
      }}
    >
      {keys.map((k) => {
        const on = k === value;
        return (
          <button
            key={k} type="button" role="radio" aria-checked={on} tabIndex={on ? 0 : -1} disabled={locked && !on}
            onClick={() => onPick(k)}
            className={`text-[11px] font-semibold rounded-[6px] px-2.5 py-1.5 transition-colors disabled:opacity-40 ${on ? "bg-brand-100 text-brand-800" : "text-dim-500 hover:bg-dim-50"}`}
          >
            {options[k]}
          </button>
        );
      })}
    </div>
  );
}
