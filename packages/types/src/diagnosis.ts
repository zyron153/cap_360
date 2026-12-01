import { z } from "zod";

// CID-11 diagnoses on a clinical note. Shared by the API (validation) and the note editor (the list helpers),
// so "one principal, no duplicates, at most ten" means the same on both sides.

export const MAX_DIAGNOSES = 10;
export const ICD11_RELEASE = "2026-01";

export const DiagnosisRoleSchema = z.enum(["principal", "secondary"]);
export type DiagnosisRole = z.infer<typeof DiagnosisRoleSchema>;

export const DiagnosisCertaintySchema = z.enum(["provisional", "confirmed"]);
export type DiagnosisCertainty = z.infer<typeof DiagnosisCertaintySchema>;

/** What a client sends: the title and URI are filled by the server from the classification table. */
export const DiagnosisInputSchema = z.object({
  code: z.string().min(2).max(12),
  role: DiagnosisRoleSchema,
  certainty: DiagnosisCertaintySchema,
});
export type DiagnosisInput = z.infer<typeof DiagnosisInputSchema>;

/** What a note stores: a copy of the title and URI as they were, so a later release never rewrites a record. */
export interface DiagnosisEntry extends DiagnosisInput {
  title: string;
  uri: string;
  release: string;
}

export interface IcdSearchResult {
  code: string;
  title: string;
  chapter: string;
  uri: string;
  release: string;
}

export const IcdSearchQuerySchema = z.object({
  q: z.string().trim().min(2).max(80),
  /** false = search text in chapter 06 only. */
  all: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
});
export type IcdSearchQuery = z.infer<typeof IcdSearchQuerySchema>;

export function diagnosisIssues(list: { code: string; role: DiagnosisRole }[]): ("duplicate" | "principal")[] {
  const issues: ("duplicate" | "principal")[] = [];
  if (new Set(list.map((d) => d.code)).size !== list.length) issues.push("duplicate");
  if (list.length && list.filter((d) => d.role === "principal").length !== 1) issues.push("principal");
  return issues;
}

const ISSUE_MESSAGE = {
  duplicate: "O mesmo diagnóstico não pode ser registado duas vezes.",
  principal: "Indique um (e só um) diagnóstico principal.",
} as const;

export const DiagnosisListSchema = z
  .array(DiagnosisInputSchema)
  .max(MAX_DIAGNOSES)
  .superRefine((list, ctx) => {
    for (const i of diagnosisIssues(list)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: ISSUE_MESSAGE[i] });
  });

export function addDiagnosis(list: DiagnosisEntry[], pick: Pick<IcdSearchResult, "code" | "title" | "uri" | "release">): DiagnosisEntry[] {
  if (list.length >= MAX_DIAGNOSES || list.some((d) => d.code === pick.code)) return list;
  const { code, title, uri, release } = pick;
  return [...list, { code, title, uri, release, role: list.length ? "secondary" : "principal", certainty: "provisional" }];
}

export function removeDiagnosis(list: DiagnosisEntry[], code: string): DiagnosisEntry[] {
  const rest = list.filter((d) => d.code !== code);
  if (!rest.length || rest.some((d) => d.role === "principal")) return rest;
  return rest.map((d, i) => (i === 0 ? { ...d, role: "principal" } : d));
}

export function setPrincipal(list: DiagnosisEntry[], code: string): DiagnosisEntry[] {
  return list.map((d) => ({ ...d, role: d.code === code ? "principal" : "secondary" }));
}

/** The entry's page in WHO's browser. A residual category's URI ends in /other or /unspecified: link to its parent. */
export function icdBrowserUrl(uri: string, release: string): string {
  const id = uri.split("/mms/")[1]?.split("/")[0] ?? "";
  return `https://icd.who.int/browse/${release}/mms/pt#${id}`;
}
