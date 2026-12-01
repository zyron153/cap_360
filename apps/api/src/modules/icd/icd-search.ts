// How a typed query is matched against the CID-11 table. The term lists below are the CLINIC'S OWN search aids, not
// WHO content: they are applied to the query only and never change a WHO title (CC BY-ND 3.0 IGO).

/** European vs Brazilian wording, and the noun people type vs the adjective a title uses. Both directions, so they keep
 * working if the titles become pt-PT. */
export const SYNONYMS: [string, string][] = [
  ["perturbacao", "transtorno"],
  ["perturbacoes", "transtornos"],
  ["defice", "deficit"],
  ["stress", "estresse"],
  ["depressao", "depressivo"],
  ["autismo", "autista"],
  ["espetro", "espectro"],
];

export const ACRONYMS: Record<string, string> = {
  phda: "6A05", tdah: "6A05", pea: "6A02", tea: "6A02", pspt: "6B40", tept: "6B40",
  toc: "6B20", poc: "6B20", tag: "6B00", pag: "6B00",
};

/** Must match `normalize` in packages/database/scripts/generate-icd11-migration.mjs (it built `searchText`). */
export function normalize(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** "perturbação" is feminine and "transtorno" masculine, so what follows differs ("depressiva" / "depressivo"): a word
 * of 6+ letters ending in a(s) or o(s) also tries the other ending. The whole word, not its stem: "insoni" would match
 * inside "parkinsonismo". */
function otherGender(token: string): string | undefined {
  if (token.length < 6 || !/[ao]s?$/.test(token)) return undefined;
  return token.replace(/([ao])(s?)$/, (_, vowel: string, plural: string) => (vowel === "a" ? "o" : "a") + plural);
}

/** One entry per typed word: the word plus its other forms. Empty = nothing worth searching. */
export function searchTerms(q: string): string[][] {
  // LIKE wildcards out: "%%" must not match the whole classification.
  return normalize(q.replace(/[%_\\]/g, " "))
    .split(" ")
    // A lone "-" or "(" would match half the classification.
    .filter((token) => /[\p{L}\p{N}]/u.test(token))
    .map((token) => {
      const variants = new Set([token]);
      const swapped = otherGender(token);
      if (swapped) variants.add(swapped);
      for (const [a, b] of SYNONYMS) {
        for (const [from, to] of [[a, b], [b, a]]) {
          if (token === from || (token.length >= 5 && from.startsWith(token))) variants.add(to);
        }
      }
      return [...variants];
    });
}

export const acronymCode = (q: string): string | undefined => ACRONYMS[normalize(q)];

/** The query as a code prefix ("6a0" -> "6A0"), or undefined when it doesn't look like one. */
export function codePrefix(q: string): string | undefined {
  const t = q.trim();
  return /^[0-9a-z]{2,}(\.[0-9a-z]*)?$/i.test(t) && /\d/.test(t) ? t.toUpperCase() : undefined;
}

/** Acronym hit, exact code, code prefix, title starting with the query, the rest; residual ("other/unspecified")
 * entries sink within the last two. Ties: categories before subcategories (so one disorder's dozen subtypes don't
 * crowd out the next disorder), then by code. */
export function rankResults<T extends { code: string; title: string; isResidual: boolean }>(q: string, rows: T[]): T[] {
  const acronym = acronymCode(q);
  const code = codePrefix(q);
  const text = normalize(q);
  const rank = (r: T) => {
    if (r.code === acronym) return 0;
    if (r.code === code) return 1;
    if (code && r.code.startsWith(code)) return 2;
    return (normalize(r.title).startsWith(text) ? 3 : 4) + (r.isResidual ? 10 : 0);
  };
  return rows
    .map((r) => [rank(r), r] as const)
    .sort(([a, x], [b, y]) => a - b || Number(x.code.includes(".")) - Number(y.code.includes(".")) || x.code.localeCompare(y.code))
    .map(([, r]) => r);
}
