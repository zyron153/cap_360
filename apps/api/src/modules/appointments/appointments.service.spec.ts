import { Test } from "@nestjs/testing";
import { ConflictException, BadRequestException, NotFoundException } from "@nestjs/common";
import { getQueueToken } from "@nestjs/bull";
import { Prisma } from "@cap/database";
import { AppointmentsService } from "./appointments.service";
import { AppointmentsRepository } from "./appointments.repository";
import { AppointmentsGateway } from "./appointments.gateway";
import { BillingService } from "../billing/billing.service";
import { NotificationsService } from "../notifications/notifications.service";
import { HealthPlansService } from "../health-plans/health-plans.service";
import { PrismaService } from "../../prisma/prisma.service";
import { REDIS_CLIENT } from "../../common/redis/redis.module";

const prisma = {
  setting: { findUnique: jest.fn() },
  staff: { findUnique: jest.fn() },
  service: { findUnique: jest.fn() },
};
const repo = {
  findStaffAvailability: jest.fn(),
  findStaffShift: jest.fn(),
  findConfirmedInRange: jest.fn(),
  findById: jest.fn(),
  findByIdempotencyKey: jest.fn(),
  create: jest.fn(),
  update: jest.fn(),
  deleteReminders: jest.fn(),
  createReminder: jest.fn(),
  createWaitlistEntry: jest.fn(),
  findWaitlist: jest.fn(),
  findWaitlistById: jest.fn(),
  updateWaitlistStatus: jest.fn(),
  findApprovedLeave: jest.fn(),
  findPublicHolidays: jest.fn(),
  findConfirmedInRangeForRoom: jest.fn(),
  createSeries: jest.fn(),
  findSeriesByIdempotencyKey: jest.fn(),
};
const gateway = { emitAppointmentCreated: jest.fn(), emitAppointmentUpdated: jest.fn() };
const redis = { set: jest.fn(), del: jest.fn() };
const queue = { add: jest.fn(), getJob: jest.fn() };
const billingMock = { createDraft: jest.fn() };
const healthPlansMock = { recordSessionUsage: jest.fn() };
const notifMock = { notifyConfirm: jest.fn(), notifyCancel: jest.fn(), isReminderEnabled: jest.fn() };

const STAFF_ID = "staff-1";
const TEST_DATE = "2026-07-01";

describe("AppointmentsService", () => {
  let service: AppointmentsService;

  beforeEach(async () => {
    const mod = await Test.createTestingModule({
      providers: [
        AppointmentsService,
        { provide: AppointmentsRepository, useValue: repo },
        { provide: AppointmentsGateway, useValue: gateway },
        { provide: BillingService, useValue: billingMock },
        { provide: NotificationsService, useValue: notifMock },
        { provide: HealthPlansService, useValue: healthPlansMock },
        { provide: PrismaService, useValue: prisma },
        { provide: getQueueToken("notifications"), useValue: queue },
        { provide: REDIS_CLIENT, useValue: redis },
      ],
    }).compile();
    service = mod.get(AppointmentsService);
    jest.clearAllMocks();
    // clearAllMocks resets call history but NOT a mockResolvedValue set by an earlier test —
    // without these, whichever test last configured prisma.setting.findUnique leaks its value
    // into every test declared after it in the file, regardless of describe-block boundaries.
    prisma.setting.findUnique.mockResolvedValue(null);
    repo.findApprovedLeave.mockResolvedValue(null);
    repo.findPublicHolidays.mockResolvedValue([]);
    repo.findConfirmedInRangeForRoom.mockResolvedValue([]);
    repo.findSeriesByIdempotencyKey.mockResolvedValue(null);
    // Permissive defaults for the two create()-time checks added for staff-availability and
    // specialty enforcement — every describe block below this one books through create() without
    // caring about either, so only the two blocks that actually test them override these.
    repo.findStaffAvailability.mockResolvedValue([{ startTime: "00:00", endTime: "23:59", active: true }]);
    // No date-specific shift override by default — only the dedicated describe block below tests it.
    repo.findStaffShift.mockResolvedValue(null);
    prisma.staff.findUnique.mockResolvedValue({ specialtyCode: null });
    prisma.service.findUnique.mockResolvedValue({ specialtyCode: null });
  });

  describe("getAvailability — slot generation", () => {
    it("returns empty when staff has no configured hours", async () => {
      repo.findStaffAvailability.mockResolvedValue([]);
      const slots = await service.getAvailability({ staffId: STAFF_ID, serviceId: "service-1", date: TEST_DATE });
      expect(slots).toEqual([]);
    });

    it("generates one 30-min slot per half-hour in the window", async () => {
      repo.findStaffAvailability.mockResolvedValue([
        { staffId: STAFF_ID, startTime: "09:00", endTime: "10:00" },
      ]);
      repo.findConfirmedInRange.mockResolvedValue([]);

      const slots = await service.getAvailability({ staffId: STAFF_ID, serviceId: "service-1", date: TEST_DATE });
      expect(slots).toHaveLength(2); // 09:00 and 09:30
      expect(slots.every((s) => s.available)).toBe(true);
    });

    it("marks slot unavailable when a booked appointment overlaps it", async () => {
      repo.findStaffAvailability.mockResolvedValue([
        { staffId: STAFF_ID, startTime: "09:00", endTime: "10:00" },
      ]);
      // Build the date the same way the service does (local Y/M/D components — TEST_DATE is
      // "2026-07-01") to avoid a tz mismatch: `new Date(TEST_DATE)` anchors to UTC midnight,
      // which the service no longer does after the parseLocalDate fix.
      const booked = new Date(2026, 6, 1);
      booked.setHours(9, 0, 0, 0);
      repo.findConfirmedInRange.mockResolvedValue([
        { scheduledAt: booked, durationMinutes: 30 },
      ]);

      const slots = await service.getAvailability({ staffId: STAFF_ID, serviceId: "service-1", date: TEST_DATE });
      expect(slots[0].available).toBe(false); // 09:00 blocked
      expect(slots[1].available).toBe(true);  // 09:30 free
    });

    it("generates slots from a date-specific shift override instead of the weekly template", async () => {
      repo.findStaffAvailability.mockResolvedValue([{ staffId: STAFF_ID, startTime: "09:00", endTime: "10:00" }]);
      repo.findStaffShift.mockResolvedValue({ startTime: "13:00", endTime: "14:00" });
      repo.findConfirmedInRange.mockResolvedValue([]);

      const slots = await service.getAvailability({ staffId: STAFF_ID, serviceId: "service-1", date: TEST_DATE });
      expect(slots).toHaveLength(2); // 13:00 and 13:30, not the weekly 09:00 window
      expect(new Date(slots[0].start).getHours()).toBe(13);
      expect(repo.findStaffAvailability).not.toHaveBeenCalled();
    });
  });

  describe("getAvailability — clinic hours, holidays, and leave", () => {
    beforeEach(() => {
      repo.findStaffAvailability.mockResolvedValue([
        { staffId: STAFF_ID, startTime: "09:00", endTime: "10:00" },
      ]);
      repo.findConfirmedInRange.mockResolvedValue([]);
    });

    it("returns no slots on a non-recurring public holiday matching the exact date", async () => {
      repo.findPublicHolidays.mockResolvedValue([
        { date: new Date(TEST_DATE), recurring: false },
      ]);
      const slots = await service.getAvailability({ staffId: STAFF_ID, serviceId: "service-1", date: TEST_DATE });
      expect(slots).toEqual([]);
    });

    it("returns no slots on a recurring holiday matching month+day regardless of year", async () => {
      // TEST_DATE is 2026-07-01 — a recurring holiday stored against a totally different year
      // must still match, since "recurring" means "every year on this month/day"
      repo.findPublicHolidays.mockResolvedValue([
        { date: new Date("2019-07-01"), recurring: true },
      ]);
      const slots = await service.getAvailability({ staffId: STAFF_ID, serviceId: "service-1", date: TEST_DATE });
      expect(slots).toEqual([]);
    });

    it("does not block on a holiday for an unrelated date", async () => {
      repo.findPublicHolidays.mockResolvedValue([
        { date: new Date("2026-12-25"), recurring: true },
      ]);
      const slots = await service.getAvailability({ staffId: STAFF_ID, serviceId: "service-1", date: TEST_DATE });
      expect(slots.length).toBeGreaterThan(0);
    });

    it("returns no slots when the staff member has approved leave covering this date", async () => {
      repo.findApprovedLeave.mockResolvedValue({ id: "leave-1", status: "approved" });
      const slots = await service.getAvailability({ staffId: STAFF_ID, serviceId: "service-1", date: TEST_DATE });
      expect(slots).toEqual([]);
    });

    it("returns no slots when the clinic itself is marked closed that weekday, even if the staff's own weekly availability includes it", async () => {
      // TEST_DATE 2026-07-01 is a Wednesday
      prisma.setting.findUnique.mockResolvedValue({
        value: { hours: [{ day: "Quarta-feira", active: false, open: "", close: "" }] },
      });
      const slots = await service.getAvailability({ staffId: STAFF_ID, serviceId: "service-1", date: TEST_DATE });
      expect(slots).toEqual([]);
    });

    it("marks a slot unavailable when it falls outside the clinic's configured hours, even if StaffAvailability allows it", async () => {
      // Staff availability is 09:00-10:00, but the clinic only opens at 09:30
      prisma.setting.findUnique.mockResolvedValue({
        value: { hours: [{ day: "Quarta-feira", active: true, open: "09:30", close: "18:00" }] },
      });
      const slots = await service.getAvailability({ staffId: STAFF_ID, serviceId: "service-1", date: TEST_DATE });
      expect(slots[0].available).toBe(false); // 09:00 — before clinic opens
      expect(slots[1].available).toBe(true);  // 09:30 — within clinic hours
    });
  });

  describe("create — conflict detection", () => {
    const DTO = {
      patientId: "patient-1",
      staffId: STAFF_ID,
      serviceId: "service-1",
      scheduledAt: "2026-07-01T10:00:00.000Z",
      source: "web" as const,
    };

    it("throws ConflictException when Redis slot lock is already held", async () => {
      redis.set.mockResolvedValue(null); // NX returned null → someone else holds the lock
      await expect(service.create(DTO)).rejects.toThrow(ConflictException);
    });

    it("throws ConflictException when an overlapping confirmed appointment exists", async () => {
      redis.set.mockResolvedValue("OK");
      redis.del.mockResolvedValue(1);
      const existing = new Date(DTO.scheduledAt);
      repo.findConfirmedInRange.mockResolvedValue([
        { scheduledAt: existing, durationMinutes: 30 },
      ]);
      await expect(service.create(DTO)).rejects.toThrow(ConflictException);
    });

    it("locks every 30-min grid bucket the appointment spans, not just its exact start time", async () => {
      // 10:15 isn't grid-aligned — a 30-min appointment starting here touches both the
      // [10:00,10:30) and [10:30,11:00) buckets, so a request for either must contend with it.
      redis.set.mockResolvedValue("OK");
      redis.del.mockResolvedValue(1);
      repo.findConfirmedInRange.mockResolvedValue([]);
      repo.create.mockResolvedValue({ id: "appt-1", scheduledAt: new Date("2026-07-01T10:15:00.000Z") });
      queue.add.mockResolvedValue({ id: "job-1" });
      repo.createReminder.mockResolvedValue({});

      await service.create({ ...DTO, scheduledAt: "2026-07-01T10:15:00.000Z" });

      const lockedKeys = redis.set.mock.calls.map((c) => c[0]);
      expect(lockedKeys).toEqual(
        expect.arrayContaining([
          expect.stringContaining("2026-07-01T10:00:00"),
          expect.stringContaining("2026-07-01T10:30:00"),
        ])
      );
    });

    it("rejects and releases already-acquired locks when only one of the spanned buckets is held", async () => {
      // First bucket free, second already locked by someone else — must not leave the first
      // bucket's lock dangling for its full TTL just because a sibling bucket lost the race.
      redis.set.mockResolvedValueOnce("OK").mockResolvedValueOnce(null);
      redis.del.mockResolvedValue(1);

      await expect(service.create({ ...DTO, scheduledAt: "2026-07-01T10:15:00.000Z" })).rejects.toThrow(ConflictException);
      expect(redis.del).toHaveBeenCalledTimes(1); // rolls back the one lock it did acquire
      expect(repo.create).not.toHaveBeenCalled();
    });

    it("returns the original appointment without creating again when the idempotency key was already used", async () => {
      const original = { id: "appt-original", scheduledAt: new Date(DTO.scheduledAt) };
      repo.findByIdempotencyKey.mockResolvedValue(original);

      const result = await service.create({ ...DTO, idempotencyKey: "key-abc" });

      expect(result).toBe(original);
      expect(redis.set).not.toHaveBeenCalled(); // never even attempts to lock a slot for a replay
      expect(repo.create).not.toHaveBeenCalled();
    });

    it("creates normally and stores the key when it hasn't been used before", async () => {
      repo.findByIdempotencyKey.mockResolvedValue(null);
      redis.set.mockResolvedValue("OK");
      redis.del.mockResolvedValue(1);
      repo.findConfirmedInRange.mockResolvedValue([]);
      repo.create.mockResolvedValue({ id: "appt-1", scheduledAt: new Date(DTO.scheduledAt) });
      queue.add.mockResolvedValue({ id: "job-1" });
      repo.createReminder.mockResolvedValue({});

      await service.create({ ...DTO, idempotencyKey: "key-new" });

      expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: "key-new" }));
    });

    it("creates and emits when slot is free", async () => {
      redis.set.mockResolvedValue("OK");
      redis.del.mockResolvedValue(1);
      repo.findConfirmedInRange.mockResolvedValue([]);
      const created = { id: "appt-1", scheduledAt: new Date(DTO.scheduledAt) };
      repo.create.mockResolvedValue(created);
      queue.add.mockResolvedValue({ id: "job-1" });
      repo.createReminder.mockResolvedValue({});

      await service.create(DTO);
      expect(repo.create).toHaveBeenCalledTimes(1);
      expect(gateway.emitAppointmentCreated).toHaveBeenCalledWith(created);
    });
  });

  describe("create — room/equipment conflict detection", () => {
    const ROOM_ID = "room-1";
    const DTO = {
      patientId: "patient-1",
      staffId: STAFF_ID,
      serviceId: "service-1",
      roomId: ROOM_ID,
      scheduledAt: "2026-07-01T10:00:00.000Z",
      source: "web" as const,
    };

    beforeEach(() => {
      redis.set.mockResolvedValue("OK");
      redis.del.mockResolvedValue(1);
      repo.findConfirmedInRange.mockResolvedValue([]);
      repo.create.mockResolvedValue({ id: "appt-1", scheduledAt: new Date(DTO.scheduledAt) });
      queue.add.mockResolvedValue({ id: "job-1" });
      repo.createReminder.mockResolvedValue({});
    });

    it("throws ConflictException when the room is already booked, even if the staff member is free", async () => {
      repo.findConfirmedInRangeForRoom.mockResolvedValue([
        { scheduledAt: new Date(DTO.scheduledAt), durationMinutes: 30 },
      ]);
      await expect(service.create(DTO)).rejects.toThrow(ConflictException);
      expect(repo.create).not.toHaveBeenCalled();
    });

    it("skips the room-conflict check entirely when no room is assigned", async () => {
      await service.create({ ...DTO, roomId: undefined });
      expect(repo.findConfirmedInRangeForRoom).not.toHaveBeenCalled();
    });

    it("locks the room's time buckets too, not just the staff member's", async () => {
      await service.create({ ...DTO, scheduledAt: "2026-07-01T10:15:00.000Z" });

      const lockedKeys = redis.set.mock.calls.map((c) => c[0]);
      expect(lockedKeys).toEqual(
        expect.arrayContaining([
          expect.stringContaining(ROOM_ID),
          expect.stringContaining(STAFF_ID),
        ])
      );
    });

    it("rejects and releases every already-acquired lock (staff and room) when the room's bucket is contended", async () => {
      // Both staff buckets acquire fine, then the room's single bucket loses the race.
      redis.set
        .mockResolvedValueOnce("OK") // staff bucket 1
        .mockResolvedValueOnce("OK") // staff bucket 2
        .mockResolvedValueOnce(null); // room bucket — contended

      await expect(service.create({ ...DTO, scheduledAt: "2026-07-01T10:15:00.000Z" })).rejects.toThrow(
        ConflictException
      );
      expect(redis.del).toHaveBeenCalledTimes(2); // rolls back both staff locks it did acquire
      expect(repo.create).not.toHaveBeenCalled();
    });
  });

  describe("create — business hours validation", () => {
    // 2026-07-01 is a Wednesday ("Quarta-feira"); 2026-07-05 is a Sunday ("Domingo")
    const WED_10AM = new Date(2026, 6, 1, 10, 0, 0).toISOString();
    const BASE_DTO = {
      patientId: "patient-1",
      staffId: STAFF_ID,
      serviceId: "service-1",
      scheduledAt: WED_10AM,
      source: "web" as const,
    };

    beforeEach(() => {
      redis.set.mockResolvedValue("OK");
      redis.del.mockResolvedValue(1);
      repo.findConfirmedInRange.mockResolvedValue([]);
      repo.create.mockResolvedValue({ id: "appt-1", scheduledAt: new Date(WED_10AM) });
      queue.add.mockResolvedValue({ id: "job-1" });
      repo.createReminder.mockResolvedValue({});
    });

    it("allows scheduling when no clinic hours are configured yet (permissive default)", async () => {
      prisma.setting.findUnique.mockResolvedValue(null);
      await expect(service.create(BASE_DTO)).resolves.toBeDefined();
    });

    it("allows scheduling when that weekday has no matching hours entry", async () => {
      prisma.setting.findUnique.mockResolvedValue({
        value: { hours: [{ day: "Segunda-feira", active: true, open: "08:00", close: "18:00" }] },
      });
      await expect(service.create(BASE_DTO)).resolves.toBeDefined();
    });

    it("throws BadRequestException when the clinic is marked closed that day", async () => {
      prisma.setting.findUnique.mockResolvedValue({
        value: { hours: [{ day: "Domingo", active: false, open: "", close: "" }] },
      });
      const sunday = new Date(2026, 6, 5, 10, 0, 0).toISOString();
      await expect(service.create({ ...BASE_DTO, scheduledAt: sunday })).rejects.toThrow(BadRequestException);
    });

    it("throws BadRequestException when scheduledAt is before the opening time", async () => {
      prisma.setting.findUnique.mockResolvedValue({
        value: { hours: [{ day: "Quarta-feira", active: true, open: "09:00", close: "18:00" }] },
      });
      const early = new Date(2026, 6, 1, 8, 0, 0).toISOString();
      await expect(service.create({ ...BASE_DTO, scheduledAt: early })).rejects.toThrow(BadRequestException);
    });

    it("throws BadRequestException when the appointment would end after closing time", async () => {
      prisma.setting.findUnique.mockResolvedValue({
        value: { hours: [{ day: "Quarta-feira", active: true, open: "08:00", close: "17:00" }] },
      });
      const late = new Date(2026, 6, 1, 16, 45, 0).toISOString(); // ends 17:15, past 17:00 close
      await expect(service.create({ ...BASE_DTO, scheduledAt: late })).rejects.toThrow(BadRequestException);
    });

    it("creates successfully when fully within the configured hours", async () => {
      prisma.setting.findUnique.mockResolvedValue({
        value: { hours: [{ day: "Quarta-feira", active: true, open: "08:00", close: "18:00" }] },
      });
      await expect(service.create(BASE_DTO)).resolves.toBeDefined();
      expect(repo.create).toHaveBeenCalledTimes(1);
    });

    it("does not acquire the Redis slot lock when rejected for being outside business hours", async () => {
      prisma.setting.findUnique.mockResolvedValue({
        value: { hours: [{ day: "Domingo", active: false, open: "", close: "" }] },
      });
      const sunday = new Date(2026, 6, 5, 10, 0, 0).toISOString();
      await expect(service.create({ ...BASE_DTO, scheduledAt: sunday })).rejects.toThrow(BadRequestException);
      expect(redis.set).not.toHaveBeenCalled();
    });
  });

  describe("create — staff availability validation", () => {
    // 2026-07-01 is a Wednesday ("Quarta-feira")
    const WED_10AM = new Date(2026, 6, 1, 10, 0, 0).toISOString();
    const BASE_DTO = {
      patientId: "patient-1",
      staffId: STAFF_ID,
      serviceId: "service-1",
      scheduledAt: WED_10AM,
      source: "web" as const,
    };

    beforeEach(() => {
      redis.set.mockResolvedValue("OK");
      redis.del.mockResolvedValue(1);
      repo.findConfirmedInRange.mockResolvedValue([]);
      repo.create.mockResolvedValue({ id: "appt-1", scheduledAt: new Date(WED_10AM) });
      queue.add.mockResolvedValue({ id: "job-1" });
      repo.createReminder.mockResolvedValue({});
    });

    it("throws BadRequestException when the staff member has no availability rows configured for that weekday", async () => {
      repo.findStaffAvailability.mockResolvedValue([]);
      await expect(service.create(BASE_DTO)).rejects.toThrow(BadRequestException);
      expect(repo.create).not.toHaveBeenCalled();
    });

    it("throws BadRequestException when the requested time falls outside every configured row that day", async () => {
      repo.findStaffAvailability.mockResolvedValue([{ startTime: "14:00", endTime: "18:00" }]);
      await expect(service.create(BASE_DTO)).rejects.toThrow(BadRequestException);
    });

    it("creates successfully when the requested time is inside a configured row", async () => {
      repo.findStaffAvailability.mockResolvedValue([{ startTime: "08:00", endTime: "18:00" }]);
      await expect(service.create(BASE_DTO)).resolves.toBeDefined();
      expect(repo.create).toHaveBeenCalledTimes(1);
    });

    it("creates successfully when it falls inside the second of two split-shift rows for that day", async () => {
      repo.findStaffAvailability.mockResolvedValue([
        { startTime: "07:00", endTime: "09:00" },
        { startTime: "09:30", endTime: "18:00" },
      ]);
      await expect(service.create(BASE_DTO)).resolves.toBeDefined();
    });

    it("does not acquire the Redis slot lock when rejected for being outside the staff member's availability", async () => {
      repo.findStaffAvailability.mockResolvedValue([]);
      await expect(service.create(BASE_DTO)).rejects.toThrow(BadRequestException);
      expect(redis.set).not.toHaveBeenCalled();
    });

    // A StaffShift row for the exact date stands in for the weekly template that day, not merged
    // with it — see resolveDayWindows.
    it("uses a date-specific shift override instead of the weekly template when one exists", async () => {
      repo.findStaffAvailability.mockResolvedValue([{ startTime: "14:00", endTime: "18:00" }]); // would reject 10AM
      repo.findStaffShift.mockResolvedValue({ startTime: "08:00", endTime: "12:00" }); // permits 10AM
      await expect(service.create(BASE_DTO)).resolves.toBeDefined();
      expect(repo.findStaffAvailability).not.toHaveBeenCalled();
    });

    it("rejects a time outside the shift override window even though the weekly template would allow it", async () => {
      repo.findStaffAvailability.mockResolvedValue([{ startTime: "08:00", endTime: "18:00" }]); // would permit 10AM
      repo.findStaffShift.mockResolvedValue({ startTime: "14:00", endTime: "18:00" }); // excludes 10AM
      await expect(service.create(BASE_DTO)).rejects.toThrow(BadRequestException);
    });
  });

  describe("create — specialty matching", () => {
    const WED_10AM = new Date(2026, 6, 1, 10, 0, 0).toISOString();
    const BASE_DTO = {
      patientId: "patient-1",
      staffId: STAFF_ID,
      serviceId: "service-1",
      scheduledAt: WED_10AM,
      source: "web" as const,
    };

    beforeEach(() => {
      redis.set.mockResolvedValue("OK");
      redis.del.mockResolvedValue(1);
      repo.findConfirmedInRange.mockResolvedValue([]);
      repo.create.mockResolvedValue({ id: "appt-1", scheduledAt: new Date(WED_10AM) });
      queue.add.mockResolvedValue({ id: "job-1" });
      repo.createReminder.mockResolvedValue({});
    });

    it("throws BadRequestException when the staff member's specialty does not match the service's", async () => {
      prisma.service.findUnique.mockResolvedValue({ specialtyCode: "CARDIOLOGIA" });
      prisma.staff.findUnique.mockResolvedValue({ specialtyCode: "DERMATOLOGIA" });
      await expect(service.create(BASE_DTO)).rejects.toThrow(BadRequestException);
      expect(repo.create).not.toHaveBeenCalled();
    });

    it("creates successfully when the service has no specialtyCode set, regardless of the staff member's specialty", async () => {
      prisma.service.findUnique.mockResolvedValue({ specialtyCode: null });
      prisma.staff.findUnique.mockResolvedValue({ specialtyCode: "DERMATOLOGIA" });
      await expect(service.create(BASE_DTO)).resolves.toBeDefined();
    });

    it("creates successfully when the staff member's specialty matches the service's", async () => {
      prisma.service.findUnique.mockResolvedValue({ specialtyCode: "CARDIOLOGIA" });
      prisma.staff.findUnique.mockResolvedValue({ specialtyCode: "CARDIOLOGIA" });
      await expect(service.create(BASE_DTO)).resolves.toBeDefined();
      expect(repo.create).toHaveBeenCalledTimes(1);
    });
  });

  describe("create — public holidays and staff leave", () => {
    const WED_10AM = new Date(2026, 6, 1, 10, 0, 0).toISOString();
    const BASE_DTO = {
      patientId: "patient-1",
      staffId: STAFF_ID,
      serviceId: "service-1",
      scheduledAt: WED_10AM,
      source: "web" as const,
    };

    beforeEach(() => {
      prisma.setting.findUnique.mockResolvedValue(null);
      redis.set.mockResolvedValue("OK");
      redis.del.mockResolvedValue(1);
      repo.findConfirmedInRange.mockResolvedValue([]);
      repo.create.mockResolvedValue({ id: "appt-1", scheduledAt: new Date(WED_10AM) });
      queue.add.mockResolvedValue({ id: "job-1" });
      repo.createReminder.mockResolvedValue({});
    });

    it("throws BadRequestException on a public holiday", async () => {
      repo.findPublicHolidays.mockResolvedValue([{ date: new Date(2026, 6, 1), recurring: false }]);
      await expect(service.create(BASE_DTO)).rejects.toThrow(BadRequestException);
      expect(repo.create).not.toHaveBeenCalled();
    });

    it("throws BadRequestException when the assigned staff has approved leave covering this date", async () => {
      repo.findApprovedLeave.mockResolvedValue({ id: "leave-1", status: "approved" });
      await expect(service.create(BASE_DTO)).rejects.toThrow(BadRequestException);
      expect(repo.create).not.toHaveBeenCalled();
    });

    it("does not acquire the Redis slot lock when rejected for a holiday or leave", async () => {
      repo.findApprovedLeave.mockResolvedValue({ id: "leave-1", status: "approved" });
      await expect(service.create(BASE_DTO)).rejects.toThrow(BadRequestException);
      expect(redis.set).not.toHaveBeenCalled();
    });

    it("creates normally when there is no holiday or leave in the way", async () => {
      await expect(service.create(BASE_DTO)).resolves.toBeDefined();
      expect(repo.create).toHaveBeenCalledTimes(1);
    });
  });

  describe("createSeries — recurring appointments", () => {
    // 2026-07-01 10:00 local, a Wednesday.
    const FIRST = new Date(2026, 6, 1, 10, 0, 0).toISOString();
    const BASE_DTO = {
      patientId: "patient-1",
      staffId: STAFF_ID,
      serviceId: "service-1",
      scheduledAt: FIRST,
      source: "web" as const,
    };

    beforeEach(() => {
      redis.set.mockResolvedValue("OK");
      redis.del.mockResolvedValue(1);
      repo.findConfirmedInRange.mockResolvedValue([]);
      queue.add.mockResolvedValue({ id: "job-1" });
      repo.createReminder.mockResolvedValue({});
      repo.createSeries.mockResolvedValue({ id: "series-1" });
      // Every occurrence's repo.create call gets its own fake row echoing back whatever data it
      // was given, so assertions can inspect exactly what each occurrence was created with.
      repo.create.mockImplementation((data) => Promise.resolve({ id: `appt-${data.scheduledAt}`, ...data }));
    });

    it("creates the series record once, then one appointment per weekly occurrence", async () => {
      const result = await service.createSeries({ ...BASE_DTO, frequency: "weekly", interval: 1, occurrenceCount: 3 });

      expect(repo.createSeries).toHaveBeenCalledTimes(1);
      expect(result.created).toHaveLength(3);
      expect(result.seriesId).toBe("series-1");

      const dates = result.created.map((a: { scheduledAt: string | Date }) => new Date(a.scheduledAt).getDate());
      expect(dates).toEqual([1, 8, 15]); // July 1, 8, 15 — 7 days apart
    });

    it("links each created occurrence to the series with a 1-based index", async () => {
      await service.createSeries({ ...BASE_DTO, frequency: "weekly", interval: 1, occurrenceCount: 2 });

      const calls = repo.create.mock.calls.map((c) => c[0]);
      expect(calls[0]).toMatchObject({ series: { connect: { id: "series-1" } }, seriesIndex: 1 });
      expect(calls[1]).toMatchObject({ series: { connect: { id: "series-1" } }, seriesIndex: 2 });
    });

    it("steps by the given interval — every 2 days", async () => {
      const result = await service.createSeries({ ...BASE_DTO, frequency: "daily", interval: 2, occurrenceCount: 3 });
      const dates = result.created.map((a: { scheduledAt: string | Date }) => new Date(a.scheduledAt).getDate());
      expect(dates).toEqual([1, 3, 5]);
    });

    it("stops generating once the end date is passed, for a monthly recurrence", async () => {
      // Starts July 1, monthly, ends Sep 15 — should produce Jul 1, Aug 1, Sep 1 (3 occurrences),
      // not a 4th on Oct 1.
      const result = await service.createSeries({
        ...BASE_DTO, frequency: "monthly", interval: 1, endDate: "2026-09-15",
      });
      expect(result.created).toHaveLength(3);
    });

    it("skips an occurrence that lands on a public holiday and reports it, without aborting the rest of the series", async () => {
      // Weekly Jul 1 / 8 / 15 — a one-off holiday on Jul 8 should skip just that one.
      repo.findPublicHolidays.mockResolvedValue([{ date: new Date(2026, 6, 8), recurring: false }]);

      const result = await service.createSeries({ ...BASE_DTO, frequency: "weekly", interval: 1, occurrenceCount: 3 });

      expect(result.created).toHaveLength(2);
      expect(result.skipped).toHaveLength(1);
      expect(new Date(result.skipped[0].date).getDate()).toBe(8);
      expect(result.skipped[0].reason).toMatch(/feriado/i);
    });

    it("passes roomId through to every occurrence when one is assigned", async () => {
      await service.createSeries({ ...BASE_DTO, roomId: "room-1", frequency: "weekly", interval: 1, occurrenceCount: 2 });
      const calls = repo.create.mock.calls.map((c) => c[0]);
      expect(calls[0]).toMatchObject({ room: { connect: { id: "room-1" } } });
      expect(calls[1]).toMatchObject({ room: { connect: { id: "room-1" } } });
    });

    it("replays the existing series without creating a new one when the idempotency key was already used", async () => {
      const existing = { id: "series-existing", appointments: [{ id: "appt-a" }, { id: "appt-b" }] };
      repo.findSeriesByIdempotencyKey.mockResolvedValue(existing);

      const result = await service.createSeries({
        ...BASE_DTO, frequency: "weekly", interval: 1, occurrenceCount: 3, idempotencyKey: "key-1",
      });

      expect(result).toEqual({ seriesId: "series-existing", created: existing.appointments, skipped: [] });
      expect(repo.createSeries).not.toHaveBeenCalled();
      expect(repo.create).not.toHaveBeenCalled();
    });

    it("returns the concurrently-created series instead of throwing when two requests race on the same idempotency key", async () => {
      // Pre-check sees nothing yet (both requests passed it), then createSeries hits the unique
      // constraint because the other request won the race — look the real one up and return it.
      repo.findSeriesByIdempotencyKey
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: "series-raced", appointments: [{ id: "appt-a" }] });
      repo.createSeries.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError("Unique constraint failed on the fields: (`idempotencyKey`)", {
          code: "P2002",
          clientVersion: "6.19.3",
          meta: { target: ["idempotencyKey"] },
        })
      );

      const result = await service.createSeries({
        ...BASE_DTO, frequency: "weekly", interval: 1, occurrenceCount: 3, idempotencyKey: "key-1",
      });

      expect(result).toEqual({ seriesId: "series-raced", created: [{ id: "appt-a" }], skipped: [] });
      expect(repo.create).not.toHaveBeenCalled();
    });
  });

  describe("updateStatus — cancellation cleanup", () => {
    beforeEach(() => {
      repo.findById.mockResolvedValue({ id: "appt-1", status: "pending", patientId: "p1", serviceId: "s1" });
      repo.update.mockResolvedValue({ id: "appt-1", status: "cancelled" });
      repo.deleteReminders.mockResolvedValue([]);
    });

    it("cancels pending reminder jobs on cancellation, same as reschedule already does", async () => {
      repo.deleteReminders.mockResolvedValue([
        { bullJobId: "job-48h" },
        { bullJobId: "job-24h" },
        { bullJobId: null }, // never actually enqueued — nothing to remove from the queue
      ]);
      const job = { remove: jest.fn() };
      queue.getJob.mockResolvedValue(job);

      await service.updateStatus("appt-1", { status: "cancelled" });

      expect(repo.deleteReminders).toHaveBeenCalledWith("appt-1");
      expect(queue.getJob).toHaveBeenCalledTimes(2); // only the two rows with a real bullJobId
      expect(queue.getJob).toHaveBeenCalledWith("job-48h");
      expect(queue.getJob).toHaveBeenCalledWith("job-24h");
      expect(job.remove).toHaveBeenCalledTimes(2);
    });

    it("does not touch reminders for a non-cancelling status update", async () => {
      repo.findById.mockResolvedValue({ id: "appt-1", status: "pending", patientId: "p1", serviceId: null });
      await service.updateStatus("appt-1", { status: "confirmed" });
      expect(repo.deleteReminders).not.toHaveBeenCalled();
    });
  });

  describe("updateStatus — who moved the patient into treatment", () => {
    beforeEach(() => {
      repo.update.mockResolvedValue({ id: "appt-1" });
      billingMock.createDraft.mockResolvedValue({});
      healthPlansMock.recordSessionUsage.mockResolvedValue(null);
      repo.findById.mockResolvedValue({
        id: "appt-1", status: "confirmed", patientId: "p1", serviceId: "s1", hasRecord: true,
        patient: { id: "p1" }, service: { id: "s1", name: "Consulta Geral", price: "1500" },
      });
    });

    it("records who checked the patient in", async () => {
      await service.updateStatus("appt-1", { status: "checked_in" }, "staff-7");
      const data = repo.update.mock.calls[0][1];
      expect(data).toMatchObject({ status: "checked_in", checkedInByStaffId: "staff-7" });
      expect(data).not.toHaveProperty("completedByStaffId");
    });

    it("records who completed the appointment", async () => {
      await service.updateStatus("appt-1", { status: "completed" }, "staff-7");
      const data = repo.update.mock.calls[0][1];
      expect(data).toMatchObject({ status: "completed", completedByStaffId: "staff-7" });
      expect(data).not.toHaveProperty("checkedInByStaffId");
    });

    it("leaves the actor unrecorded for a system caller (e.g. the WhatsApp reply handler) and for other statuses", async () => {
      await service.updateStatus("appt-1", { status: "checked_in" });
      expect(repo.update.mock.calls[0][1]).not.toHaveProperty("checkedInByStaffId");

      await service.updateStatus("appt-1", { status: "no_show" }, "staff-7"); // a valid move out of "confirmed" that isn't a treatment status
      expect(repo.update.mock.calls[1][1]).not.toHaveProperty("checkedInByStaffId");
      expect(repo.update.mock.calls[1][1]).not.toHaveProperty("completedByStaffId");
    });
  });

  describe("updateStatus — Em curso", () => {
    beforeEach(() => {
      repo.update.mockResolvedValue({ id: "appt-1" });
      billingMock.createDraft.mockResolvedValue({});
      healthPlansMock.recordSessionUsage.mockResolvedValue(null);
    });
    const at = (status: string) =>
      repo.findById.mockResolvedValue({
        id: "appt-1", status, patientId: "p1", serviceId: "s1", hasRecord: true,
        patient: { id: "p1" }, service: { id: "s1", name: "Consulta Geral", price: "1500" },
      });

    it("starts a checked-in appointment and stamps startedAt, without touching the check-in actor", async () => {
      at("checked_in");
      await service.updateStatus("appt-1", { status: "in_progress" }, "doc-1");
      const data = repo.update.mock.calls[0][1];
      expect(data.status).toBe("in_progress");
      expect(data.startedAt).toBeInstanceOf(Date);
      expect(data).not.toHaveProperty("checkedInByStaffId");
    });

    it("can only be started from checked_in, and can be completed from in_progress", async () => {
      for (const from of ["pending", "confirmed", "completed", "cancelled", "no_show"]) {
        at(from);
        await expect(service.updateStatus("appt-1", { status: "in_progress" })).rejects.toThrow(/Cannot change status/);
      }
      at("in_progress");
      await service.updateStatus("appt-1", { status: "completed" }, "doc-1");
      expect(repo.update.mock.calls[0][1]).toMatchObject({ status: "completed", completedByStaffId: "doc-1" });
    });
  });

  describe("updateStatus — completion side-effects", () => {
    beforeEach(() => {
      repo.update.mockResolvedValue({ id: "appt-1", status: "completed" });
      billingMock.createDraft.mockResolvedValue({});
      healthPlansMock.recordSessionUsage.mockResolvedValue(null);
    });

    it("creates a billing draft for a service with a real price", async () => {
      repo.findById.mockResolvedValue({
        id: "appt-1", status: "confirmed", patientId: "p1", serviceId: "s1", hasRecord: true,
        patient: { id: "p1" },
        service: { id: "s1", name: "Consulta Geral", price: "1500" },
      });
      await service.updateStatus("appt-1", { status: "completed" });
      expect(billingMock.createDraft).toHaveBeenCalledWith(
        expect.objectContaining({ patientId: "p1", appointmentId: "appt-1", serviceId: "s1", unitPrice: 1500 })
      );
    });

    it("scales the draft's price when a confirmed duration and standard duration are both known", async () => {
      repo.findById.mockResolvedValue({
        id: "appt-1", status: "confirmed", patientId: "p1", serviceId: "s1", hasRecord: true,
        patient: { id: "p1" },
        service: { id: "s1", name: "Consulta Geral", price: "1500", durationMinutes: 30 },
      });
      await service.updateStatus("appt-1", { status: "completed", durationMinutes: 45 });
      // 45 / 30 standard minutes * 1500 = 2250
      expect(billingMock.createDraft).toHaveBeenCalledWith(
        expect.objectContaining({ unitPrice: 2250 })
      );
      expect(repo.update).toHaveBeenCalledWith(
        "appt-1",
        expect.objectContaining({ durationMinutes: 45 })
      );
    });

    it("falls back to the flat catalogue price when the service has no standard duration", async () => {
      repo.findById.mockResolvedValue({
        id: "appt-1", status: "confirmed", patientId: "p1", serviceId: "s1", hasRecord: true,
        patient: { id: "p1" },
        service: { id: "s1", name: "Consulta Geral", price: "1500" },
      });
      await service.updateStatus("appt-1", { status: "completed", durationMinutes: 45 });
      expect(billingMock.createDraft).toHaveBeenCalledWith(
        expect.objectContaining({ unitPrice: 1500 })
      );
    });

    it("skips the billing draft for a zero-price service", async () => {
      repo.findById.mockResolvedValue({
        id: "appt-1", status: "confirmed", patientId: "p1", serviceId: "s1", hasRecord: true,
        patient: { id: "p1" },
        service: { id: "s1", name: "Consulta Gratuita", price: "0" },
      });
      await service.updateStatus("appt-1", { status: "completed" });
      expect(billingMock.createDraft).not.toHaveBeenCalled();
    });

    it("records session usage for the completed appointment's patient — recordSessionUsage itself no-ops for patients with no active plan", async () => {
      repo.findById.mockResolvedValue({
        id: "appt-1", status: "confirmed", patientId: "p1", serviceId: "s1", hasRecord: true,
        patient: { id: "p1" },
        service: { id: "s1", name: "Consulta Geral", price: "1500" },
      });
      await service.updateStatus("appt-1", { status: "completed" });
      expect(healthPlansMock.recordSessionUsage).toHaveBeenCalledWith("p1");
    });

    it("does not let a session-usage failure break the status update", async () => {
      repo.findById.mockResolvedValue({
        id: "appt-1", status: "confirmed", patientId: "p1", serviceId: "s1", hasRecord: true,
        patient: { id: "p1" },
        service: { id: "s1", name: "Consulta Geral", price: "1500" },
      });
      healthPlansMock.recordSessionUsage.mockRejectedValue(new Error("db down"));
      await expect(service.updateStatus("appt-1", { status: "completed" })).resolves.toEqual({
        id: "appt-1", status: "completed",
      });
    });

    it("returns an invoiceWarning instead of throwing when the auto-invoice draft fails", async () => {
      repo.findById.mockResolvedValue({
        id: "appt-1", status: "confirmed", patientId: "p1", serviceId: "s1", hasRecord: true,
        patient: { id: "p1" },
        service: { id: "s1", name: "Consulta Geral", price: "1500" },
      });
      billingMock.createDraft.mockRejectedValue(new Error("db down"));

      const result = await service.updateStatus("appt-1", { status: "completed" });

      expect(result).toEqual(
        expect.objectContaining({ id: "appt-1", status: "completed", invoiceWarning: expect.any(String) })
      );
    });
  });

  describe("updateStatus — registo before conclusion", () => {
    const at = (status: string, hasRecord: boolean) => {
      repo.findById.mockResolvedValue({ id: "appt-1", status, hasRecord, patientId: "p1", serviceId: null, service: null });
      repo.update.mockResolvedValue({ id: "appt-1" });
      healthPlansMock.recordSessionUsage.mockResolvedValue(null);
    };

    it.each(["confirmed", "checked_in", "in_progress"])("refuses to complete from %s without a finalized note", async (from) => {
      at(from, false);
      await expect(service.updateStatus("appt-1", { status: "completed" }, "staff-7")).rejects.toThrow(/registo clínico/);
      expect(repo.update).not.toHaveBeenCalled();
    });

    it("completes once the note is finalized, and for an admin without one", async () => {
      at("in_progress", true);
      await service.updateStatus("appt-1", { status: "completed" }, "staff-7");
      at("in_progress", false);
      await service.updateStatus("appt-1", { status: "completed" }, "admin-1", true);
      expect(repo.update).toHaveBeenCalledTimes(2);
    });
  });

  describe("updateStatus — invalid transitions", () => {
    it("rejects completing an appointment that is already completed", async () => {
      repo.findById.mockResolvedValue({ id: "appt-1", status: "completed", patientId: "p1", serviceId: "s1" });

      await expect(service.updateStatus("appt-1", { status: "completed" })).rejects.toThrow(BadRequestException);
      expect(repo.update).not.toHaveBeenCalled();
      expect(billingMock.createDraft).not.toHaveBeenCalled();
    });

    it("rejects any status change on a cancelled appointment", async () => {
      repo.findById.mockResolvedValue({ id: "appt-1", status: "cancelled", patientId: "p1", serviceId: "s1" });

      await expect(service.updateStatus("appt-1", { status: "confirmed" })).rejects.toThrow(BadRequestException);
      expect(repo.update).not.toHaveBeenCalled();
    });

    it("rejects skipping straight from pending to checked_in", async () => {
      repo.findById.mockResolvedValue({ id: "appt-1", status: "pending", patientId: "p1", serviceId: "s1" });

      await expect(service.updateStatus("appt-1", { status: "checked_in" })).rejects.toThrow(BadRequestException);
    });
  });

  describe("retryInvoice", () => {
    it("throws NotFoundException for a nonexistent appointment", async () => {
      repo.findById.mockResolvedValue(null);
      await expect(service.retryInvoice("appt-missing")).rejects.toThrow(NotFoundException);
    });

    it("throws BadRequestException when the appointment isn't completed", async () => {
      repo.findById.mockResolvedValue({ id: "appt-1", status: "confirmed", patientId: "p1", serviceId: "s1" });
      await expect(service.retryInvoice("appt-1")).rejects.toThrow(BadRequestException);
    });

    it("throws BadRequestException when the completed appointment has no service", async () => {
      repo.findById.mockResolvedValue({ id: "appt-1", status: "completed", patientId: "p1", serviceId: null, service: null });
      await expect(service.retryInvoice("appt-1")).rejects.toThrow(BadRequestException);
    });

    it("creates the draft invoice using the appointment's confirmed duration and service price", async () => {
      repo.findById.mockResolvedValue({
        id: "appt-1", status: "completed", patientId: "p1", serviceId: "s1", durationMinutes: 45,
        service: { id: "s1", name: "Consulta Geral", price: "1500", durationMinutes: 30 },
      });
      billingMock.createDraft.mockResolvedValue({ id: "inv-1" });

      const result = await service.retryInvoice("appt-1");

      expect(billingMock.createDraft).toHaveBeenCalledWith(
        expect.objectContaining({ patientId: "p1", appointmentId: "appt-1", serviceId: "s1", unitPrice: 2250 })
      );
      expect(result).toEqual({ id: "inv-1" });
    });

    it("turns a duplicate-invoice DB error into a friendly BadRequestException", async () => {
      repo.findById.mockResolvedValue({
        id: "appt-1", status: "completed", patientId: "p1", serviceId: "s1", durationMinutes: null,
        service: { id: "s1", name: "Consulta Geral", price: "1500" },
      });
      billingMock.createDraft.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError("Unique constraint failed on the fields: (`appointmentId`)", {
          code: "P2002",
          clientVersion: "6.19.3",
          meta: { target: ["appointmentId"] },
        })
      );

      await expect(service.retryInvoice("appt-1")).rejects.toThrow(BadRequestException);
    });
  });

  describe("updateWaitlistStatus", () => {
    it("throws NotFoundException for a nonexistent waitlist entry, without updating anything", async () => {
      repo.findWaitlistById.mockResolvedValue(null);
      await expect(service.updateWaitlistStatus("wl-missing", { status: "notified" }))
        .rejects.toThrow(NotFoundException);
      expect(repo.updateWaitlistStatus).not.toHaveBeenCalled();
    });

    it("updates the entry's status when it exists", async () => {
      repo.findWaitlistById.mockResolvedValue({ id: "wl-1", status: "waiting" });
      repo.updateWaitlistStatus.mockResolvedValue({ id: "wl-1", status: "notified" });

      const result = await service.updateWaitlistStatus("wl-1", { status: "notified" });

      expect(repo.updateWaitlistStatus).toHaveBeenCalledWith("wl-1", "notified");
      expect(result).toEqual({ id: "wl-1", status: "notified" });
    });
  });
});
