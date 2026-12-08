import { Test } from "@nestjs/testing";
import { INestApplication, Logger } from "@nestjs/common";
import cookieParser from "cookie-parser";
import { AppModule } from "../../src/app.module";
import { HttpExceptionFilter } from "../../src/common/filters/http-exception.filter";
import { PrismaService } from "../../src/prisma/prisma.service";

/** Bootstraps the real, fully-wired app (same pipes/filters/prefix as main.ts) against the real
 * dev Postgres + Redis from apps/api/.env — these tests exercise actual HTTP + DB behavior, not
 * mocks. AUTH_BYPASS defaults on so most tests hit real business logic without a login round-trip
 * (that mechanism itself is already covered by SessionAuthGuard's own unit tests); pass
 * `authBypass: false` for a spec that specifically needs to exercise the real login/session
 * pipeline end-to-end (e.g. activation → login → protected route). Since `--runInBand` runs every
 * spec file in one process, `process.env.AUTH_BYPASS` is shared — this always sets it explicitly
 * (rather than only when true) so no file can leak its setting into the next one. */
export async function createTestApp({ authBypass = true }: { authBypass?: boolean } = {}): Promise<INestApplication> {
  process.env.NODE_ENV = "test";
  process.env.AUTH_BYPASS = authBypass ? "true" : "false";

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  const app = moduleRef.createNestApplication({ logger: false as unknown as Logger, rawBody: true });
  app.use(cookieParser());
  app.setGlobalPrefix("v1");
  // No global ZodValidationPipe — same as main.ts, validation is per-route (see that file's
  // comment): a schema-less instance here is a no-op that only gave false confidence, and as of
  // the pipe's schema arg becoming required, it doesn't even construct.
  app.useGlobalFilters(new HttpExceptionFilter());
  await app.init();
  return app;
}

/** A throwaway doctor (available every day 08:00–18:00) and service for specs that book appointments, so editing
 * the seeded staff/services in the app can't break them. Call `remove()` after deleting their appointments and
 * invoices. Clinic opening hours and public holidays still come from the database. */
export async function createBookableDoctor(prisma: PrismaService) {
  const stamp = Date.now();
  const staff = await prisma.staff.create({
    data: {
      fullName: "IT Bookable Doctor",
      email: `it-bookable-${stamp}@cap.cv`,
      passwordHash: "!", // not a valid hash: nobody can log in as this account
      role: "doctor",
      availability: { create: [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({ dayOfWeek, startTime: "08:00", endTime: "18:00" })) },
    },
  });
  const service = await prisma.service.create({ data: { name: "IT Consulta", code: `IT-${stamp}`, durationMinutes: 30, price: 1000 } });

  return {
    staffId: staff.id,
    serviceId: service.id,
    async remove() {
      await prisma.service.delete({ where: { id: service.id } });
      await prisma.staffAvailability.deleteMany({ where: { staffId: staff.id } });
      await prisma.staff.delete({ where: { id: staff.id } });
    },
  };
}

/** The first day at least `daysOut` ahead that the clinic can be booked on: weekends and the
 * database's public holidays are refused by the API (a fixed offset lands on 25 December sooner
 * or later). */
export async function futureOpenSlot(prisma: PrismaService, hour: number, daysOut: number): Promise<Date> {
  const holidays = await prisma.publicHoliday.findMany();
  const d = new Date();
  d.setDate(d.getDate() + daysOut);
  d.setHours(hour, 0, 0, 0);
  const closed = () =>
    d.getDay() === 0 || d.getDay() === 6 ||
    holidays.some((h) => h.date.getUTCMonth() === d.getUTCMonth() && h.date.getUTCDate() === d.getUTCDate() && (h.recurring || h.date.getUTCFullYear() === d.getUTCFullYear()));
  while (closed()) d.setDate(d.getDate() + 1);
  return d;
}
