import { BadRequestException } from "@nestjs/common";
import { CreateAppointmentSchema } from "@cap/types";
import { ZodValidationPipe } from "./zod-validation.pipe";

// Guards the zod 4 upgrade: ids are `.guid()` (not `.uuid()`, which rejects the seed's 0000…0001 ids) and the pipe
// reads `error.issues` (zod 4 dropped `error.errors`).
describe("ZodValidationPipe", () => {
  const pipe = new ZodValidationPipe(CreateAppointmentSchema);
  const seedId = "00000000-0000-0000-0000-000000000001";
  const valid = { patientId: seedId, staffId: seedId, serviceId: seedId, scheduledAt: "2026-11-10T10:00:00Z" };

  it("accepts seed-style ids and fills the default", () => {
    expect(pipe.transform(valid)).toMatchObject({ patientId: seedId, source: "web" });
  });

  it("rejects bad input with a path/message list", () => {
    try {
      pipe.transform({ ...valid, patientId: "nope" });
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(BadRequestException);
      const body = (e as BadRequestException).getResponse() as { message: { path: string; message: string }[] };
      expect(body.message[0].path).toBe("patientId");
    }
  });
});
