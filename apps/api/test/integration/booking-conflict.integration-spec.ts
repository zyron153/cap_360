import request from "supertest";
import { INestApplication } from "@nestjs/common";
import { PrismaService } from "../../src/prisma/prisma.service";
import { createBookableDoctor, createTestApp, futureOpenSlot } from "./setup";

describe("Appointments — booking conflict (integration)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let patientId: string;
  let staffId: string;
  let serviceId: string;
  let doctor: Awaited<ReturnType<typeof createBookableDoctor>>;
  const appointmentIds: string[] = [];

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);

    doctor = await createBookableDoctor(prisma);
    ({ staffId, serviceId } = doctor);

    const patient = await prisma.patient.create({
      data: {
        fullName: "Integration Test Patient — booking-conflict",
        gender: "female",
        phone: `+238${String(Date.now() % 10_000_000).padStart(7, "0")}`,
        consentGiven: true,
        consentGivenAt: new Date(),
      },
    });
    patientId = patient.id;
  });

  afterAll(async () => {
    if (appointmentIds.length) {
      await prisma.appointment.deleteMany({ where: { id: { in: appointmentIds } } });
    }
    await prisma.patient.delete({ where: { id: patientId } });
    await doctor.remove();
    await app.close();
  });

  it("books the first request, then rejects a same-staff overlapping request with 409", async () => {
    const scheduledAt = (await futureOpenSlot(prisma, 10, 14)).toISOString();

    const first = await request(app.getHttpServer())
      .post("/v1/appointments")
      .send({ patientId, staffId, serviceId, scheduledAt, source: "web" })
      .expect(201);
    appointmentIds.push(first.body.id);

    await request(app.getHttpServer())
      .post("/v1/appointments")
      .send({ patientId, staffId, serviceId, scheduledAt, source: "web" })
      .expect(409);
  });

  it("allows the same staff to book a different, non-overlapping slot", async () => {
    const scheduledAt = (await futureOpenSlot(prisma, 11, 14)).toISOString();

    const res = await request(app.getHttpServer())
      .post("/v1/appointments")
      .send({ patientId, staffId, serviceId, scheduledAt, source: "web" })
      .expect(201);
    appointmentIds.push(res.body.id);
  });
});
