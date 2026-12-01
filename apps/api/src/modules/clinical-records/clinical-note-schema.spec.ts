import { CreateClinicalNoteSchema, UpdateClinicalNoteSchema } from "@cap/types";

describe("clinical note schemas", () => {
  // A default on a field survives `.partial()` in Zod 4: a PATCH without riskLevel used to arrive as "none",
  // clearing the note's risk flag (and, on a final note, its risk text).
  it("a partial update adds nothing the caller did not send", () => {
    expect(UpdateClinicalNoteSchema.parse({ plan: "x" })).toEqual({ plan: "x" });
  });

  it("create still defaults the risk level", () => {
    const dto = CreateClinicalNoteSchema.parse({ sessionType: "individual", presentingConcerns: "", observations: "", assessment: "", plan: "", draft: true });
    expect(dto.riskLevel).toBe("none");
  });
});
