import { DiagnosisListSchema, UpdateClinicalNoteSchema, addDiagnosis, removeDiagnosis, setPrincipal, icdBrowserUrl } from "@cap/types";

const pick = (code: string) => ({ code, title: `t ${code}`, uri: `http://id.who.int/icd/release/11/mms/${code}`, release: "2026-01" });
const roles = (l: { code: string; role: string }[]) => l.map((d) => `${d.code}:${d.role}`);

describe("diagnosis rules", () => {
  it("first added is principal and provisional, the rest secondary", () => {
    const l = addDiagnosis(addDiagnosis([], pick("6B00")), pick("6B43"));
    expect(roles(l)).toEqual(["6B00:principal", "6B43:secondary"]);
    expect(l.every((d) => d.certainty === "provisional")).toBe(true);
  });

  it("ignores duplicates and an eleventh", () => {
    let l = addDiagnosis([], pick("c0"));
    expect(addDiagnosis(l, pick("c0"))).toHaveLength(1);
    for (let i = 1; i < 12; i++) l = addDiagnosis(l, pick(`c${i}`));
    expect(l).toHaveLength(10);
  });

  it("setPrincipal demotes the old one; removing the principal promotes the first left", () => {
    const l = addDiagnosis(addDiagnosis([], pick("6B00")), pick("6B43"));
    expect(roles(setPrincipal(l, "6B43"))).toEqual(["6B00:secondary", "6B43:principal"]);
    expect(roles(removeDiagnosis(l, "6B00"))).toEqual(["6B43:principal"]);
  });

  it("the schema rejects duplicates, no principal and two principals; accepts empty", () => {
    const d = (code: string, role = "principal") => ({ code, role, certainty: "confirmed" });
    expect(DiagnosisListSchema.safeParse([]).success).toBe(true);
    expect(DiagnosisListSchema.safeParse([d("6B00"), d("6B00", "secondary")]).success).toBe(false);
    expect(DiagnosisListSchema.safeParse([d("6B00", "secondary")]).success).toBe(false);
    expect(DiagnosisListSchema.safeParse([d("6B00"), d("6B43")]).success).toBe(false);
  });

  it("an update without diagnoses stays without them", () => {
    expect("diagnoses" in UpdateClinicalNoteSchema.parse({ plan: "x" })).toBe(false);
  });

  it("links to the release's browser entry, dropping the residual suffix", () => {
    expect(icdBrowserUrl("http://id.who.int/icd/release/11/mms/123/other", "2026-01")).toBe("https://icd.who.int/browse/2026-01/mms/pt#123");
  });
});
