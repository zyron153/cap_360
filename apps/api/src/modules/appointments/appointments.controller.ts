import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  ParseUUIDPipe,
  ForbiddenException,
} from "@nestjs/common";
import { AppointmentsService } from "./appointments.service";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import { Roles } from "../../common/decorators/roles.decorator";
import { CurrentUser, JwtUser } from "../../common/decorators/current-user.decorator";
import {
  CreateAppointmentSchema,
  CreateAppointmentSeriesSchema,
  UpdateAppointmentStatusSchema,
  RescheduleAppointmentSchema,
  AvailabilityQuerySchema,
  AppointmentCalendarQuerySchema,
  JoinWaitlistSchema,
  UpdateWaitlistStatusSchema,
  CreateAppointmentDto,
  CreateAppointmentSeriesDto,
  UpdateAppointmentStatusDto,
  RescheduleAppointmentDto,
  AvailabilityQuery,
  AppointmentCalendarQuery,
  JoinWaitlistDto,
  UpdateWaitlistStatusDto,
} from "@cap/types";

@Controller("appointments")
@Roles("admin", "receptionist", "doctor", "nurse")
export class AppointmentsController {
  constructor(private readonly service: AppointmentsService) {}

  @Get("availability")
  getAvailability(
    @Query(new ZodValidationPipe(AvailabilityQuerySchema)) query: AvailabilityQuery
  ) {
    return this.service.getAvailability(query);
  }

  @Get()
  findCalendar(
    @Query(new ZodValidationPipe(AppointmentCalendarQuerySchema))
    query: AppointmentCalendarQuery
  ) {
    return this.service.findCalendar(query);
  }

  @Get("waitlist")
  getWaitlist(@Query("serviceId") serviceId?: string) {
    return this.service.getWaitlist(serviceId);
  }

  @Get(":id")
  findOne(@Param("id", ParseUUIDPipe) id: string) {
    return this.service.findById(id);
  }

  @Post()
  create(
    @Body(new ZodValidationPipe(CreateAppointmentSchema))
    dto: CreateAppointmentDto
  ) {
    return this.service.create(dto);
  }

  @Post("series")
  createSeries(
    @Body(new ZodValidationPipe(CreateAppointmentSeriesSchema))
    dto: CreateAppointmentSeriesDto
  ) {
    return this.service.createSeries(dto);
  }

  @Post("waitlist")
  joinWaitlist(
    @Body(new ZodValidationPipe(JoinWaitlistSchema)) dto: JoinWaitlistDto
  ) {
    return this.service.joinWaitlist(dto);
  }

  @Patch("waitlist/:id")
  updateWaitlistStatus(
    @Param("id", ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(UpdateWaitlistStatusSchema)) dto: UpdateWaitlistStatusDto
  ) {
    return this.service.updateWaitlistStatus(id, dto);
  }

  @Patch(":id/status")
  updateStatus(
    @Param("id", ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(UpdateAppointmentStatusSchema))
    dto: UpdateAppointmentStatusDto,
    @CurrentUser() user: JwtUser
  ) {
    // Reception checks the patient in; the doctor starts the consultation. (Admin may do either.)
    const isAdmin = user.roles.includes("admin");
    if (dto.status === "checked_in" && !isAdmin && !user.roles.includes("receptionist")) {
      throw new ForbiddenException("Only reception can check a patient in");
    }
    if (dto.status === "in_progress" && !isAdmin && !user.roles.includes("doctor")) {
      throw new ForbiddenException("Only the doctor can start a consultation");
    }
    return this.service.updateStatus(id, dto, user.sub, isAdmin);
  }

  @Post(":id/invoice")
  retryInvoice(@Param("id", ParseUUIDPipe) id: string) {
    return this.service.retryInvoice(id);
  }

  @Patch(":id/reschedule")
  reschedule(
    @Param("id", ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(RescheduleAppointmentSchema))
    dto: RescheduleAppointmentDto
  ) {
    return this.service.reschedule(id, dto);
  }
}
